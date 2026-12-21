import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

const DEV_SECRET = "dev-only-secret-do-not-use-in-production-0123456789";

/** Read a positive integer from the environment; fail fast on junk instead of silently using NaN. */
function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer (bytes), got "${raw}"`);
  }
  return value;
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
  /** Also log every document update. Off unless LOG_CHANGES=1: it fires on every keystroke/drag. */
  logChanges: process.env.LOG_CHANGES === "1",
  /**
   * Largest single WebSocket message (bytes) the server accepts. Passed to `ws` as maxPayload.
   * It applies before authentication, so it also caps what an anonymous socket can make us buffer.
   * Larger messages close the socket with code 1009. Default 2 MiB.
   */
  maxMessageBytes: positiveIntFromEnv("MAX_MESSAGE_BYTES", 2 * 1024 * 1024),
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
