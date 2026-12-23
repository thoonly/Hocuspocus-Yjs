import type { Connection, Document, Extension } from "@hocuspocus/server";
import {
  CLOSE_RULE_VIOLATION,
  type CommandFrameOut,
  type EventFrameOut,
  LIMITS,
  RULE_VIOLATION_PREFIX,
  type SessionUser,
  type StampedUser,
} from "../../sdk/src/protocol.ts";
import { AuthError, type Access, resolveAccess, verifyToken } from "./auth.ts";
import { CommandError } from "./rules/commands.ts";
import { MAX_ROOM_NAME_LENGTH, type RoomsDb, registryAccess } from "./rooms-db.ts";
import { GuardRunner } from "./rules/guard.ts";
import { rulesFor } from "./rules/index.ts";
import type { UsersDb } from "./users-db.ts";

/** Per-connection context, filled in by `onAuthenticate`. */
export interface Ctx {
  user: SessionUser;
  access: Access;
  roles: string[];
  /** The connection's presence id, once it has published presence. */
  clientId?: number;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Awareness client ids are chosen by clients, and the awareness protocol lets a
 * client send updates for *any* client id. So the server remembers which user
 * first used each id in a document and drops updates for it from anyone else.
 * (Keyed by user, not connection, so a reconnect with the same id still works
 * before the server has noticed the old socket died.)
 */
const awarenessOwners = new WeakMap<Document, Map<number, string>>();

function claim(document: Document, clientId: number, userId: string): boolean {
  let owners = awarenessOwners.get(document);
  if (!owners) awarenessOwners.set(document, (owners = new Map()));
  const owner = owners.get(clientId);
  if (owner !== undefined && owner !== userId) return false;
  owners.set(clientId, userId);
  return true;
}

/** Keep only fields we understand and overwrite `user` with the verified identity. */
function sanitizeAwareness(
  state: Record<string, unknown>,
  ctx: Ctx,
  maxBytes: number,
): Record<string, unknown> {
  const user: StampedUser = { ...ctx.user, canWrite: ctx.access === "write" };
  const clean: Record<string, unknown> = { user };
  if (isObject(state.presence)) clean.presence = state.presence;
  // y-prosemirror / Tiptap editor selection (null when the editor is blurred)
  if (state.cursor === null || isObject(state.cursor)) clean.cursor = state.cursor;

  if (Buffer.byteLength(JSON.stringify(clean)) > maxBytes) return { user };
  return clean;
}

/** Runs a named server-side action for a client and tells only that client the outcome. */
async function runCommand(
  frame: Record<string, unknown>,
  connection: Connection,
  document: Document,
  room: string,
  ctx: Ctx,
) {
  const id = typeof frame.id === "string" && frame.id.length <= 32 ? frame.id : null;
  if (id === null || typeof frame.name !== "string") return;

  const reply = (result: Omit<CommandFrameOut, "t" | "id">) =>
    connection.sendStateless(JSON.stringify({ t: "command-result", id, ...result }));

  const commands = rulesFor(room)?.commands;
  const handler = commands && Object.hasOwn(commands, frame.name) ? commands[frame.name] : undefined;
  if (!handler) return reply({ ok: false, error: "Unknown command" });
  if (ctx.access !== "write") return reply({ ok: false, error: "Read-only users cannot run commands" });

  try {
    await handler((frame.args ?? {}) as never, {
      room,
      user: ctx.user,
      roles: ctx.roles,
      access: ctx.access,
      document,
    });
    reply({ ok: true });
  } catch (err) {
    if (err instanceof CommandError) return reply({ ok: false, error: err.message });
    console.error(`[rules] command "${frame.name}" failed in ${room}`, err);
    reply({ ok: false, error: "Internal error" });
  }
}

export interface RealtimeOptions {
  rooms: RoomsDb;
  users: UsersDb;
  /** Admit a valid token whose user is not in the users table. See `config.allowAnyUser`. */
  allowAnyUser: boolean;
  /** Connections one room accepts before refusing more with `room-full`. 0 = no limit. */
  maxConnectionsPerRoom: number;
  /** Largest presence passed on to others, in bytes. */
  maxPresenceBytes: number;
}

/**
 * The Liveblocks-like behaviour, as a Hocuspocus extension:
 *  - onAuthenticate        verify the token and its user, decide access (token or room registry), room cap
 *  - beforeSync            room rules: reject client updates that break them (see rules/)
 *  - beforeHandleAwareness stamp verified identity onto presence, block spoofing
 *  - onStateless           authorize + relay broadcast events; run server-side commands
 */
export function realtimeExtension({
  rooms,
  users,
  allowAnyUser,
  maxConnectionsPerRoom,
  maxPresenceBytes,
}: RealtimeOptions): Extension<Ctx> {
  const guards = new GuardRunner();

  return {
    extensionName: "realtime",

    async onAuthenticate({ token, documentName, connectionConfig, instance }) {
      const session = await verifyToken(token);
      // A valid signature is not enough: the user must still be in the database.
      if (!allowAnyUser && !users.get(session.user.id)) throw new AuthError("forbidden");
      if (
        documentName.length === 0 ||
        documentName.length > MAX_ROOM_NAME_LENGTH ||
        rooms.deleting.has(documentName)
      ) {
        throw new AuthError("forbidden");
      }

      // An access token carries its own permissions and the registry is not consulted (as in
      // Liveblocks). An identity token gets what the room's registry entry grants this user; a
      // room nobody registered yet is judged by the accesses it would be created with.
      const access = session.perms
        ? resolveAccess(session.perms, documentName)
        : registryAccess(
            rooms.get(documentName) ?? { defaultAccesses: rooms.newRoomAccesses, usersAccesses: {} },
            session.user.id,
          );
      if (!access) throw new AuthError("forbidden");

      const connected = instance.documents.get(documentName)?.getConnectionsCount() ?? 0;
      if (maxConnectionsPerRoom > 0 && connected >= maxConnectionsPerRoom) {
        throw new AuthError("room-full");
      }

      // Only an admitted connection registers a room, so a refused one leaves no trace.
      rooms.ensure(documentName);
      rooms.markConnected(documentName);

      connectionConfig.readOnly = access === "read";
      // Returned values are merged into the connection context.
      return { user: session.user, access, roles: session.roles } satisfies Ctx;
    },

    async beforeSync({ connection, document, documentName, type, payload, context }) {
      // type 0 is SyncStep1: a state vector, no changes. Viewers' updates are
      // ignored by Hocuspocus itself. Server-side writes never come through here.
      if (type === 0 || connection.readOnly || !context) return;
      const rules = rulesFor(documentName);
      if (!rules) return;

      const reason = guards.check(document, rules.guard, payload, {
        room: documentName,
        user: context.user,
        roles: context.roles,
        access: context.access,
      });
      if (reason === null) return;

      console.warn(`[rules] rejected update from "${context.user.id}" in "${documentName}": ${reason}`);
      // Hocuspocus closes this client's connection to the room (only the reason
      // text reaches the client). The update is never applied or broadcast. The
      // SDK recognises the prefix and resets its local copy; it would otherwise
      // resend the same update after reconnecting.
      throw { code: CLOSE_RULE_VIOLATION, reason: (RULE_VIOLATION_PREFIX + reason).slice(0, 240) };
    },

    async beforeUnloadDocument({ document }) {
      guards.dispose(document);
    },

    async beforeHandleAwareness({ states, removedClients, context, document }) {
      // `context` is undefined for server-internal writes (DirectConnection).
      if (!context) return;

      for (const [clientId, state] of [...states]) {
        if (!claim(document, clientId, context.user.id)) {
          states.delete(clientId);
          continue;
        }
        context.clientId = clientId;
        states.set(clientId, sanitizeAwareness(state, context, maxPresenceBytes));
      }
      for (const clientId of [...removedClients]) {
        if (!claim(document, clientId, context.user.id)) {
          removedClients.delete(clientId);
        }
      }
    },

    async onStateless({ connection, document, payload }) {
      const ctx = connection.context as Ctx | undefined;
      if (!ctx) return;
      if (Buffer.byteLength(payload) > LIMITS.maxEventBytes) return;

      let frame: unknown;
      try {
        frame = JSON.parse(payload);
      } catch {
        return;
      }
      if (!isObject(frame)) return;
      if (frame.t === "command") return runCommand(frame, connection, document, document.name, ctx);
      if (frame.t !== "event") return;

      // Viewers (room:read) may send events such as reactions, but cannot
      // change storage. Tighten this check if your events mutate state.
      const out: EventFrameOut = {
        t: "event",
        from: ctx.user,
        connectionId: ctx.clientId ?? -1,
        event: frame.event as EventFrameOut["event"],
      };
      // Like Liveblocks, the sender does not receive its own event.
      document.broadcastStateless(JSON.stringify(out), (c) => c !== connection);
    },
  };
}
