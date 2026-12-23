import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

const DEV_SECRET = "dev-only-secret-do-not-use-in-production-0123456789";

/** Read an integer from the environment; fail fast on junk instead of silently using NaN. */
function intFromEnv(name: string, fallback: number, min: 0 | 1): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`${name} must be a ${min === 0 ? "non-negative" : "positive"} integer, got "${raw}"`);
  }
  return value;
}

const MIN_ADMIN_SECRET_LENGTH = 24;

function adminSecretFromEnv(): string | null {
  const raw = process.env.ADMIN_SECRET?.trim();
  if (!raw) return null;
  if (raw.length < MIN_ADMIN_SECRET_LENGTH) {
    throw new Error(`ADMIN_SECRET must be at least ${MIN_ADMIN_SECRET_LENGTH} characters`);
  }
  return raw;
}

export const config = {
  port: Number(process.env.PORT ?? 1234),
  /** SQLite file. Rooms are persisted here as Yjs binary state. */
  dbPath: process.env.DB_PATH ?? path.resolve(here, "../data/rooms.db"),
  /** HS256 key used to sign/verify room access tokens. */
  authSecret: process.env.AUTH_SECRET ?? DEV_SECRET,
  /** Browser origins allowed to call POST /api/auth. */
  allowedOrigins: (
    process.env.ALLOWED_ORIGINS ?? "http://localhost:5173,http://127.0.0.1:5173"
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  /** Print each room as JSON when it is stored. On unless LOG_DOCUMENTS=0 or in production. */
  logDocuments:
    (process.env.LOG_DOCUMENTS ?? (process.env.NODE_ENV === "production" ? "0" : "1")) !== "0",
  /** Log room/connection/HTTP lifecycle events (Hocuspocus Logger). On unless LOG_EVENTS=0 or in production. */
  logEvents:
    (process.env.LOG_EVENTS ?? (process.env.NODE_ENV === "production" ? "0" : "1")) !== "0",
  /** Swagger UI at /docs. On unless API_DOCS=0 or in production. */
  apiDocs: (process.env.API_DOCS ?? (process.env.NODE_ENV === "production" ? "0" : "1")) !== "0",
  /**
   * Fill an empty users table with the demo users, who need no password. On unless
   * SEED_DEMO_USERS=0 or in production.
   */
  seedDemoUsers:
    (process.env.SEED_DEMO_USERS ?? (process.env.NODE_ENV === "production" ? "0" : "1")) !== "0",
  /** Also log every document update. Off unless LOG_CHANGES=1: it fires on every keystroke/drag. */
  logChanges: process.env.LOG_CHANGES === "1",
  /**
   * Largest single WebSocket message (bytes) the server accepts. Passed to `ws` as maxPayload.
   * It applies before authentication, so it also caps what an anonymous socket can make us buffer.
   * Larger messages close the socket with code 1009. Default 4 MiB. A large board
   * or offline backlog is one message, and core-workspace's write budget assumed 32 MiB.
   */
  maxMessageBytes: intFromEnv("MAX_MESSAGE_BYTES", 4 * 1024 * 1024, 1),
  /**
   * Largest presence one connection may publish; above it only the verified identity is
   * passed on. Default 4 MiB, room for a 10,000-object selection plus edit claims.
   */
  maxPresenceBytes: intFromEnv("MAX_PRESENCE_BYTES", 4 * 1024 * 1024, 1),
  /**
   * Connections one room accepts before refusing more with `room-full`. 0 = no limit.
   * Counted when a connection authenticates; two arriving at the same moment can both get in.
   */
  maxConnectionsPerRoom: intFromEnv("MAX_CONNECTIONS_PER_ROOM", 0, 0),
  /**
   * Server-only secret for the room admin API (`/api/rooms`), sent as `Authorization: Bearer`.
   * Unset = the admin API is turned off. Never ship it to a browser.
   */
  adminSecret: adminSecretFromEnv(),
  /**
   * `defaultAccesses` of a room created without saying otherwise: by the admin API, or on its
   * first connection. Comma-separated; empty = closed to everyone without a per-user entry.
   * Only identity tokens (no `perms`) are checked against the registry.
   */
  newRoomAccesses: (process.env.NEW_ROOM_ACCESSES ?? "room:write")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  /**
   * DEV ONLY. Lets POST /api/identify name any user, without a password, for apps that have no
   * sign-in of their own yet. It also lets tokens for users who are not in the users table
   * connect. Refused when NODE_ENV=production.
   */
  allowAnyUser: process.env.ALLOW_ANY_USER === "1" && process.env.NODE_ENV !== "production",
  tokenTtlSeconds: 60 * 60,
  issuer: "collab-poc",
};

export type Config = typeof config;

if (config.authSecret === DEV_SECRET) {
  if (process.env.NODE_ENV === "production") {
    throw new Error("AUTH_SECRET must be set when NODE_ENV=production");
  }
  console.warn(
    "[collab] Using the built-in dev AUTH_SECRET. Fine for a POC, never for production.",
  );
}
