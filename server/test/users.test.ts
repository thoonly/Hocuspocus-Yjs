/** Signing in against the users table. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import Database from "better-sqlite3";
import { HocuspocusProvider } from "@hocuspocus/provider";
import WebSocket from "ws";
import * as Y from "yjs";
import { issueToken, verifyToken } from "../src/auth.ts";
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

describe("users admin API", () => {
  const adminSecret = "test-admin-secret-0123456789";
  let server: ReturnType<typeof createCollabServer>;
  let url: string;
  const call = (path: string, method = "GET", body?: unknown, secret = adminSecret) =>
    fetch(`${url}${path}`, {
      method,
      headers: { authorization: `Bearer ${secret}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  before(async () => {
    server = createCollabServer({
      port: 0,
      dbPath: ":memory:",
      quiet: true,
      stopOnSignals: false,
      seedDemoUsers: true,
      adminSecret,
    });
    await server.listen();
    url = `http://127.0.0.1:${server.address.port}`;
  });
  after(async () => {
    await server.destroy();
  });

  it("needs the admin secret", async () => {
    assert.equal((await call("/api/users", "GET", undefined, "wrong")).status, 401);
    assert.equal((await call("/api/users/demo", "POST", {}, "wrong")).status, 401);
    assert.equal((await signIn(url, "user-01")).status, 401);
  });

  it("creates demo users who can sign in, leaving existing ones alone", async () => {
    assert.deepEqual(await (await call("/api/users/demo", "POST", { count: 2 })).json(), { added: 2, existing: 0 });
    assert.deepEqual(await (await call("/api/users/demo", "POST")).json(), { added: 18, existing: 2 });
    assert.equal((await signIn(url, "user-20")).status, 200);
    const { data } = (await (await call("/api/users")).json()) as { data: { id: string }[] };
    assert.equal(data.length, 24);
    assert.equal(data[0]!.id, "alice");
  });

  it("refuses a bad count, method or path", async () => {
    for (const count of [0, 100, 1.5, "5"]) {
      assert.equal((await call("/api/users/demo", "POST", { count })).status, 400, String(count));
    }
    assert.equal((await call("/api/users", "DELETE")).status, 405);
    assert.equal((await call("/api/users/nope")).status, 404);
  });

  it("creates none in production", async () => {
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      assert.equal((await call("/api/users/demo", "POST", {})).status, 403);
    } finally {
      if (before === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = before;
    }
  });
});

describe("websocket authentication", () => {
  /** "ok", or the reason the server gave for refusing the connection to demo-1. */
  async function connect(token: string, allowAnyUser = false): Promise<string> {
    const server = createCollabServer({
      port: 0,
      dbPath: ":memory:",
      quiet: true,
      stopOnSignals: false,
      seedDemoUsers: true,
      allowAnyUser,
    });
    await server.listen();
    const provider = new HocuspocusProvider({
      url: `ws://127.0.0.1:${server.address.port}`,
      name: "demo-1",
      document: new Y.Doc(),
      token,
      WebSocketPolyfill: WebSocket,
    });
    try {
      return await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no answer to authentication")), 5000);
        const done = (result: string) => {
          clearTimeout(timer);
          resolve(result);
        };
        provider.on("authenticated", () => done("ok"));
        provider.on("authenticationFailed", ({ reason }: { reason: string }) => done(reason));
      });
    } finally {
      provider.destroy();
      await server.destroy();
    }
  }

  const tokenFor = (id: string) =>
    issueToken({ id, info: { name: id, color: "#112233" } }, { "demo-1": ["room:write"] });

  it("admits a user who is in the table", async () => {
    assert.equal(await connect(await tokenFor("alice")), "ok");
  });

  it("refuses a validly signed token for a user who is not", async () => {
    assert.equal(await connect(await tokenFor("ghost")), "forbidden");
  });

  it("refuses a token that is not a valid JWT", async () => {
    assert.equal(await connect("not-a-token"), "token-invalid");
  });

  it("admits an unknown user only when any user is allowed", async () => {
    assert.equal(await connect(await tokenFor("ghost"), true), "ok");
  });
});
