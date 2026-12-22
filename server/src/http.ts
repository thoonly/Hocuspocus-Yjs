import type { IncomingMessage, ServerResponse } from "node:http";
import type { Extension, Hocuspocus } from "@hocuspocus/server";
import { HttpError, handleRoomsRequest, hasAdminSecret, matchRoomsPath } from "./admin-api.ts";
import { type Access, AuthError, issueToken, resolveAccess, toPermission, verifyToken } from "./auth.ts";
import { config } from "./config.ts";
import { parseStorage, storageToPlainLson, writeStorage } from "./doc-json.ts";
import { isDocsPath, sendDocs } from "./docs.ts";
import { type RoomsDb, registryAccess } from "./rooms-db.ts";
import type { UsersDb } from "./users-db.ts";

const ROOM_ID_RE = /^[\w:.-]{1,128}$/;
const MAX_AUTH_BODY_BYTES = 8 * 1024;
const MAX_STORAGE_BODY_BYTES = 1024 * 1024;
const STORAGE_PATH_RE = /^\/api\/rooms\/([^/]+)\/storage$/;
/** Everything under /api/rooms that is not a room's storage belongs to the admin API. */
const ROOMS_PREFIX_RE = /^\/api\/rooms(\/|$)/;

function corsHeaders(origin: string | undefined): Record<string, string> {
  if (!origin || !config.allowedOrigins.includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Headers": "content-type, authorization",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    Vary: "Origin",
  };
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body?: unknown,
) {
  res.writeHead(status, {
    ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    "Cache-Control": "no-store",
    ...corsHeaders(req.headers.origin),
  });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

async function readJson(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, "Body too large");
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* fall through */
  }
  throw new HttpError(400, "Body must be a JSON object");
}

/**
 * POST /api/auth  { room, user }  ->  { token }
 *
 * Equivalent of the `/api/liveblocks-auth` endpoint you host yourself, with
 * `prepareSession`: an access token scoped to the single requested room.
 */
async function handleAuth(req: IncomingMessage, res: ServerResponse, users: UsersDb) {
  const body = await readJson(req, MAX_AUTH_BODY_BYTES);
  const room = body.room;
  if (typeof room !== "string" || !ROOM_ID_RE.test(room)) {
    throw new HttpError(400, "Invalid room id");
  }
  const user = knownUser(users, body.user);

  const access = resolveAccess(user.perms, room);
  if (!access) throw new HttpError(403, "No access to this room");

  const token = await issueToken(user, { [room]: [toPermission(access)] }, user.roles);
  sendJson(req, res, 200, { token });
}

/** `{ user: "u1", info: { name, color, avatar? } }`, taken at its word. See `allowAnyUser`. */
function anyUser(body: Record<string, unknown>) {
  const info = body.info as { name?: unknown; color?: unknown; avatar?: unknown } | null;
  const { user: id } = body;
  if (
    typeof id !== "string" ||
    !id ||
    typeof info?.name !== "string" ||
    typeof info.color !== "string" ||
    !(info.avatar === undefined || typeof info.avatar === "string")
  ) {
    throw new HttpError(400, "Invalid user");
  }
  const { name, color, avatar } = info;
  return { id, info: { name, color, ...(avatar ? { avatar } : {}) }, roles: [] as string[] };
}

function knownUser(users: UsersDb, userId: unknown) {
  if (typeof userId !== "string") throw new HttpError(400, "Missing user");
  const user = users.get(userId);
  if (!user) throw new HttpError(401, "Unknown user");
  return user;
}

/**
 * POST /api/identify  { user }  ->  { token }
 *
 * The same, with `identifyUser`: an identity token with no permissions in it.
 * Each room's registry entry (see the admin API) decides what the user may do.
 */
async function handleIdentify(req: IncomingMessage, res: ServerResponse, users: UsersDb) {
  const body = await readJson(req, MAX_AUTH_BODY_BYTES);
  const user =
    config.allowAnyUser && body.info !== undefined ? anyUser(body) : knownUser(users, body.user);
  sendJson(req, res, 200, { token: await issueToken(user, null, user.roles) });
}

/**
 * Check `Authorization: Bearer <token>` grants at least `need` on `room`: a room token
 * (from /api/auth or /api/identify), or the admin secret.
 */
async function requireAccess(
  req: IncomingMessage,
  room: string,
  need: Access,
  rooms: RoomsDb,
  adminSecret: string | null,
) {
  if (hasAdminSecret(req, adminSecret)) return;
  const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
  if (!match) throw new HttpError(401, "Missing bearer token");
  let session;
  try {
    session = await verifyToken(match[1]!);
  } catch (err) {
    if (err instanceof AuthError) throw new HttpError(401, err.reason);
    throw err;
  }
  const access = session.perms
    ? resolveAccess(session.perms, room)
    : registryAccess(
        rooms.get(room) ?? { defaultAccesses: rooms.newRoomAccesses, usersAccesses: {} },
        session.user.id,
      );
  if (!access || (need === "write" && access !== "write")) {
    throw new HttpError(403, need === "write" ? "No write access to this room" : "No access to this room");
  }
}

/**
 * GET  /api/rooms/:room/storage  ->  the room's Live storage, Liveblocks' typed JSON
 * POST /api/rooms/:room/storage  { liveblocksType: "LiveObject", data }  ->  replaces it
 *
 * Bearer room token: read access to export, write access to import. The admin secret may do both.
 * An import replaces the whole storage (keys it doesn't name are deleted) and
 * reaches connected clients through normal sync.
 */
async function handleStorage(
  req: IncomingMessage,
  res: ServerResponse,
  instance: Hocuspocus,
  rawRoom: string,
  opts: HttpOptions,
) {
  let room: string;
  try {
    room = decodeURIComponent(rawRoom);
  } catch {
    throw new HttpError(400, "Invalid room id");
  }
  if (!ROOM_ID_RE.test(room)) throw new HttpError(400, "Invalid room id");
  const isImport = req.method === "POST";
  await requireAccess(req, room, isImport ? "write" : "read", opts.rooms, opts.adminSecret);

  if (!isImport) {
    // A room that is open already: read it as is, without a store round trip.
    const loaded = instance.documents.get(room);
    if (loaded) return sendJson(req, res, 200, storageToPlainLson(loaded));
  }

  let entries: ReturnType<typeof parseStorage> | undefined;
  if (isImport) {
    try {
      entries = parseStorage(await readJson(req, MAX_STORAGE_BODY_BYTES));
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, err instanceof Error ? err.message : "Invalid storage");
    }
  }

  const conn = await instance.openDirectConnection(room);
  try {
    if (entries) await conn.transact((doc) => writeStorage(doc, entries));
    sendJson(req, res, 200, storageToPlainLson(conn.document!));
  } finally {
    await conn.disconnect();
  }
}

export interface HttpOptions {
  rooms: RoomsDb;
  users: UsersDb;
  /** Bearer secret for the admin API; `null` turns it off. */
  adminSecret: string | null;
  /** Serve Swagger UI at /docs and the description at /openapi.json. */
  apiDocs: boolean;
}

export function httpExtension(opts: HttpOptions): Extension {
  return {
    extensionName: "http-api",
    async onRequest({ request, response, instance }) {
      const url = new URL(request.url ?? "/", "http://localhost");
      const { pathname } = url;
      const method = request.method ?? "GET";
      const storageRoom = STORAGE_PATH_RE.exec(pathname)?.[1];
      const isRooms = method !== "OPTIONS" && ROOMS_PREFIX_RE.test(pathname) && storageRoom === undefined;

      const route =
        (method === "GET" && pathname === "/health" && "health") ||
        (opts.apiDocs && method === "GET" && isDocsPath(pathname) && "docs") ||
        (method === "POST" && pathname === "/api/auth" && "auth") ||
        (method === "POST" && pathname === "/api/identify" && "identify") ||
        ((method === "GET" || method === "POST") && storageRoom !== undefined && "storage") ||
        (isRooms && "rooms") ||
        (method === "OPTIONS" && pathname.startsWith("/api/") && "preflight") ||
        null;
      if (!route) return; // not ours: Hocuspocus default response

      try {
        if (route === "health") sendJson(request, response, 200, { ok: true });
        else if (route === "docs") sendDocs(response, pathname);
        else if (route === "preflight") {
          response.writeHead(204, corsHeaders(request.headers.origin));
          response.end();
        } else if (route === "storage") await handleStorage(request, response, instance, storageRoom!, opts);
        else if (route === "rooms") {
          if (!opts.adminSecret) throw new HttpError(503, "Admin API is off: set ADMIN_SECRET");
          if (!hasAdminSecret(request, opts.adminSecret)) throw new HttpError(401, "Admin secret required");
          const matched = matchRoomsPath(pathname);
          if (!matched) throw new HttpError(404, "Not found");
          const result = await handleRoomsRequest(request, url, matched.roomId, instance, opts.rooms);
          sendJson(request, response, result.status, result.body);
        } else if (route === "identify") await handleIdentify(request, response, opts.users);
        else await handleAuth(request, response, opts.users);
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 500;
        if (status === 500) console.error("[collab] /api error", err);
        sendJson(request, response, status, {
          error: err instanceof HttpError ? err.message : "Internal error",
        });
      }

      // Rejecting with no error stops the hook chain, so Hocuspocus does not
      // also write its default "Welcome to Hocuspocus!" response.
      throw undefined;
    },
  };
}
