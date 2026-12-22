import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Hocuspocus } from "@hocuspocus/server";
import { MAX_TEST_USERS, testUsers } from "./demo-users.ts";
import { MAX_ROOM_NAME_LENGTH, type RoomRecord, type RoomUpdate, type RoomsDb } from "./rooms-db.ts";
import type { UsersDb } from "./users-db.ts";

/**
 * The room admin API: the server-side equivalents of Liveblocks' `getRooms`, `getOrCreateRoom`,
 * `updateRoom` and `deleteRoom`, ported from core-workspace's `server/collab/http-api.ts`.
 * Every request needs `Authorization: Bearer <ADMIN_SECRET>`.
 *
 * - `GET    /api/rooms?startingAfter=&limit=` -> `{ data, nextCursor }`
 * - `GET    /api/rooms/:id` -> room
 * - `PUT    /api/rooms/:id` `{ metadata?, defaultAccesses? }` -> room, created if missing
 *   (an existing room is returned unchanged)
 * - `PATCH  /api/rooms/:id` `{ metadata?, defaultAccesses?, usersAccesses? }` -> room. A `null`
 *   value removes that key. Everyone connected is dropped, to reconnect under the new rules.
 * - `DELETE /api/rooms/:id` -> 204. Drops its connections, its registry entry and its document.
 *   A client still holding the room can enter it again afterwards and bring its copy back,
 *   unless new rooms are closed to it (`NEW_ROOM_ACCESSES`, identity tokens only).
 */

const MAX_BODY_BYTES = 256 * 1024;
const MAX_LIMIT = 1000;
const MAX_PERMISSIONS = 16;
const MAX_PERMISSION_LENGTH = 64;
const ROOMS_PATH_RE = /^\/api\/rooms(?:\/([^/]+))?\/?$/;

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ApiResult {
  status: number;
  body?: unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

export async function readBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, "Body too large");
    chunks.push(chunk);
  }
  if (size === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Body is not JSON");
  }
}

const sha256 = (s: string) => createHash("sha256").update(s).digest();

/** Whether `req` carries the admin secret. Compared in constant time. */
export function hasAdminSecret(req: IncomingMessage, secret: string | null): boolean {
  if (!secret) return false;
  const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
  return match !== null && timingSafeEqual(sha256(match[1]!), sha256(secret));
}

/** `undefined` if `pathname` is not this API's. */
export function matchRoomsPath(pathname: string): { roomId: string | null } | undefined {
  const match = ROOMS_PATH_RE.exec(pathname);
  if (!match) return undefined;
  if (match[1] === undefined) return { roomId: null };
  let roomId: string;
  try {
    roomId = decodeURIComponent(match[1]);
  } catch {
    throw new HttpError(400, "Invalid room id");
  }
  if (roomId.length === 0 || roomId.length > MAX_ROOM_NAME_LENGTH) {
    throw new HttpError(400, "Invalid room id");
  }
  return { roomId };
}

function parseAccesses(v: unknown, what: string): string[] {
  if (
    !isStringArray(v) ||
    v.length > MAX_PERMISSIONS ||
    v.some((p) => p.length === 0 || p.length > MAX_PERMISSION_LENGTH)
  ) {
    throw new HttpError(400, `${what} must be an array of permission strings`);
  }
  return v;
}

function parseMetadata(v: unknown, allowNull: boolean) {
  if (v === undefined) return undefined;
  if (!isRecord(v)) throw new HttpError(400, "metadata must be an object");
  for (const value of Object.values(v)) {
    if (typeof value === "string" || isStringArray(value)) continue;
    if (allowNull && value === null) continue;
    throw new HttpError(400, "metadata values must be strings or string arrays");
  }
  return v as Record<string, string | string[] | null>;
}

function parseCreate(body: unknown) {
  if (body === undefined) return {};
  if (!isRecord(body)) throw new HttpError(400, "Body must be an object");
  return {
    metadata: parseMetadata(body.metadata, false) as RoomRecord["metadata"] | undefined,
    defaultAccesses:
      body.defaultAccesses === undefined ? undefined : parseAccesses(body.defaultAccesses, "defaultAccesses"),
  };
}

function parseUpdate(body: unknown): RoomUpdate {
  if (!isRecord(body)) throw new HttpError(400, "Body must be an object");
  const { metadata, defaultAccesses, usersAccesses } = body;
  let users: RoomUpdate["usersAccesses"];
  if (usersAccesses !== undefined) {
    if (!isRecord(usersAccesses)) throw new HttpError(400, "usersAccesses must be an object");
    users = {};
    for (const [userId, perms] of Object.entries(usersAccesses)) {
      users[userId] = perms === null ? null : parseAccesses(perms, `usersAccesses.${userId}`);
    }
  }
  return {
    metadata: parseMetadata(metadata, true),
    defaultAccesses: defaultAccesses === undefined ? undefined : parseAccesses(defaultAccesses, "defaultAccesses"),
    usersAccesses: users,
  };
}

/**
 * Resolves once the server holds no copy of the room's document, so its last store has been
 * written and no later one can bring a deleted room back. `false` after `timeoutMs`.
 */
async function waitForUnload(instance: Hocuspocus, roomId: string, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (instance.documents.has(roomId) || instance.loadingDocuments.has(roomId)) {
    if (Date.now() > deadline) return false;
    const unloading = instance.unloadingDocuments.get(roomId);
    if (unloading) await unloading.catch(() => {});
    else await new Promise((r) => setTimeout(r, 25));
  }
  return true;
}

/**
 * Closes the socket of everyone in the room, so their provider reconnects and authenticates
 * again under the room's current rules. `instance.closeConnections()` is not enough: it only
 * sends a document-level close, after which a provider stays unauthenticated on its open
 * socket and never asks again. Other rooms that share a dropped socket reconnect too.
 */
function dropConnections(instance: Hocuspocus, roomId: string) {
  const document = instance.documents.get(roomId);
  if (!document) return;
  for (const connection of [...document.connections.keys()]) {
    connection.webSocket.close(ROOM_RESET_CODE, "room-reset");
  }
}

/** Same code as Hocuspocus' own `ResetConnection`. */
const ROOM_RESET_CODE = 4205;

const notFound = (roomId: string) => new HttpError(404, `No room "${roomId}"`);

/**
 * The users side of the admin API. The caller has checked the admin secret.
 *
 * - `GET  /api/users` -> `{ data }`, every user in id order
 * - `POST /api/users/demo` `{ count? }` -> `{ added, existing }`: creates `user-01`, `user-02`, ...
 *   (default 20). Existing ones are left alone. Not in production: these users have no password.
 */
export async function handleUsersRequest(
  req: IncomingMessage,
  pathname: string,
  users: UsersDb,
): Promise<ApiResult> {
  if (pathname === "/api/users") {
    if (req.method !== "GET") throw new HttpError(405, "Method not allowed");
    return { status: 200, body: { data: users.list() } };
  }
  if (pathname !== "/api/users/demo") throw new HttpError(404, "Not found");
  if (req.method !== "POST") throw new HttpError(405, "Method not allowed");
  if (process.env.NODE_ENV === "production") throw new HttpError(403, "No demo users in production");
  const body = (await readBody(req, MAX_BODY_BYTES)) ?? {};
  if (!isRecord(body)) throw new HttpError(400, "Body must be an object");
  const { count = 20 } = body;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > MAX_TEST_USERS) {
    throw new HttpError(400, `count must be a whole number from 1 to ${MAX_TEST_USERS}`);
  }
  const added = users.addAll(testUsers(count));
  return { status: 200, body: { added, existing: count - added } };
}

/** Answers one rooms request. The caller has checked the admin secret. */
export async function handleRoomsRequest(
  req: IncomingMessage,
  url: URL,
  roomId: string | null,
  instance: Hocuspocus,
  rooms: RoomsDb,
): Promise<ApiResult> {
  const method = req.method ?? "GET";

  if (roomId === null) {
    if (method !== "GET") throw new HttpError(405, "Method not allowed");
    const limitParam = Number(url.searchParams.get("limit") ?? 100);
    const limit = Number.isInteger(limitParam) ? Math.min(Math.max(limitParam, 1), MAX_LIMIT) : 100;
    return { status: 200, body: rooms.list(url.searchParams.get("startingAfter") ?? "", limit) };
  }

  switch (method) {
    case "GET": {
      const room = rooms.get(roomId);
      if (!room) throw notFound(roomId);
      return { status: 200, body: room };
    }
    case "PUT": {
      const init = parseCreate(await readBody(req, MAX_BODY_BYTES));
      return { status: 200, body: rooms.ensure(roomId, init) };
    }
    case "PATCH": {
      const room = rooms.patch(roomId, parseUpdate(await readBody(req, MAX_BODY_BYTES)));
      if (!room) throw notFound(roomId);
      // Access is decided when a connection authenticates, so drop everyone and let them come
      // back under the new rules.
      dropConnections(instance, roomId);
      return { status: 200, body: room };
    }
    case "DELETE": {
      if (!rooms.get(roomId)) throw notFound(roomId);
      if (rooms.deleting.has(roomId)) throw new HttpError(409, `Room "${roomId}" is already being deleted`);
      // Refuse (re)connections while the document unloads, or a client that reconnects at once
      // would load it again and the wait below would never end.
      rooms.deleting.add(roomId);
      try {
        dropConnections(instance, roomId);
        if (!(await waitForUnload(instance, roomId))) {
          throw new HttpError(409, `Room "${roomId}" is still in use; try again`);
        }
        rooms.remove(roomId);
      } finally {
        rooms.deleting.delete(roomId);
      }
      return { status: 204 };
    }
    default:
      throw new HttpError(405, "Method not allowed");
  }
}
