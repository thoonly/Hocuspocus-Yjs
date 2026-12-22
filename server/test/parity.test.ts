/**
 * The room features core-workspace needs from the SDK: change subscriptions, batching, undo,
 * save status, refusals, others events, large presence.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import {
  LiveMap,
  LiveObject,
  type Room,
  type StorageUpdate,
  createClient,
} from "../../sdk/src/index.ts";
import { createCollabServer } from "../src/server.ts";

type Presence = { cursor: number; selections?: string[] };
type Mesh = LiveObject<{ id: string; x: number; y: number; meta?: { a?: number; b?: number } }>;
type Storage = { meshList: LiveMap<string, Mesh> };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what: string, cond: () => boolean, timeoutMs = 8000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${what}`);
    await sleep(20);
  }
}

let server: ReturnType<typeof createCollabServer>;
let port: number;
const cleanups: (() => void)[] = [];

const start = async (atPort = 0) => {
  server = createCollabServer({
    port: atPort,
    dbPath: ":memory:",
    quiet: true,
    stopOnSignals: false,
    maxConnectionsPerRoom: 3,
  });
  await server.listen();
  port = server.address.port;
};

before(() => start());
after(() => server.destroy());
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const token = async (room: string, user: string) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/auth`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ room, user }),
  });
  if (!res.ok) throw new Error(`auth endpoint answered ${res.status}`);
  return (await res.json()) as { token: string };
};

function client(user: string, auth?: (room: string) => Promise<{ token: string }>, throttle?: number) {
  return createClient({
    url: `ws://127.0.0.1:${port}`,
    authEndpoint: auth ?? ((room) => token(room, user)),
    throttle,
  });
}

function join(user: string, roomId: string, options: { throttle?: number; auth?: () => Promise<{ token: string }> } = {}) {
  const { room, leave } = client(user, options.auth, options.throttle).enterRoom<Presence, Storage>(roomId, {
    initialPresence: { cursor: 0 },
    initialStorage: () => ({ meshList: new LiveMap() }),
  });
  cleanups.push(leave);
  return room;
}

type R = Room<Presence, Storage>;
const ready = async (...rooms: R[]) => {
  for (const room of rooms) {
    await waitFor("synced", () => room.getStatus() === "synced" && room.isStorageReady());
    await waitFor("seeded", () => room.getStorageSnapshot()?.meshList !== undefined);
  }
};
const meshes = async (room: R) => (await room.getStorage()).root.get("meshList");
const mesh = (id: string, x = 0) => new LiveObject({ id, x, y: 0 }) as Mesh;

describe("change subscriptions", () => {
  it("reports exactly the changed keys, with a fresh snapshot inside the callback", async () => {
    const a = join("alice", "demo-p-sub");
    await ready(a);
    const b = join("bob", "demo-p-sub");
    await ready(a, b);
    const map = await meshes(b);
    const seen: string[] = [];
    map.toImmutable(); // fill the snapshot cache, which the callback must not see
    b.subscribe(
      map,
      (updates: StorageUpdate[]) => {
        for (const u of updates) {
          if (u.type === "LiveList") continue;
          for (const [k, v] of Object.entries(u.updates)) seen.push(`${u.type}:${k}:${v.type}`);
          if (u.type === "LiveObject") seen.push(`x=${(u.node as Mesh).toImmutable().x}`);
        }
        seen.push(`size=${map.toImmutable().size}`);
      },
      { isDeep: true },
    );
    (await meshes(a)).set("m1", mesh("m1"));
    await waitFor("add", () => seen.includes("LiveMap:m1:update"));
    assert.deepEqual(seen.splice(0), ["LiveMap:m1:update", "size=1"]);
    (await meshes(a)).get("m1")!.update({ x: 5 });
    await waitFor("update", () => seen.length > 0);
    assert.deepEqual(seen.splice(0), ["LiveObject:x:update", "x=5", "size=1"]);
    (await meshes(a)).delete("m1");
    await waitFor("delete", () => seen.length > 0);
    assert.deepEqual(seen, ["LiveMap:m1:delete", "size=0"]);
  });

  it("batch makes one notification, and drops undefined object properties", async () => {
    const a = join("alice", "demo-p-batch");
    await ready(a);
    const map = await meshes(a);
    let calls = 0;
    a.subscribe(map, () => calls++, { isDeep: true });
    a.batch(() => {
      map.set("m1", mesh("m1"));
      map.set("m2", new LiveObject({ id: "m2", x: 0, y: 0, meta: { a: 1, b: undefined } }) as Mesh);
    });
    assert.equal(calls, 1);
    assert.deepEqual(map.get("m2")!.toImmutable().meta, { a: 1 });
  });
});

describe("history", () => {
  it("undoes own writes only, and groups while paused", async () => {
    const a = join("alice", "demo-p-undo");
    await ready(a);
    const b = join("bob", "demo-p-undo");
    await ready(a, b);
    assert.equal(a.history.canUndo(), false, "seeding storage is not undoable");

    const am = await meshes(a);
    am.set("mine", mesh("mine"));
    (await meshes(b)).set("theirs", mesh("theirs"));
    await waitFor("theirs arrives", () => am.has("theirs"));

    a.history.pause();
    am.get("mine")!.set("x", 1);
    am.get("mine")!.set("x", 2);
    a.history.resume();
    a.history.undo();
    assert.equal(am.get("mine")!.get("x"), 0, "one step for the paused writes");
    a.history.redo();
    assert.equal(am.get("mine")!.get("x"), 2);
    a.history.undo();
    a.history.undo();
    assert.equal(am.has("mine"), false);
    assert.equal(am.has("theirs"), true);
    assert.equal(a.history.canUndo(), false);
  });

  it("restores a deleted object with its fields", async () => {
    const a = join("alice", "demo-p-restore");
    await ready(a);
    const map = await meshes(a);
    map.set("m", mesh("m", 7));
    map.delete("m");
    a.history.undo();
    assert.deepEqual(map.get("m")!.toImmutable(), { id: "m", x: 7, y: 0 });
  });
});

describe("save status and reconnect", () => {
  it("is synchronizing until the server confirms", async () => {
    const a = join("alice", "demo-p-save");
    await ready(a);
    await a.whenStorageSynchronized();
    (await meshes(a)).set("m", mesh("m"));
    assert.equal(a.getStorageStatus(), "synchronizing");
    await a.whenStorageSynchronized();
    assert.equal(a.getStorageStatus(), "synchronized");
  });

  it("reports reconnecting, then delivers writes made offline", async () => {
    const a = join("alice", "demo-p-offline");
    await ready(a);
    const b = join("bob", "demo-p-offline");
    await ready(a, b);
    const statuses: string[] = [];
    a.subscribeStatus(() => statuses.push(a.getStatus()));
    const socket = a.provider.configuration.websocketProvider;
    socket.disconnect();
    await waitFor("offline", () => a.getStatus() === "reconnecting");
    (await meshes(a)).set("offline", mesh("offline"));
    assert.equal(a.getStorageStatus(), "synchronizing");
    void socket.connect();
    await a.whenStorageSynchronized();
    assert.equal(a.getStatus(), "synced");
    const bm = await meshes(b);
    await waitFor("bob gets it", () => bm.has("offline"));
    assert.equal(statuses.includes("disconnected"), false);
  });
});

describe("refusals", () => {
  it("is not retryable when access is denied", async () => {
    const m = join("mallory", "demo-p-denied", { auth: () => token("demo-p-denied", "alice").then(() => token("private-x", "mallory")) });
    await waitFor("refused", () => m.getRefusal() !== null);
    assert.equal(m.getRefusal()!.retryable, false);
    assert.equal(m.getStatus(), "forbidden");
  });

  it("says room-full, and reconnect() gets in once someone leaves", async () => {
    const id = "demo-p-full";
    const others = [0, 1, 2].map(() => client("alice").enterRoom<Presence, Storage>(id, { initialPresence: { cursor: 0 } }));
    cleanups.push(...others.map((o) => o.leave));
    await waitFor("three in", () => others.every((o) => o.room.getStatus() === "synced"));
    const c = client("bob");
    const events: (string | null)[] = [];
    c.subscribeRefusals((_, refusal) => events.push(refusal?.reason ?? null));
    const { room, leave } = c.enterRoom<Presence, Storage>(id, { initialPresence: { cursor: 0 } });
    cleanups.push(leave);
    await waitFor("refused", () => room.getRefusal()?.reason === "room-full");
    assert.equal(c.getRoom(id), room);
    others[0]!.leave();
    await sleep(200);
    room.reconnect();
    await waitFor("admitted", () => room.getStatus() === "synced");
    assert.deepEqual(events, ["room-full", null]);
  });

  it("retries a failing auth endpoint by itself", async () => {
    let calls = 0;
    const a = join("alice", "demo-p-auth", {
      auth: async () => {
        if (calls++ === 0) throw new Error("backend down");
        return token("demo-p-auth", "alice");
      },
    });
    await waitFor("refused", () => a.getRefusal()?.reason === "auth-endpoint");
    await waitFor("recovered", () => a.getStatus() === "synced" && a.getRefusal() === null);
  });
});

describe("presence", () => {
  it("tells event listeners which connection sent", async () => {
    const a = join("alice", "demo-p-event");
    await ready(a);
    const b = join("bob", "demo-p-event");
    const got: number[] = [];
    a.subscribeEvents((e) => got.push(e.connectionId));
    await waitFor("enter", () => a.getOthers().length === 1);
    await waitFor("b synced", () => b.getStatus() === "synced");
    b.broadcastEvent("hi" as never);
    await waitFor("event", () => got.length === 1);
    assert.equal(got[0], a.getOthers()[0]!.connectionId);
  });

  it("fires others events only for others, keeping unchanged values by identity", async () => {
    const a = join("alice", "demo-p-others");
    await ready(a);
    const events: string[] = [];
    a.subscribeOthers((e) => events.push(e.type));
    const b = join("bob", "demo-p-others");
    await waitFor("enter", () => events.includes("enter"));
    b.updatePresence({ selections: ["m1", "m2"] });
    await waitFor("selection", () => a.getOthers()[0]?.presence.selections?.length === 2);
    const before = a.getOthers()[0]!.presence.selections;
    events.length = 0;
    a.updatePresence({ cursor: 9 });
    assert.equal(events.length, 0, "own changes are not others events");
    b.updatePresence({ cursor: 4 });
    await waitFor("cursor", () => a.getOthers()[0]?.presence.cursor === 4);
    assert.equal(a.getOthers()[0]!.presence.selections, before);
    b.destroy();
    await waitFor("leave", () => events.includes("leave"));
  });

  it("throttles sends but reads your own writes at once", async () => {
    const a = join("alice", "demo-p-throttle", { throttle: 100 });
    await ready(a);
    const b = join("bob", "demo-p-throttle");
    await ready(a, b);
    await sleep(150);
    let updates = 0;
    b.subscribeOthers((e) => e.type === "update" && updates++);
    for (let i = 1; i <= 10; i++) a.updatePresence({ cursor: i });
    assert.equal(a.getMyPresence().cursor, 10);
    await waitFor("last value", () => b.getOthers()[0]?.presence.cursor === 10);
    assert.ok(updates <= 2, `${updates} updates`);
  });

  it("carries a large selection", async () => {
    const a = join("alice", "demo-p-large");
    await ready(a);
    const b = join("bob", "demo-p-large");
    await ready(a, b);
    a.updatePresence({ selections: Array.from({ length: 10_000 }, (_, i) => `00000000-0000-0000-0000-${i}`) });
    await waitFor("arrives", () => b.getOthers()[0]?.presence.selections?.length === 10_000);
  });
});
