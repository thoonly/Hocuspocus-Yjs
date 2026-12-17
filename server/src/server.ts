import fs from "node:fs";
import path from "node:path";
import { SQLite } from "@hocuspocus/extension-sqlite";
import { Server } from "@hocuspocus/server";
import { config } from "./config.ts";
import { httpExtension } from "./http.ts";
import { type Ctx, realtimeExtension } from "./realtime.ts";

/** The stock extension never closes its handle; do it on shutdown (after rooms are stored). */
class ClosingSQLite extends SQLite {
  async onDestroy() {
    this.db?.close();
  }
}

export interface CollabServerOptions {
  port?: number;
  /** SQLite file, or ":memory:". */
  dbPath?: string;
  quiet?: boolean;
  stopOnSignals?: boolean;
}

export function createCollabServer(opts: CollabServerOptions = {}) {
  const dbPath = opts.dbPath ?? config.dbPath;
  if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  return new Server<Ctx>({
    name: "collab-poc",
    port: opts.port ?? config.port,
    quiet: opts.quiet ?? false,
    stopOnSignals: opts.stopOnSignals ?? true,
    // Persist at most every 1s after a change (and at least every 5s while busy).
    // A room is also stored immediately when its last client leaves.
    debounce: 1000,
    maxDebounce: 5000,
    // Applies before authentication: caps what an anonymous socket can make us buffer.
    websocketOptions: { maxPayload: 2 * 1024 * 1024 },
    extensions: [
      new ClosingSQLite({ database: dbPath }),
      httpExtension(),
      realtimeExtension(),
    ],
  });
}
