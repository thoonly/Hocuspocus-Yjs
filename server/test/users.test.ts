/** Signing in against the users table. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import Database from "better-sqlite3";
import { verifyToken } from "../src/auth.ts";
import { createCollabServer } from "../src/server.ts";
import { openUsersDb } from "../src/users-db.ts";

let tmpDir: string;
let dbPath: string;

async function withServer(seedDemoUsers: boolean, run: (url: string) => Promise<void>) {
  const server = createCollabServer({ port: 0, dbPath, quiet: true, stopOnSignals: false, seedDemoUsers });
  await server.listen();
  try {
    await run(`http://127.0.0.1:${server.address.port}`);
  } finally {
    await server.destroy();
  }
}

const signIn = (url: string, user: string) =>
  fetch(`${url}/api/auth`, { method: "POST", body: JSON.stringify({ room: "demo-1", user }) });

function withUsers(run: (users: ReturnType<typeof openUsersDb>, db: Database.Database) => void) {
  const db = new Database(dbPath);
  try {
    run(openUsersDb(db), db);
  } finally {
    db.close();
  }
}

describe("users table", () => {
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-users-"));
    dbPath = path.join(tmpDir, "rooms.db");
  });
  after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it("knows nobody when it is not seeded", () =>
    withServer(false, async (url) => {
      assert.equal((await signIn(url, "alice")).status, 401);
    }));

  it("signs in a user added to it, with their stored details", () =>
    withServer(false, async (url) => {
      const dana = {
        id: "dana",
        info: { name: "Dana", color: "#112233", avatar: "https://example.com/d.png" },
        perms: { "demo-*": ["room:write" as const] },
        roles: ["approver"],
      };
      withUsers((users) => {
        assert.equal(users.add(dana), true);
        assert.equal(users.add(dana), false);
      });
      const res = await signIn(url, "dana");
      assert.equal(res.status, 200);
      const session = await verifyToken(((await res.json()) as { token: string }).token);
      assert.deepEqual(session.user, { id: "dana", ...dana.info });
      assert.deepEqual(session.roles, ["approver"]);
    }));

  it("does not seed a table that already has users", () =>
    withServer(true, async (url) => {
      assert.equal((await signIn(url, "alice")).status, 401);
    }));

  it("seeds an empty table, and keeps changes across restarts", async () => {
    withUsers((_, db) => db.prepare("DELETE FROM users").run());
    await withServer(true, async (url) => {
      assert.equal((await signIn(url, "alice")).status, 200);
    });
    withUsers((_, db) => db.prepare("DELETE FROM users WHERE id = 'bob'").run());
    await withServer(true, async (url) => {
      assert.equal((await signIn(url, "bob")).status, 401);
      assert.equal((await signIn(url, "alice")).status, 200);
    });
  });
});
