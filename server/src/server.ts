import fs from "node:fs";
import path from "node:path";
import { Logger } from "@hocuspocus/extension-logger";
import { SQLite } from "@hocuspocus/extension-sqlite";
import { Server } from "@hocuspocus/server";
import { config } from "./config.ts";
import { logDocumentsExtension } from "./doc-json.ts";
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
  /** Print each room as JSON when it is stored. Default: config.logDocuments, and never when quiet. */
  logDocuments?: boolean;
  /** Log lifecycle events (load, store, connect, disconnect, HTTP). Default: config.logEvents, and never when quiet. */
  logEvents?: boolean;
  stopOnSignals?: boolean;
  /** Largest WebSocket message in bytes (ws maxPayload). Default: config.maxMessageBytes. */
  maxMessageBytes?: number;
}

export function createCollabServer(opts: CollabServerOptions = {}) {
  const dbPath = opts.dbPath ?? config.dbPath;
  const quiet = opts.quiet ?? false;
  const logDocuments = opts.logDocuments ?? (config.logDocuments && !quiet);
  const logEvents = opts.logEvents ?? (config.logEvents && !quiet);
  if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  return new Server<Ctx>({
    name: "collab-poc",
    port: opts.port ?? config.port,
    quiet,
    stopOnSignals: opts.stopOnSignals ?? true,
    // Persist at most every 1s after a change (and at least every 5s while busy).
    // A room is also stored immediately when its last client leaves.
    debounce: 1000,
    maxDebounce: 5000,
    // Applies before authentication: caps what an anonymous socket can make us buffer.
    websocketOptions: { maxPayload: opts.maxMessageBytes ?? config.maxMessageBytes },
    extensions: [
      // First, so its onRequest line prints before httpExtension ends the hook chain.
      ...(logEvents ? [new Logger({ onChange: config.logChanges })] : []),
      new ClosingSQLite({ database: dbPath }),
      httpExtension(),
      realtimeExtension(),
      ...(logDocuments ? [logDocumentsExtension()] : []),
    ],
  });
}
