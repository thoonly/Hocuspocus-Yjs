import type BetterSqlite3 from "better-sqlite3";
import type { RoomPermissions, UserInfo } from "../../sdk/src/protocol.ts";

/** A user who can sign in through /api/auth and /api/identify. */
export interface User {
  id: string;
  info: UserInfo;
  /** What an access token (/api/auth) may carry. Identity tokens use the room registry instead. */
  perms: RoomPermissions;
  /** Free-form roles. The demo room rules use "approver". */
  roles: string[];
}

interface Row {
  id: string;
  name: string;
  color: string;
  avatar: string | null;
  perms: string;
  roles: string;
}

const toUser = (row: Row): User => ({
  id: row.id,
  info: { name: row.name, color: row.color, ...(row.avatar ? { avatar: row.avatar } : {}) },
  perms: JSON.parse(row.perms) as RoomPermissions,
  roles: JSON.parse(row.roles) as string[],
});

/**
 * The users table, in the same SQLite database as the rooms and documents. It holds no
 * passwords: who is asking is still not checked.
 *
 * @param seed users to insert if the table is empty.
 */
export function openUsersDb(db: BetterSqlite3.Database, seed: readonly User[] = []) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT NOT NULL,
      avatar TEXT,
      perms TEXT NOT NULL DEFAULT '{}',
      roles TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    )
  `);

  const selectOne = db.prepare<[string], Row>("SELECT * FROM users WHERE id = ?");
  const selectAll = db.prepare<[], Row>("SELECT * FROM users ORDER BY id");
  const selectAny = db.prepare("SELECT 1 FROM users LIMIT 1");
  const insert = db.prepare(
    `INSERT INTO users (id, name, color, avatar, perms, roles, created_at)
     VALUES (@id, @name, @color, @avatar, @perms, @roles, @createdAt)
     ON CONFLICT(id) DO NOTHING`,
  );

  /** Inserts the user. `false`, changing nothing, if the id is taken. */
  const add = ({ id, info, perms, roles }: User): boolean =>
    insert.run({
      id,
      name: info.name,
      color: info.color,
      avatar: info.avatar ?? null,
      perms: JSON.stringify(perms),
      roles: JSON.stringify(roles),
      createdAt: new Date().toISOString(),
    }).changes > 0;

  db.transaction(() => {
    if (!selectAny.get()) seed.forEach(add);
  })();

  return {
    add,
    /** Adds those whose id is free, in one transaction. How many were added. */
    addAll: db.transaction((list: readonly User[]): number => list.filter(add).length),
    /** Every user, in id order. */
    list: (): User[] => selectAll.all().map(toUser),
    get(id: string): User | null {
      const row = selectOne.get(id);
      return row ? toUser(row) : null;
    },
  };
}

export type UsersDb = ReturnType<typeof openUsersDb>;
