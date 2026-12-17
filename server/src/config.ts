import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

const DEV_SECRET = "dev-only-secret-do-not-use-in-production-0123456789";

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
