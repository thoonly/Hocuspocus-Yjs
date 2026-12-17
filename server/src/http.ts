import type { IncomingMessage, ServerResponse } from "node:http";
import type { Extension } from "@hocuspocus/server";
import { issueToken, resolveAccess, toPermission } from "./auth.ts";
import { config } from "./config.ts";
import { DEMO_USERS } from "./demo-users.ts";

const ROOM_ID_RE = /^[\w:.-]{1,128}$/;
const MAX_BODY_BYTES = 8 * 1024;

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
    "Access-Control-Allow-Methods": "POST, OPTIONS",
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

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Body too large");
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
  const body = await readJson(req);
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

export function httpExtension(): Extension {
  return {
    extensionName: "http-api",
    async onRequest({ request, response }) {
      const { pathname } = new URL(request.url ?? "/", "http://localhost");
      const method = request.method ?? "GET";

      const route =
        (method === "GET" && pathname === "/health" && "health") ||
        (method === "POST" && pathname === "/api/auth" && "auth") ||
        (method === "OPTIONS" && pathname.startsWith("/api/") && "preflight") ||
        null;
      if (!route) return; // not ours: Hocuspocus default response

      try {
        if (route === "health") sendJson(request, response, 200, { ok: true });
        else if (route === "preflight") {
          response.writeHead(204, corsHeaders(request.headers.origin));
          response.end();
        } else await handleAuth(request, response);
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
