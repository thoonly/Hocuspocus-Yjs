import fs from "node:fs";
import path from "node:path";
import { Logger } from "@hocuspocus/extension-logger";
import { SQLite, schema as documentsSchema } from "@hocuspocus/extension-sqlite";
import { Server } from "@hocuspocus/server";
import Database from "better-sqlite3";
import { config } from "./config.ts";
import { DEMO_USERS } from "./demo-users.ts";
import { logDocumentsExtension } from "./doc-json.ts";
import { httpExtension } from "./http.ts";
import { type Ctx, realtimeExtension } from "./realtime.ts";
import { type RoomAccesses, openRoomsDb } from "./rooms-db.ts";
import { openUsersDb } from "./users-db.ts";

/**
 * The stock extension opens its own handle in `onConfigure` and never closes it. This one uses
 * the handle the room registry shares (so `:memory:` is one database, and deleting a room can
 * drop its document), and closes it on shutdown, after rooms are stored.
 */
class SharedSQLite extends SQLite {
  constructor(private readonly handle: Database.Database) {
    super({ database: handle.name });
  }
  async onConfigure() {
    this.db = this.handle;
  }
  async onDestroy() {
    this.handle.close();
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
  /** Largest presence passed on to others, in bytes. Default: config.maxPresenceBytes. */
  maxPresenceBytes?: number;
  /** Connections per room before `room-full`; 0 = no limit. Default: config.maxConnectionsPerRoom. */
  maxConnectionsPerRoom?: number;
  /** Bearer secret for the room admin API; `null` turns it off. Default: config.adminSecret. */
  adminSecret?: string | null;
  /** `defaultAccesses` of a room created without saying otherwise. Default: config.newRoomAccesses. */
  newRoomAccesses?: RoomAccesses;
  /** Swagger UI at /docs. Default: config.apiDocs. */
  apiDocs?: boolean;
  /** Fill an empty users table with the demo users. Default: config.seedDemoUsers. */
  seedDemoUsers?: boolean;
}

export function createCollabServer(opts: CollabServerOptions = {}) {
  const dbPath = opts.dbPath ?? config.dbPath;
  const quiet = opts.quiet ?? false;
  const logDocuments = opts.logDocuments ?? (config.logDocuments && !quiet);
  const logEvents = opts.logEvents ?? (config.logEvents && !quiet);
  if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = new Database(dbPath);
  db.exec(documentsSchema);
  const rooms = openRoomsDb(db, opts.newRoomAccesses ?? config.newRoomAccesses);
  const users = openUsersDb(db, (opts.seedDemoUsers ?? config.seedDemoUsers) ? DEMO_USERS : []);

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
      new SharedSQLite(db),
      httpExtension({
        rooms,
        users,
        adminSecret: opts.adminSecret === undefined ? config.adminSecret : opts.adminSecret,
        apiDocs: opts.apiDocs ?? config.apiDocs,
      }),
      realtimeExtension({
        rooms,
        maxConnectionsPerRoom: opts.maxConnectionsPerRoom ?? config.maxConnectionsPerRoom,
        maxPresenceBytes: opts.maxPresenceBytes ?? config.maxPresenceBytes,
      }),
      ...(logDocuments ? [logDocumentsExtension()] : []),
    ],
  });
}
