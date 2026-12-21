import type BetterSqlite3 from "better-sqlite3";
import type { Access } from "./auth.ts";

/** Longest room name accepted: the `documents` table's `name` is a varchar(255). */
export const MAX_ROOM_NAME_LENGTH = 255;

/**
 * A room's own permission strings, in the form core-workspace's room manager writes them
 * (`room:write`, `room:read`, `*:write`, `*:read`, `comments:write`, ...). Strings this server
 * does not know are kept but grant nothing.
 */
export type RoomAccesses = string[];

/** A room as the admin API returns it. Dates are ISO strings. */
export interface RoomRecord {
  id: string;
  createdAt: string;
  lastConnectionAt: string | null;
  metadata: Record<string, string | string[]>;
  defaultAccesses: RoomAccesses;
  usersAccesses: Record<string, RoomAccesses>;
}

export interface RoomUpdate {
  /** A `null` value removes that key. */
  metadata?: Record<string, string | string[] | null>;
  defaultAccesses?: RoomAccesses;
  /** A `null` value removes that user's entry. */
  usersAccesses?: Record<string, RoomAccesses | null>;
}

/** Folds a room's permission strings into one access level. */
export function accessesToAccess(perms: readonly string[]): Access | null {
  if (perms.some((p) => p === "room:write" || p === "*:write")) return "write";
  if (perms.some((p) => p === "room:read" || p === "*:read")) return "read";
  return null;
}

/**
 * What the registry grants `userId` in `room`: the more permissive of the room's default and
 * the user's own entry (as Liveblocks and core-workspace do). `null` means no access.
 */
export function registryAccess(
  room: Pick<RoomRecord, "defaultAccesses" | "usersAccesses">,
  userId: string,
): Access | null {
  const fromDefault = accessesToAccess(room.defaultAccesses);
  const own = Object.hasOwn(room.usersAccesses, userId) ? room.usersAccesses[userId] : undefined;
  const fromUser = own ? accessesToAccess(own) : null;
  if (fromUser === "write" || fromDefault === "write") return "write";
  return fromUser ?? fromDefault;
}

interface Row {
  id: string;
  created_at: string;
  last_connection_at: string | null;
  metadata: string;
  default_accesses: string;
  users_accesses: string;
}

const toRecord = (row: Row): RoomRecord => ({
  id: row.id,
  createdAt: row.created_at,
  lastConnectionAt: row.last_connection_at,
  metadata: JSON.parse(row.metadata) as RoomRecord["metadata"],
  defaultAccesses: JSON.parse(row.default_accesses) as RoomAccesses,
  usersAccesses: JSON.parse(row.users_accesses) as RoomRecord["usersAccesses"],
});

/**
 * The room registry: every room, its metadata and its permissions. It lives in the same
 * SQLite database as the documents (the `documents` table belongs to
 * `@hocuspocus/extension-sqlite`), on the same handle, so deleting a room drops both.
 *
 * @param newRoomAccesses what a room gets when it is created without saying otherwise.
 */
export function openRoomsDb(
  db: BetterSqlite3.Database,
  newRoomAccesses: RoomAccesses,
  now: () => Date = () => new Date(),
) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      last_connection_at TEXT,
      metadata TEXT NOT NULL DEFAULT '{}',
      default_accesses TEXT NOT NULL,
      users_accesses TEXT NOT NULL DEFAULT '{}'
    )
  `);

  const selectOne = db.prepare<[string], Row>("SELECT * FROM rooms WHERE id = ?");
  const selectPage = db.prepare<[string, number], Row>(
    "SELECT * FROM rooms WHERE id > ? ORDER BY id LIMIT ?",
  );
  const insert = db.prepare(
    `INSERT INTO rooms (id, created_at, metadata, default_accesses)
     VALUES (@id, @createdAt, @metadata, @defaultAccesses)
     ON CONFLICT(id) DO NOTHING`,
  );
  const update = db.prepare(
    `UPDATE rooms SET metadata = @metadata, default_accesses = @defaultAccesses,
       users_accesses = @usersAccesses WHERE id = @id`,
  );
  const touch = db.prepare("UPDATE rooms SET last_connection_at = ? WHERE id = ?");
  const deleteRoom = db.prepare("DELETE FROM rooms WHERE id = ?");
  const deleteDocument = db.prepare("DELETE FROM documents WHERE name = ?");

  const get = (id: string): RoomRecord | null => {
    const row = selectOne.get(id);
    return row ? toRecord(row) : null;
  };

  return {
    get,

    /** The room, created first if missing. An existing room is returned unchanged. */
    ensure(id: string, init: { metadata?: RoomRecord["metadata"]; defaultAccesses?: RoomAccesses } = {}) {
      insert.run({
        id,
        createdAt: now().toISOString(),
        metadata: JSON.stringify(init.metadata ?? {}),
        defaultAccesses: JSON.stringify(init.defaultAccesses ?? newRoomAccesses),
      });
      return get(id)!;
    },

    /** Pages in id order. `nextCursor` is the id to pass as `startingAfter`, or `null` at the end. */
    list(startingAfter = "", limit = 100) {
      const rows = selectPage.all(startingAfter, limit + 1);
      const data = rows.slice(0, limit).map(toRecord);
      const nextCursor = rows.length > limit ? data[data.length - 1]!.id : null;
      return { data, nextCursor };
    },

    /** Merges `changes` into the room. `null` if there is no such room. */
    patch(id: string, changes: RoomUpdate): RoomRecord | null {
      const room = get(id);
      if (!room) return null;
      const metadata = { ...room.metadata };
      for (const [k, v] of Object.entries(changes.metadata ?? {})) {
        if (v === null) delete metadata[k];
        else metadata[k] = v;
      }
      const usersAccesses = { ...room.usersAccesses };
      for (const [k, v] of Object.entries(changes.usersAccesses ?? {})) {
        if (v === null) delete usersAccesses[k];
        else usersAccesses[k] = v;
      }
      update.run({
        id,
        metadata: JSON.stringify(metadata),
        defaultAccesses: JSON.stringify(changes.defaultAccesses ?? room.defaultAccesses),
        usersAccesses: JSON.stringify(usersAccesses),
      });
      return get(id);
    },

    markConnected(id: string) {
      touch.run(now().toISOString(), id);
    },

    /** Drops the room and its stored document, in one transaction. Whether the room existed. */
    remove: db.transaction((id: string): boolean => {
      const existed = deleteRoom.run(id).changes > 0;
      deleteDocument.run(id);
      return existed;
    }),

    /** What a room nobody registered would grant: used before deciding to create it. */
    newRoomAccesses,

    /** Rooms being deleted right now. They refuse new connections until the delete is done. */
    deleting: new Set<string>(),
  };
}

export type RoomsDb = ReturnType<typeof openRoomsDb>;
