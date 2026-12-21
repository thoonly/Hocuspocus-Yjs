import type { IncomingMessage, ServerResponse } from "node:http";
import type { Extension, Hocuspocus } from "@hocuspocus/server";
import { type Access, AuthError, issueToken, resolveAccess, toPermission, verifyToken } from "./auth.ts";
import { config } from "./config.ts";
import { DEMO_USERS } from "./demo-users.ts";
import { parseStorage, storageToPlainLson, writeStorage } from "./doc-json.ts";

const ROOM_ID_RE = /^[\w:.-]{1,128}$/;
const MAX_AUTH_BODY_BYTES = 8 * 1024;
const MAX_STORAGE_BODY_BYTES = 1024 * 1024;
const STORAGE_PATH_RE = /^\/api\/rooms\/([^/]+)\/storage$/;

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function corsHeaders(origin: string | undefined): Record<string, string> {
  if (!origin || !config.allowedOrigins.includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Headers": "content-type, authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    Vary: "Origin",
  };
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...corsHeaders(req.headers.origin),
  });
  res.end(JSON.stringify(body));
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
 * Equivalent of the `/api/liveblocks-auth` endpoint you host yourself.
 * The token is scoped to the single requested room.
 */
async function handleAuth(req: IncomingMessage, res: ServerResponse) {
  const body = await readJson(req, MAX_AUTH_BODY_BYTES);
  const room = body.room;
  const userId = body.user;
  if (typeof room !== "string" || !ROOM_ID_RE.test(room)) {
    throw new HttpError(400, "Invalid room id");
  }
  if (typeof userId !== "string") throw new HttpError(400, "Missing user");

  const user = DEMO_USERS.get(userId);
  if (!user) throw new HttpError(401, "Unknown user");

  const access = resolveAccess(user.perms, room);
  if (!access) throw new HttpError(403, "No access to this room");

  const token = await issueToken(user, { [room]: [toPermission(access)] }, user.roles);
  sendJson(req, res, 200, { token });
}

/** Check `Authorization: Bearer <token>` (from /api/auth) grants at least `need` on `room`. */
async function requireAccess(req: IncomingMessage, room: string, need: Access) {
  const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
  if (!match) throw new HttpError(401, "Missing bearer token");
  let session;
  try {
    session = await verifyToken(match[1]!);
  } catch (err) {
    if (err instanceof AuthError) throw new HttpError(401, err.reason);
    throw err;
  }
  const access = resolveAccess(session.perms, room);
  if (!access || (need === "write" && access !== "write")) {
    throw new HttpError(403, need === "write" ? "No write access to this room" : "No access to this room");
  }
}

/**
 * GET  /api/rooms/:room/storage  ->  the room's Live storage, Liveblocks' typed JSON
 * POST /api/rooms/:room/storage  { liveblocksType: "LiveObject", data }  ->  replaces it
 *
 * Bearer token from /api/auth: read access to export, write access to import.
 * An import replaces the whole storage (keys it doesn't name are deleted) and
 * reaches connected clients through normal sync.
 */
async function handleStorage(req: IncomingMessage, res: ServerResponse, instance: Hocuspocus, rawRoom: string) {
  let room: string;
  try {
    room = decodeURIComponent(rawRoom);
  } catch {
    throw new HttpError(400, "Invalid room id");
  }
  if (!ROOM_ID_RE.test(room)) throw new HttpError(400, "Invalid room id");
  const isImport = req.method === "POST";
  await requireAccess(req, room, isImport ? "write" : "read");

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

export function httpExtension(): Extension {
  return {
    extensionName: "http-api",
    async onRequest({ request, response, instance }) {
      const { pathname } = new URL(request.url ?? "/", "http://localhost");
      const method = request.method ?? "GET";
      const storageRoom = STORAGE_PATH_RE.exec(pathname)?.[1];

      const route =
        (method === "GET" && pathname === "/health" && "health") ||
        (method === "POST" && pathname === "/api/auth" && "auth") ||
        ((method === "GET" || method === "POST") && storageRoom !== undefined && "storage") ||
        (method === "OPTIONS" && pathname.startsWith("/api/") && "preflight") ||
        null;
      if (!route) return; // not ours: Hocuspocus default response

      try {
        if (route === "health") sendJson(request, response, 200, { ok: true });
        else if (route === "preflight") {
          response.writeHead(204, corsHeaders(request.headers.origin));
          response.end();
        } else if (route === "storage") await handleStorage(request, response, instance, storageRoom!);
        else await handleAuth(request, response);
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
