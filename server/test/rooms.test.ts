/**
 * Room registry, server-resolved permissions, the per-room connection limit and the room
 * admin API (ported from core-workspace's server/collab). A real server on a random port,
 * with the admin API on and a limit of 2 connections per room.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { LiveObject, type Room, createClient } from "../../sdk/src/index.ts";
import { createCollabServer } from "../src/server.ts";

const ADMIN_SECRET = "test-admin-secret-0123456789abcdef";
const ROOM_CAP = 2;

type TestRoom = Room<{ cursor: null }, { note?: LiveObject<{ text: string }> }, never>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(what: string, cond: () => boolean, timeoutMs = 5000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${what}`);
    await sleep(20);
  }
}

let server: ReturnType<typeof createCollabServer>;
let tmpDir: string;
let httpUrl: string;
let wsUrl: string;
const cleanups: Array<() => void> = [];

async function post(route: string, body: unknown): Promise<{ token: string }> {
  const res = await fetch(`${httpUrl}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${route} answered ${res.status}`);
  return (await res.json()) as { token: string };
}

/** An identity token: no permissions in it, the registry decides. */
const identify = (user: string) => post("/api/identify", { user });
/** An access token for one room, with the demo user's own permissions. */
const accessToken = (room: string, user: string) => post("/api/auth", { room, user });

function join(roomId: string, auth: (room: string) => Promise<{ token: string }>): TestRoom {
  const client = createClient({ url: wsUrl, authEndpoint: auth });
  const { room, leave } = client.enterRoom<{ cursor: null }, { note?: LiveObject<{ text: string }> }, never>(
    roomId,
    { initialPresence: { cursor: null } },
  );
  cleanups.push(leave);
  return room;
}

const synced = (r: TestRoom) => waitFor("room to sync", () => r.getStatus() === "synced");
const refused = (r: TestRoom) => waitFor("refusal", () => r.getStatus() === "forbidden");

async function admin(method: string, route: string, body?: unknown, secret: string | null = ADMIN_SECRET) {
  const headers: Record<string, string> = {};
  if (secret !== null) headers.authorization = `Bearer ${secret}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${httpUrl}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as any) : undefined };
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-rooms-"));
  server = createCollabServer({
    port: 0,
    dbPath: path.join(tmpDir, "rooms.db"),
    quiet: true,
    stopOnSignals: false,
    adminSecret: ADMIN_SECRET,
    maxConnectionsPerRoom: ROOM_CAP,
    newRoomAccesses: ["room:write"],
  });
  await server.listen();
  httpUrl = `http://127.0.0.1:${server.address.port}`;
  wsUrl = `ws://127.0.0.1:${server.address.port}`;
});

afterEach(async () => {
  cleanups.splice(0).forEach((leave) => leave());
  await sleep(50);
});

after(async () => {
  await server.destroy();
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
});

describe("room admin API", () => {
  it("needs the admin secret", async () => {
    assert.equal((await admin("GET", "/api/rooms", undefined, null)).status, 401);
    assert.equal((await admin("GET", "/api/rooms", undefined, "wrong-secret-wrong-secret-wrong")).status, 401);
    const { token } = await identify("alice");
    assert.equal((await admin("GET", "/api/rooms", undefined, token)).status, 401, "a user token is not enough");
    assert.equal((await admin("GET", "/api/rooms")).status, 200);
  });

  it("is off when no admin secret is configured", async () => {
    const off = createCollabServer({ port: 0, dbPath: ":memory:", quiet: true, stopOnSignals: false, adminSecret: null });
    await off.listen();
    try {
      const res = await fetch(`http://127.0.0.1:${off.address.port}/api/rooms`, {
        headers: { authorization: `Bearer ${ADMIN_SECRET}` },
      });
      assert.equal(res.status, 503);
    } finally {
      await off.destroy();
    }
  });

  it("creates, lists, updates and deletes rooms", async () => {
    const created = await admin("PUT", "/api/rooms/crud-1", { metadata: { note: "hi" } });
    assert.equal(created.status, 200);
    assert.deepEqual(created.json.defaultAccesses, ["room:write"], "new rooms get the configured default");
    assert.equal(created.json.lastConnectionAt, null);

    // Creating again keeps what is there.
    await admin("PUT", "/api/rooms/crud-1", { metadata: { note: "ignored" } });
    await admin("PUT", "/api/rooms/crud-0%2Fsub", { defaultAccesses: ["room:read"] });

    const listed = await admin("GET", "/api/rooms?startingAfter=crud-&limit=10");
    const ids = listed.json.data.map((r: { id: string }) => r.id);
    assert.deepEqual(ids.slice(0, 2), ["crud-0/sub", "crud-1"]);
    assert.equal(listed.json.data[1].metadata.note, "hi");
    assert.deepEqual(listed.json.data[0].defaultAccesses, ["room:read"]);

    const page = await admin("GET", "/api/rooms?startingAfter=crud-&limit=1");
    assert.equal(page.json.data.length, 1);
    assert.equal(page.json.nextCursor, "crud-0/sub");

    const patched = await admin("PATCH", "/api/rooms/crud-1", {
      metadata: { note: null, team: ["a", "b"] },
      defaultAccesses: [],
      usersAccesses: { alice: ["room:write"], bob: ["room:read"] },
    });
    assert.equal(patched.status, 200);
    assert.deepEqual(patched.json.metadata, { team: ["a", "b"] });
    assert.deepEqual(patched.json.defaultAccesses, []);
    assert.deepEqual(patched.json.usersAccesses, { alice: ["room:write"], bob: ["room:read"] });

    const unset = await admin("PATCH", "/api/rooms/crud-1", { usersAccesses: { bob: null } });
    assert.deepEqual(unset.json.usersAccesses, { alice: ["room:write"] });

    assert.equal((await admin("DELETE", "/api/rooms/crud-1")).status, 204);
    assert.equal((await admin("GET", "/api/rooms/crud-1")).status, 404);
    assert.equal((await admin("DELETE", "/api/rooms/crud-1")).status, 404);
    assert.equal((await admin("PATCH", "/api/rooms/crud-1", {})).status, 404);
  });

  it("rejects malformed requests", async () => {
    await admin("PUT", "/api/rooms/bad-1");
    assert.equal((await admin("PATCH", "/api/rooms/bad-1", { defaultAccesses: "room:write" })).status, 400);
    assert.equal((await admin("PATCH", "/api/rooms/bad-1", { usersAccesses: { bob: "room:read" } })).status, 400);
    assert.equal((await admin("PATCH", "/api/rooms/bad-1", { metadata: { n: 1 } })).status, 400);
    assert.equal((await admin("PUT", "/api/rooms/bad-1", [1])).status, 400);
    assert.equal((await admin("POST", "/api/rooms")).status, 405);
    assert.equal((await admin("GET", `/api/rooms/${"x".repeat(256)}`)).status, 400);
  });

  it("deletes a room's stored document with it", async () => {
    const room = "delete-doc";
    await admin("PUT", `/api/rooms/${room}`);
    const sample = {
      liveblocksType: "LiveObject",
      data: { note: { liveblocksType: "LiveObject", data: { text: "keep me?" } } },
    };
    // The admin secret may import and export storage too (for migrations).
    const imported = await admin("POST", `/api/rooms/${room}/storage`, sample);
    assert.equal(imported.status, 200);
    assert.deepEqual((await admin("GET", `/api/rooms/${room}/storage`)).json, sample);

    assert.equal((await admin("DELETE", `/api/rooms/${room}`)).status, 204);
    assert.deepEqual((await admin("GET", `/api/rooms/${room}/storage`)).json, {
      liveblocksType: "LiveObject",
      data: {},
    });
  });
});

describe("deleting a room people are in", () => {
  it("drops them, removes the room, and (with new rooms closed) keeps them out", async () => {
    const closed = createCollabServer({
      port: 0,
      dbPath: ":memory:",
      quiet: true,
      stopOnSignals: false,
      adminSecret: ADMIN_SECRET,
      newRoomAccesses: [],
    });
    await closed.listen();
    const base = `http://127.0.0.1:${closed.address.port}`;
    const call = (method: string, route: string, body?: unknown) =>
      fetch(`${base}${route}`, {
        method,
        headers: { authorization: `Bearer ${ADMIN_SECRET}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    try {
      const room = "doomed";
      await call("PUT", `/api/rooms/${room}`, { defaultAccesses: ["room:write"] });
      const client = createClient({ url: `ws://127.0.0.1:${closed.address.port}`, authEndpoint: () => identify("bob") });
      const entered = client.enterRoom<{ cursor: null }, { note?: LiveObject<{ text: string }> }>(room, {
        initialPresence: { cursor: null },
      });
      cleanups.push(entered.leave);
      const bob = entered.room as unknown as TestRoom;
      await synced(bob);
      bob.mutate(({ storage }) => storage.set("note", new LiveObject({ text: "bye" })));
      await sleep(100);

      assert.equal((await call("DELETE", `/api/rooms/${room}`)).status, 204);
      assert.equal((await call("GET", `/api/rooms/${room}`)).status, 404);
      // Bob reconnects at once, but an unregistered room is closed on this server.
      await refused(bob);
      assert.equal(bob.getAuthError(), "forbidden");
      assert.equal((await call("GET", `/api/rooms/${room}`)).status, 404, "bob did not bring it back");
      const storage = await (await call("GET", `/api/rooms/${room}/storage`)).json();
      assert.deepEqual(storage, { liveblocksType: "LiveObject", data: {} });
    } finally {
      cleanups.splice(0).forEach((leave) => leave());
      await sleep(50);
      await closed.destroy();
    }
  });
});

describe("room registry and server-resolved access", () => {
  it("registers a room on its first connection", async () => {
    assert.equal((await admin("GET", "/api/rooms/first-entry")).status, 404);
    const a = join("first-entry", () => identify("alice"));
    await synced(a);
    const room = (await admin("GET", "/api/rooms/first-entry")).json;
    assert.deepEqual(room.defaultAccesses, ["room:write"]);
    assert.ok(room.lastConnectionAt, "lastConnectionAt is stamped");
    assert.equal(a.canWrite, true);
  });

  it("does not register a room for a refused connection", async () => {
    // An access token for demo-a does not open demo-b.
    const r = join("demo-refused-b", () => accessToken("demo-refused-a", "alice"));
    await refused(r);
    assert.equal(r.getAuthError(), "forbidden");
    assert.equal((await admin("GET", "/api/rooms/demo-refused-b")).status, 404);
  });

  it("identity tokens get what the registry grants: write, read or nothing", async () => {
    const room = "registry-closed";
    await admin("PUT", `/api/rooms/${room}`, { defaultAccesses: [] });
    await admin("PATCH", `/api/rooms/${room}`, {
      usersAccesses: { alice: ["room:write"], carol: ["room:read"] },
    });

    const bob = join(room, () => identify("bob"));
    await refused(bob);
    assert.equal(bob.getAuthError(), "forbidden");

    const alice = join(room, () => identify("alice"));
    const carol = join(room, () => identify("carol"));
    await Promise.all([synced(alice), synced(carol)]);
    assert.equal(alice.canWrite, true);
    assert.equal(carol.canWrite, false);
  });

  it("takes the more permissive of the room default and the user's entry", async () => {
    const room = "registry-mixed";
    await admin("PUT", `/api/rooms/${room}`, { defaultAccesses: ["*:read"] });
    await admin("PATCH", `/api/rooms/${room}`, { usersAccesses: { alice: ["*:write"], bob: ["comments:write"] } });

    const alice = join(room, () => identify("alice"));
    const bob = join(room, () => identify("bob"));
    await Promise.all([synced(alice), synced(bob)]);
    assert.equal(alice.canWrite, true);
    assert.equal(bob.canWrite, false, "an entry that grants nothing does not lower the default");
  });

  it("applies a permission change to people already connected", async () => {
    const room = "registry-live-change";
    await admin("PUT", `/api/rooms/${room}`, { defaultAccesses: ["room:write"] });
    const bob = join(room, () => identify("bob"));
    await synced(bob);
    assert.equal(bob.canWrite, true);

    await admin("PATCH", `/api/rooms/${room}`, { defaultAccesses: ["room:read"] });
    await waitFor("bob to come back read-only", () => bob.getStatus() === "synced" && !bob.canWrite);
  });

  it("leaves access tokens to their own permissions, as Liveblocks does", async () => {
    const room = "demo-registry-bypass";
    await admin("PUT", `/api/rooms/${room}`, { defaultAccesses: [] });
    const alice = join(room, () => accessToken(room, "alice"));
    await synced(alice);
    assert.equal(alice.canWrite, true);
  });

  it("checks identity tokens against the registry on the storage endpoint", async () => {
    const room = "registry-storage";
    await admin("PUT", `/api/rooms/${room}`, { defaultAccesses: [] });
    await admin("PATCH", `/api/rooms/${room}`, { usersAccesses: { carol: ["room:read"] } });
    const get = async (user: string) =>
      (
        await fetch(`${httpUrl}/api/rooms/${room}/storage`, {
          headers: { authorization: `Bearer ${(await identify(user)).token}` },
        })
      ).status;
    assert.equal(await get("carol"), 200);
    assert.equal(await get("bob"), 403);
  });
});

describe("per-room connection limit", () => {
  it(`refuses connection ${ROOM_CAP + 1} with room-full, and admits again once someone leaves`, async () => {
    const room = "capped";
    const first = createClient({ url: wsUrl, authEndpoint: () => identify("alice") }).enterRoom(room, {
      initialPresence: { cursor: null },
    });
    const a = first.room as unknown as TestRoom;
    const b = join(room, () => identify("bob"));
    await Promise.all([synced(a), synced(b)]);

    const c = join(room, () => identify("carol"));
    await refused(c);
    assert.equal(c.getAuthError(), "room-full");

    first.leave();
    await sleep(200);
    const d = join(room, () => identify("carol"));
    await synced(d);
  });
});
