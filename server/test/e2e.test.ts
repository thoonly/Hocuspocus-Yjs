/**
 * End-to-end tests: a real Hocuspocus server (random port, temp SQLite file)
 * driven through the client SDK, exactly like the browser demo uses it.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import * as Y from "yjs";
import {
  LiveList,
  LiveMap,
  LiveObject,
  ReadOnlyError,
  type Room,
  type RoomEvent,
  createClient,
  fromPlainLson,
  toPlainLson,
} from "../../sdk/src/index.ts";
import { parseStorage } from "../src/doc-json.ts";
import { createCollabServer } from "../src/server.ts";

type Presence = { cursor: { x: number; y: number } | null };
type Events = { type: "reaction"; emoji: string } | { type: "blob"; data: string };
type Settings = LiveObject<{
  title: string;
  theme: string;
  tags: LiveList<string>;
  meta: LiveObject<{ owner: string }>;
}>;
type Card = LiveObject<{ id: string; label: string; checks: LiveList<string> }>;
type Storage = {
  settings?: Settings;
  cards?: LiveList<Card>;
  scores?: LiveMap<string, number>;
};
type TestRoom = Room<Presence, Storage, Events>;
type Todo = {
  id: string;
  text: string;
  done: boolean;
  status: "draft" | "pending" | "approved";
  approvedBy?: string;
  approvedAt?: number;
};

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

async function fetchToken(room: string, user: string): Promise<{ token: string }> {
  const res = await fetch(`${httpUrl}/api/auth`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ room, user }),
  });
  if (!res.ok) throw new Error(`auth endpoint answered ${res.status}`);
  return (await res.json()) as { token: string };
}

/** Join `roomId` as a demo user, through the SDK. */
function join(
  user: string,
  roomId: string,
  authEndpoint?: (room: string) => Promise<{ token: string }>,
  initialStorage?: () => Storage,
): TestRoom {
  const client = createClient({
    url: wsUrl,
    authEndpoint: authEndpoint ?? ((room) => fetchToken(room, user)),
  });
  const { room, leave } = client.enterRoom<Presence, Storage, Events>(roomId, {
    initialPresence: { cursor: null },
    initialStorage,
  });
  cleanups.push(leave);
  return room;
}

const synced = (r: TestRoom) => waitFor("room to sync", () => r.getStatus() === "synced");
const todosOf = (r: TestRoom) => r.getArrayStore<Todo>("todos").getSnapshot();

function addTodo(room: TestRoom, text: string): string {
  const id = crypto.randomUUID();
  room.mutate(({ getArray }) => {
    const todo = new Y.Map<unknown>();
    todo.set("id", id);
    todo.set("text", text);
    todo.set("done", false);
    todo.set("status", "draft"); // the demo room rules require new items to be drafts
    getArray("todos").push([todo]);
  });
  return id;
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-e2e-"));
  server = createCollabServer({
    port: 0,
    dbPath: path.join(tmpDir, "rooms.db"),
    quiet: true,
    maxMessageBytes: 2 * 1024 * 1024,
    maxPresenceBytes: 8 * 1024,
    stopOnSignals: false,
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

describe("auth endpoint", () => {
  it("issues room-scoped tokens and refuses everything else", async () => {
    const post = (body: unknown) =>
      fetch(`${httpUrl}/api/auth`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    assert.equal((await post({ room: "demo-1", user: "alice" })).status, 200);
    assert.equal((await post({ room: "demo-1", user: "mallory" })).status, 403);
    assert.equal((await post({ room: "demo-1", user: "nobody" })).status, 401);
    assert.equal((await post({ room: "../etc", user: "alice" })).status, 400);
    assert.equal((await post({ room: "demo-1", user: "__proto__" })).status, 401);
    assert.equal((await fetch(`${httpUrl}/health`)).status, 200);
  });

  it("answers CORS preflight only for allowed origins", async () => {
    const preflight = (origin: string) =>
      fetch(`${httpUrl}/api/auth`, { method: "OPTIONS", headers: { origin } });

    const ok = await preflight("http://localhost:5173");
    assert.equal(ok.headers.get("access-control-allow-origin"), "http://localhost:5173");
    const bad = await preflight("https://evil.example");
    assert.equal(bad.headers.get("access-control-allow-origin"), null);
  });
});

describe("room access", () => {
  it("rejects a user the auth endpoint refuses", async () => {
    const room = join("mallory", "demo-denied");
    await waitFor("forbidden", () => room.getStatus() === "forbidden");
    // The auth callback's own message, not the provider's "Failed to get token…" wrapper.
    assert.equal(room.getAuthError(), "auth endpoint answered 403");
  });

  it("rejects a token with a tampered signature", async () => {
    const room = join("alice", "demo-tamper", async (r) => {
      const { token } = await fetchToken(r, "alice");
      // Change the FIRST signature character: all 6 of its bits are significant.
      // (The last base64url char has 2 padding bits, so flipping it can leave the bytes unchanged.)
      const [header, payload, sig] = token.split(".") as [string, string, string];
      const tampered = (sig.startsWith("A") ? "B" : "A") + sig.slice(1);
      return { token: `${header}.${payload}.${tampered}` };
    });
    await waitFor("forbidden", () => room.getStatus() === "forbidden");
    assert.equal(room.getAuthError(), "token-invalid");
  });

  it("rejects a token that was issued for a different room", async () => {
    const room = join("alice", "demo-other", async () => fetchToken("demo-issued-for", "alice"));
    await waitFor("forbidden", () => room.getStatus() === "forbidden");
    assert.equal(room.getAuthError(), "forbidden");
  });
});

describe("transport limits", () => {
  it("closes a socket that sends a frame larger than 2 MiB", async () => {
    const ws = new WebSocket(wsUrl);
    const closed = new Promise<number>((resolve) => ws.addEventListener("close", (e) => resolve(e.code)));
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("could not open socket")));
    });
    ws.send(new Uint8Array(3 * 1024 * 1024));
    assert.equal(await closed, 1009); // 1009 = "message too big"
  });
});

describe("presence", () => {
  it("shows verified identity and live updates, and removes users who leave", async () => {
    const alice = join("alice", "demo-presence");
    const bob = join("bob", "demo-presence");
    await Promise.all([synced(alice), synced(bob)]);

    await waitFor("bob sees alice", () => bob.getOthers().length === 1);
    const seen = bob.getOthers()[0]!;
    assert.equal(seen.id, "alice");
    assert.equal(seen.info.name, "Alice");
    assert.equal(seen.canWrite, true);
    assert.equal(bob.getSelf()?.id, "bob");

    alice.updatePresence({ cursor: { x: 0.25, y: 0.75 } });
    await waitFor("cursor arrives", () => bob.getOthers()[0]?.presence.cursor?.x === 0.25);
    assert.deepEqual(bob.getOthers()[0]!.presence.cursor, { x: 0.25, y: 0.75 });

    // Leaving a room removes you from everyone's `others`.
    alice.destroy();
    await waitFor("alice disappears", () => bob.getOthers().length === 0);
  });

  it("lets viewers show presence", async () => {
    const alice = join("alice", "demo-viewer-presence");
    const carol = join("carol", "demo-viewer-presence");
    await Promise.all([synced(alice), synced(carol)]);

    carol.updatePresence({ cursor: { x: 0.5, y: 0.5 } });
    await waitFor("viewer cursor", () => alice.getOthers()[0]?.presence.cursor?.x === 0.5);
    assert.equal(alice.getOthers()[0]!.canWrite, false);
  });

  it("stamps identity on the server: clients cannot impersonate or inject fields", async () => {
    const alice = join("alice", "demo-spoof");
    const bob = join("bob", "demo-spoof");
    await Promise.all([synced(alice), synced(bob)]);
    await waitFor("bob sees alice", () => bob.getOthers().length === 1);

    // Alice tries to present herself as someone else and to smuggle in extra fields.
    const awareness = alice.provider.awareness!;
    awareness.setLocalState({
      user: { id: "admin", name: "Totally Admin", color: "#000000", canWrite: true },
      evil: "<script>",
      presence: { cursor: { x: 0.111, y: 0.222 } },
    });

    await waitFor("forged state arrives", () => bob.getOthers()[0]?.presence.cursor?.x === 0.111);
    const other = bob.getOthers()[0]!;
    assert.equal(other.id, "alice");
    assert.equal(other.info.name, "Alice");

    const raw = bob.provider.awareness!.getStates().get(other.connectionId)!;
    assert.equal("evil" in raw, false, "unknown awareness fields must be dropped");
  });

  it("strips oversized presence (> 8 KiB) down to the verified identity", async () => {
    const alice = join("alice", "demo-big-presence");
    const bob = join("bob", "demo-big-presence");
    await Promise.all([synced(alice), synced(bob)]);
    await waitFor("bob sees alice", () => bob.getOthers().length === 1);

    alice.updatePresence({ cursor: { x: 1, y: 1, junk: "x".repeat(9_000) } as never });
    await waitFor("presence stripped", () => Object.keys(bob.getOthers()[0]!.presence).length === 0);
    assert.equal(bob.getOthers()[0]!.id, "alice"); // identity is still there

    // A normal update afterwards works again.
    alice.updatePresence({ cursor: { x: 0.5, y: 0.5 } });
    await waitFor("presence recovers", () => bob.getOthers()[0]?.presence.cursor?.x === 0.5);
  });

  it("drops awareness updates that target another user's client id", async () => {
    const alice = join("alice", "demo-hijack");
    const bob = join("bob", "demo-hijack");
    const carol = join("carol", "demo-hijack");
    await Promise.all([synced(alice), synced(bob), synced(carol)]);
    await waitFor("everyone sees everyone", () =>
      [alice, bob, carol].every((r) => r.getOthers().length === 2),
    );
    bob.updatePresence({ cursor: { x: 0.9, y: 0.9 } });
    await waitFor("carol sees bob's cursor", () =>
      carol.getOthers().some((o) => o.id === "bob" && o.presence.cursor?.x === 0.9),
    );

    // Alice forges a presence update *for bob's client id*, with a newer clock.
    const bobClientId = alice.getOthers().find((o) => o.id === "bob")!.connectionId;
    const a = alice.provider.awareness!;
    a.states.set(bobClientId, {
      user: { id: "bob", name: "Bob", color: "#3e63dd", canWrite: true },
      presence: { cursor: { x: -1, y: -1 } },
    });
    a.meta.set(bobClientId, { clock: (a.meta.get(bobClientId)?.clock ?? 0) + 5, lastUpdated: Date.now() });
    a.emit("update", [{ added: [], updated: [bobClientId], removed: [] }, "local"]);

    // Messages are processed in order: once the marker arrives, the forgery was handled.
    alice.updatePresence({ cursor: { x: 0.333, y: 0.333 } });
    await waitFor("marker arrives", () =>
      carol.getOthers().some((o) => o.id === "alice" && o.presence.cursor?.x === 0.333),
    );
    const bobAsSeenByCarol = carol.getOthers().find((o) => o.id === "bob")!;
    assert.deepEqual(bobAsSeenByCarol.presence.cursor, { x: 0.9, y: 0.9 });
  });
});

describe("storage", () => {
  it("syncs edits both ways between clients", async () => {
    const alice = join("alice", "demo-storage");
    const bob = join("bob", "demo-storage");
    await Promise.all([synced(alice), synced(bob)]);

    const id = addTodo(alice, "buy milk");
    await waitFor("bob gets the todo", () => todosOf(bob).length === 1);
    assert.deepEqual(todosOf(bob), [{ id, text: "buy milk", done: false, status: "draft" }]);

    bob.mutate(({ getArray }) => {
      (getArray<Y.Map<unknown>>("todos").get(0) as Y.Map<unknown>).set("done", true);
    });
    await waitFor("alice sees it done", () => todosOf(alice)[0]?.done === true);
  });

  it("keeps rooms isolated from each other", async () => {
    const a = join("alice", "demo-iso-a");
    const b = join("alice", "demo-iso-b");
    await Promise.all([synced(a), synced(b)]);

    addTodo(a, "only in A");
    await waitFor("A has it", () => todosOf(a).length === 1);
    await sleep(150);
    assert.equal(todosOf(b).length, 0);
  });

  it("persists to SQLite: a room is still there after everyone left", async () => {
    const first = join("alice", "demo-persist");
    await synced(first);
    const id = addTodo(first, "survives restart of the room");
    // Make sure the server has the edit before leaving.
    const watcher = join("bob", "demo-persist");
    await synced(watcher);
    await waitFor("server has the edit", () => todosOf(watcher).length === 1);

    first.destroy();
    watcher.destroy();
    await waitFor("server unloads the room", () => server.hocuspocus.getDocumentsCount() === 0);

    const returning = join("bob", "demo-persist");
    await synced(returning);
    assert.deepEqual(todosOf(returning).map((t) => t.id), [id]);
  });

  it("refuses writes from viewers (SDK guard and server enforcement)", async () => {
    const alice = join("alice", "demo-readonly");
    const carol = join("carol", "demo-readonly");
    await Promise.all([synced(alice), synced(carol)]);
    assert.equal(carol.canWrite, false);
    assert.equal(alice.canWrite, true);

    // 1. The SDK refuses up front.
    assert.throws(() => addTodo(carol, "nope"), ReadOnlyError);

    // 2. Bypass the SDK and write straight into the Yjs doc: the server must ignore it.
    const forged = new Y.Map<unknown>();
    forged.set("id", "forged");
    forged.set("text", "written by a viewer");
    forged.set("done", false);
    carol.doc.getArray("todos").push([forged]);

    const legit = addTodo(alice, "written by alice");
    await waitFor("alice's own edit is visible", () => todosOf(alice).some((t) => t.id === legit));
    await sleep(200);
    assert.deepEqual(
      todosOf(alice).map((t) => t.id),
      [legit],
      "the viewer's forged edit must not reach the room",
    );
  });
});

describe("broadcast events", () => {
  const collect = (room: TestRoom) => {
    const got: RoomEvent<Events>[] = [];
    room.subscribeEvents((e) => got.push(e));
    return got;
  };

  it("delivers to others (not the sender) with a server-verified sender", async () => {
    const alice = join("alice", "demo-events");
    const bob = join("bob", "demo-events");
    await Promise.all([synced(alice), synced(bob)]);
    const atAlice = collect(alice);
    const atBob = collect(bob);

    alice.broadcastEvent({ type: "reaction", emoji: "🎉" });
    await waitFor("bob receives", () => atBob.length === 1);
    assert.deepEqual(atBob[0]!.event, { type: "reaction", emoji: "🎉" });
    assert.equal(atBob[0]!.user.id, "alice");
    assert.equal(atBob[0]!.user.name, "Alice");

    await sleep(150);
    assert.equal(atAlice.length, 0, "sender must not receive its own event");
  });

  it("ignores a spoofed `from` field", async () => {
    const alice = join("alice", "demo-events-spoof");
    const bob = join("bob", "demo-events-spoof");
    await Promise.all([synced(alice), synced(bob)]);
    const atBob = collect(bob);

    alice.provider.sendStateless(
      JSON.stringify({ t: "event", from: { id: "bob", name: "Bob" }, event: { type: "reaction", emoji: "👍" } }),
    );
    await waitFor("bob receives", () => atBob.length === 1);
    assert.equal(atBob[0]!.user.id, "alice");
  });

  it("lets viewers send events, and drops oversized ones", async () => {
    const carol = join("carol", "demo-events-viewer");
    const bob = join("bob", "demo-events-viewer");
    await Promise.all([synced(carol), synced(bob)]);
    const atBob = collect(bob);

    carol.broadcastEvent({ type: "blob", data: "x".repeat(20_000) }); // > 16 KiB
    carol.broadcastEvent({ type: "reaction", emoji: "❤️" });
    await waitFor("small event arrives", () => atBob.length >= 1);
    await sleep(150);
    assert.equal(atBob.length, 1);
    assert.equal(atBob[0]!.user.id, "carol");
    assert.deepEqual(atBob[0]!.event, { type: "reaction", emoji: "❤️" });
  });
});

// ---------------------------------------------------------------------------
// Server-side rules (server/src/rules): guard on direct writes + server commands
// ---------------------------------------------------------------------------

/** A Y.Map built from plain fields, written straight into the doc (bypassing the SDK). */
const rawMap = (fields: Record<string, unknown>) => {
  const m = new Y.Map<unknown>();
  for (const [k, v] of Object.entries(fields)) m.set(k, v);
  return m;
};
const rawTodos = (r: TestRoom) => r.doc.getArray<Y.Map<unknown>>("todos");
const todo = (r: TestRoom, id: string) => todosOf(r).find((t) => t.id === id);

/** Collect the reasons the server gives when it rejects this client's updates. */
const rejectionsOf = (r: TestRoom) => {
  const reasons: string[] = [];
  r.subscribeRejections((e) => reasons.push(e.reason));
  return reasons;
};

/** After a rejection the room swaps in a fresh doc and resyncs. */
const recovered = (r: TestRoom, generationBefore: number) =>
  waitFor(
    "room to reset and resync",
    () => r.getGeneration() > generationBefore && r.getStatus() === "synced" && r.isStorageReady(),
  );

describe("server-side rules: approval workflow (commands)", () => {
  it("moves an item draft -> pending -> approved, with the approver stamped by the server", async () => {
    const alice = join("alice", "demo-wf"); // has the "approver" role
    const bob = join("bob", "demo-wf");
    const carol = join("carol", "demo-wf"); // viewer
    await Promise.all([synced(alice), synced(bob), synced(carol)]);
    assert.deepEqual(alice.getSelf()?.roles, ["approver"]);

    const id = addTodo(bob, "ship it");
    await waitFor("everyone sees the draft", () => [alice, carol].every((r) => todo(r, id)?.status === "draft"));

    await bob.runCommand("submit", { id });
    await waitFor("pending everywhere", () => [alice, bob, carol].every((r) => todo(r, id)?.status === "pending"));

    // Extra args are ignored: the approver is whoever the verified token says it is.
    await alice.runCommand("approve", { id, approvedBy: "mallory", by: "mallory", status: "draft" });
    await waitFor("approved everywhere", () => [alice, bob, carol].every((r) => todo(r, id)?.status === "approved"));
    const approved = todo(carol, id)!;
    assert.equal(approved.approvedBy, "alice");
    assert.equal(typeof approved.approvedAt, "number");

    await alice.runCommand("reopen", { id });
    await waitFor("reopened", () => todo(bob, id)?.status === "draft");
    assert.equal(todo(bob, id)!.approvedBy, undefined);
    assert.equal(todo(bob, id)!.approvedAt, undefined);
  });

  it("refuses commands from the wrong role, wrong state, wrong user type, or unknown names", async () => {
    const alice = join("alice", "demo-wf-deny");
    const bob = join("bob", "demo-wf-deny");
    const carol = join("carol", "demo-wf-deny");
    await Promise.all([synced(alice), synced(bob), synced(carol)]);

    const id = addTodo(bob, "needs review");
    await waitFor("alice sees it", () => todo(alice, id)?.status === "draft");

    await assert.rejects(bob.runCommand("submit", { id: "nope" }), /not found/i);
    await assert.rejects(alice.runCommand("approve", { id }), /Not possible while the item is draft/);
    await assert.rejects(carol.runCommand("submit", { id }), /Read-only/);
    await assert.rejects(bob.runCommand("explode", { id }), /Unknown command/);

    await bob.runCommand("submit", { id });
    await waitFor("pending", () => todo(alice, id)?.status === "pending");
    await assert.rejects(bob.runCommand("approve", { id }), /"approver" role/);
    assert.equal(todo(alice, id)?.status, "pending", "a refused command changes nothing");
  });
});

describe("server-side rules: guard on direct document writes", () => {
  it("rejects a forged status change, never shows it to others, and heals the offender", async () => {
    const alice = join("alice", "demo-guard");
    const bob = join("bob", "demo-guard");
    await Promise.all([synced(alice), synced(bob)]);

    const id = addTodo(bob, "legit item");
    await waitFor("alice sees it", () => todo(alice, id)?.status === "draft");

    const seenByAlice: string[] = [];
    const aliceStore = alice.getArrayStore<Todo>("todos");
    aliceStore.subscribe(() => seenByAlice.push(JSON.stringify(aliceStore.getSnapshot())));
    const rejected = rejectionsOf(bob);
    const docBefore = bob.doc;
    const generationBefore = bob.getGeneration();

    // Bob skips the SDK and the UI and approves his own item by editing the document.
    const forged = rawTodos(bob).get(0)!;
    forged.set("status", "approved");
    forged.set("approvedBy", "alice");

    await waitFor("server rejects", () => rejected.length === 1);
    assert.match(rejected[0]!, /controlled by the server/);
    await recovered(bob, generationBefore);

    // Nobody ever saw the forged state; the offender is back on the server's truth.
    assert.equal(seenByAlice.some((s) => s.includes("approved") || s.includes("approvedBy")), false);
    assert.equal(todo(alice, id)?.status, "draft");
    assert.equal(todo(bob, id)?.status, "draft");
    assert.equal(todo(bob, id)?.approvedBy, undefined);
    assert.notEqual(bob.doc, docBefore, "a fresh document replaces the one holding the rejected change");

    // No reconnect loop: it stays healthy, and keeps working.
    await sleep(500);
    assert.equal(rejected.length, 1);
    assert.equal(bob.getStatus(), "synced");
    const next = addTodo(bob, "after the reset");
    await waitFor("alice sees post-reset edit", () => todo(alice, next)?.text === "after the reset");
  });

  it("keeps presence and identity across a reset", async () => {
    const alice = join("alice", "demo-guard-presence");
    const bob = join("bob", "demo-guard-presence");
    await Promise.all([synced(alice), synced(bob)]);
    bob.updatePresence({ cursor: { x: 0.42, y: 0.42 } });
    await waitFor("alice sees bob's cursor", () => alice.getOthers()[0]?.presence.cursor?.x === 0.42);

    const generationBefore = bob.getGeneration();
    rawTodos(bob).push([rawMap({ id: "x", text: "forged", done: false, status: "approved" })]);
    await recovered(bob, generationBefore);

    await waitFor("alice sees bob again, same cursor", () => {
      const other = alice.getOthers().find((o) => o.id === "bob");
      return other?.presence.cursor?.x === 0.42;
    });
    assert.equal(bob.getSelf()?.id, "bob");
    assert.equal(alice.getOthers().filter((o) => o.id === "bob").length, 1, "no ghost of the old connection");
  });

  it("locks pending and approved items: edits and deletes by non-approvers are rejected", async () => {
    const alice = join("alice", "demo-lock");
    const bob = join("bob", "demo-lock");
    await Promise.all([synced(alice), synced(bob)]);

    const id = addTodo(bob, "under review");
    await bob.runCommand("submit", { id });
    await waitFor("pending on both", () => [alice, bob].every((r) => todo(r, id)?.status === "pending"));

    // 1. Editing a pending item
    let rejected = rejectionsOf(bob);
    let gen = bob.getGeneration();
    rawTodos(bob).get(0)!.set("text", "sneaky rewrite");
    await waitFor("edit rejected", () => rejected.length === 1);
    assert.match(rejected[0]!, /pending items are locked/);
    await recovered(bob, gen);
    assert.equal(todo(bob, id)?.text, "under review");

    // 2. Deleting a pending item
    rejected = rejectionsOf(bob);
    gen = bob.getGeneration();
    rawTodos(bob).delete(0, 1);
    await waitFor("delete rejected", () => rejected.length === 1);
    assert.match(rejected[0]!, /only approvers can delete pending/);
    await recovered(bob, gen);
    assert.equal(todo(bob, id)?.status, "pending");

    // 3. A stale client edits an item that was approved in the meantime
    await alice.runCommand("approve", { id });
    await waitFor("approved on bob", () => todo(bob, id)?.status === "approved");
    rejected = rejectionsOf(bob);
    gen = bob.getGeneration();
    rawTodos(bob).get(0)!.set("done", true);
    await waitFor("toggle rejected", () => rejected.length === 1);
    assert.match(rejected[0]!, /approved items are locked/);
    await recovered(bob, gen);
    assert.equal(todo(bob, id)?.done, false);

    // 4. An approver may delete reviewed work directly.
    alice.mutate(({ getArray }) => getArray("todos").delete(0, 1));
    await waitFor("deleted for everyone", () => todosOf(bob).length === 0 && todosOf(alice).length === 0);
  });

  const invalidItems: Array<[string, Record<string, unknown>, RegExp]> = [
    ["a new item that claims to be approved", { id: "a", text: "t", done: false, status: "approved" }, /start as drafts/],
    ["a new item with a forged approver", { id: "b", text: "t", done: false, status: "draft", approvedBy: "alice" }, /start as drafts/],
    ["text longer than 200 characters", { id: "c", text: "x".repeat(201), done: false, status: "draft" }, /text must be 1-200/],
    ["empty text", { id: "d", text: "   ", done: false, status: "draft" }, /text must be 1-200/],
    ["an unknown field", { id: "e", text: "t", done: false, status: "draft", isAdmin: true }, /unknown field "isAdmin"/],
    ["a non-boolean done", { id: "f", text: "t", done: "yes", status: "draft" }, /done must be/],
  ];
  for (const [name, fields, expected] of invalidItems) {
    it(`rejects ${name}`, async () => {
      const bob = join("bob", `demo-schema-${fields.id}`);
      await synced(bob);
      const rejected = rejectionsOf(bob);
      const gen = bob.getGeneration();
      rawTodos(bob).push([rawMap(fields)]);
      await waitFor("rejected", () => rejected.length === 1);
      assert.match(rejected[0]!, expected);
      await recovered(bob, gen);
      assert.equal(todosOf(bob).length, 0);
    });
  }

  it("rejects a whole update when only part of it is invalid", async () => {
    const alice = join("alice", "demo-atomic");
    const bob = join("bob", "demo-atomic");
    await Promise.all([synced(alice), synced(bob)]);
    const existing = addTodo(bob, "existing");
    await waitFor("alice sees it", () => todo(alice, existing) !== undefined);

    const rejected = rejectionsOf(bob);
    const gen = bob.getGeneration();
    bob.doc.transact(() => {
      rawTodos(bob).push([rawMap({ id: "good", text: "perfectly fine", done: false, status: "draft" })]);
      rawTodos(bob).get(0)!.set("status", "pending"); // not allowed directly
    });
    await waitFor("rejected", () => rejected.length === 1);
    await recovered(bob, gen);
    await sleep(100);
    assert.deepEqual(todosOf(alice).map((t) => t.id), [existing], "the valid part must not slip through either");
  });

  it("does not interfere with data it does not govern (e.g. the editor document)", async () => {
    const alice = join("alice", "demo-ungoverned");
    const bob = join("bob", "demo-ungoverned");
    await Promise.all([synced(alice), synced(bob)]);
    const rejected = rejectionsOf(bob);

    bob.doc.getXmlFragment("notes").insert(0, [new Y.XmlElement("paragraph")]);
    await waitFor("alice gets it", () => alice.doc.getXmlFragment("notes").length === 1);
    assert.equal(rejected.length, 0);
    assert.equal(bob.getGeneration(), 0);
  });

  it("applies the rules to a client that reconnects with edits made while offline", async () => {
    const alice = join("alice", "demo-offline");
    const bob = join("bob", "demo-offline");
    await Promise.all([synced(alice), synced(bob)]);
    const rejected = rejectionsOf(bob);
    const gen = bob.getGeneration();

    // Cut bob's socket, make an illegal edit offline, then let him reconnect.
    bob.provider.configuration.websocketProvider.disconnect();
    await waitFor("bob offline", () => bob.getStatus() === "reconnecting");
    rawTodos(bob).push([rawMap({ id: "offline", text: "smuggled", done: false, status: "approved" })]);
    await bob.provider.configuration.websocketProvider.connect();

    await waitFor("rejected on resync", () => rejected.length === 1);
    await recovered(bob, gen);
    assert.equal(todosOf(alice).length, 0);
    assert.equal(todosOf(bob).length, 0);
  });
});

// ---------------------------------------------------------------------------
// Liveblocks-style storage: LiveObject / LiveList / LiveMap (sdk/src/live.ts)
// ---------------------------------------------------------------------------

const initial = (): Storage => ({
  settings: new LiveObject({
    title: "Plan",
    theme: "light",
    tags: new LiveList(["a"]),
    meta: new LiveObject({ owner: "alice" }),
  }),
  cards: new LiveList<Card>([]),
  scores: new LiveMap<string, number>(),
});
const snap = (r: TestRoom) => r.getStorageSnapshot();
const card = (id: string, label: string) => new LiveObject({ id, label, checks: new LiveList<string>([]) });

describe("live storage (LiveObject / LiveList / LiveMap)", () => {
  it("syncs a nested tree, and unchanged parts keep their identity in snapshots", async () => {
    const alice = join("alice", "demo-live-tree", undefined, initial);
    const bob = join("bob", "demo-live-tree");
    await Promise.all([synced(alice), synced(bob)]);
    await waitFor("bob sees the initial tree", () => snap(bob)?.settings?.title === "Plan");
    assert.deepEqual(snap(bob)!.settings!.tags, ["a"]);
    assert.equal(snap(bob)!.settings!.meta.owner, "alice");

    const before = snap(alice)!;
    assert.equal(snap(alice), before, "same snapshot object while nothing changes");
    assert.ok(Object.isFrozen(before.settings), "snapshots are read-only");

    bob.mutate(({ storage }) => storage.get("settings")!.get("tags").push("b"));
    await waitFor("alice sees the push", () => snap(alice)!.settings!.tags.length === 2);

    const after = snap(alice)!;
    assert.deepEqual(after.settings!.tags, ["a", "b"]);
    assert.notEqual(after.settings, before.settings, "changed branch is a new object");
    assert.equal(after.settings!.meta, before.settings!.meta, "untouched sibling is reused");
    assert.equal(after.cards, before.cards, "untouched top-level key is reused");
  });

  it("merges concurrent edits: different keys of one LiveObject, and pushes to one LiveList", async () => {
    const alice = join("alice", "demo-live-merge", undefined, initial);
    const bob = join("bob", "demo-live-merge");
    await Promise.all([synced(alice), synced(bob)]);
    await waitFor("bob has storage", () => snap(bob)?.settings !== undefined);

    // Both write in the same tick, before either sees the other's change.
    alice.mutate(({ storage }) => {
      storage.get("settings")!.set("title", "Alice's title");
      storage.get("cards")!.push(card("a1", "from alice"));
    });
    bob.mutate(({ storage }) => {
      storage.get("settings")!.set("theme", "dark");
      storage.get("cards")!.push(card("b1", "from bob"));
    });

    const converged = (r: TestRoom) =>
      snap(r)!.settings!.title === "Alice's title" &&
      snap(r)!.settings!.theme === "dark" &&
      snap(r)!.cards!.length === 2;
    await waitFor("both converge with both edits", () => converged(alice) && converged(bob));
    assert.deepEqual(
      snap(alice)!.cards!.map((c) => c.id),
      snap(bob)!.cards!.map((c) => c.id),
      "same order everywhere",
    );
  });

  it("initialStorage only fills missing keys and never overwrites existing data", async () => {
    const alice = join("alice", "demo-live-init", undefined, () => ({
      settings: new LiveObject({
        title: "First",
        theme: "light",
        tags: new LiveList<string>([]),
        meta: new LiveObject({ owner: "alice" }),
      }),
    }));
    await synced(alice);
    await waitFor("alice initialised", () => snap(alice)?.settings?.title === "First");

    const bob = join("bob", "demo-live-init", undefined, () => ({
      settings: new LiveObject({
        title: "Second",
        theme: "dark",
        tags: new LiveList<string>([]),
        meta: new LiveObject({ owner: "bob" }),
      }),
      scores: new LiveMap([["bob", 1]]),
    }));
    await synced(bob);
    await waitFor("alice sees bob's extra key", () => snap(alice)?.scores?.get("bob") === 1);
    assert.equal(snap(bob)!.settings!.title, "First");
    assert.equal(snap(bob)!.settings!.meta.owner, "alice");
  });

  it("keeps a LiveMap a LiveMap across clients, with Map snapshots", async () => {
    const alice = join("alice", "demo-live-map", undefined, initial);
    const bob = join("bob", "demo-live-map");
    await Promise.all([synced(alice), synced(bob)]);
    alice.mutate(({ storage }) => {
      const scores = storage.get("scores")!;
      scores.set("alice", 3);
      scores.set("bob", 5);
    });
    await waitFor("bob sees scores", () => snap(bob)?.scores?.size === 2);

    const { root } = await bob.getStorage();
    const scores = root.get("scores")!;
    assert.ok(scores instanceof LiveMap);
    assert.deepEqual(scores.keys().sort(), ["alice", "bob"], "the internal marker never shows");
    assert.ok(snap(bob)!.scores instanceof Map);

    bob.mutate(() => scores.delete("alice"));
    await waitFor("alice sees the delete", () => snap(alice)!.scores!.size === 1);
    assert.equal(snap(alice)!.scores!.get("bob"), 5);
  });

  it("moves list items with their nested contents", async () => {
    const alice = join("alice", "demo-live-move", undefined, initial);
    const bob = join("bob", "demo-live-move");
    await Promise.all([synced(alice), synced(bob)]);
    alice.mutate(({ storage }) => {
      const cards = storage.get("cards")!;
      cards.push(card("1", "one"));
      cards.push(card("2", "two"));
      cards.push(card("3", "three"));
      cards.get(0)!.get("checks").push("nested ok");
    });
    await waitFor("bob has 3 cards", () => snap(bob)?.cards?.length === 3);

    bob.mutate(({ storage }) => storage.get("cards")!.move(0, 2));
    await waitFor("alice sees the move", () => snap(alice)!.cards!.map((c) => c.id).join() === "2,3,1");
    assert.deepEqual(snap(alice)!.cards![2]!.checks, ["nested ok"]);
    assert.equal(snap(alice)!.cards![2]!.label, "one");

    // The moved item is still a live, editable structure, not a frozen copy.
    const { root } = await alice.getStorage();
    const moved = root.get("cards")!.get(2)!;
    assert.ok(moved instanceof LiveObject);
    alice.mutate(() => moved.get("checks").push("still live"));
    await waitFor("bob sees edit to moved item", () => snap(bob)!.cards![2]!.checks.length === 2);
  });

  it("refuses writes from viewers, even outside mutate()", async () => {
    const alice = join("alice", "demo-live-viewer", undefined, initial);
    const carol = join("carol", "demo-live-viewer", undefined, initial);
    await Promise.all([synced(alice), synced(carol)]);
    await waitFor("carol has storage", () => snap(carol)?.settings?.title === "Plan");

    const { root } = await carol.getStorage();
    assert.throws(() => root.get("settings")!.set("title", "hacked"), ReadOnlyError);
    assert.throws(() => root.get("cards")!.push(card("x", "x")), ReadOnlyError);
    assert.throws(() => carol.mutate(({ storage }) => storage.get("settings")!.set("title", "hacked")), ReadOnlyError);
    assert.equal(snap(carol)!.settings!.title, "Plan");
    assert.equal(snap(carol)!.cards!.length, 0);
  });

  it("rejects invalid values before changing anything", async () => {
    const alice = join("alice", "demo-live-invalid", undefined, initial);
    await synced(alice);
    await waitFor("storage", () => snap(alice)?.cards !== undefined);
    const { root } = await alice.getStorage();
    const cards = root.get("cards")!;
    const settings = root.get("settings")!;

    // The same Live structure can't be inserted twice (Yjs can't move a type).
    assert.throws(() => cards.push(settings as unknown as Card), /already in storage.*clone/);
    // undefined, NaN, Live-inside-JSON and class instances are refused.
    assert.throws(() => settings.set("title", NaN as unknown as string), /not valid JSON/);
    assert.throws(
      () => cards.push(new LiveObject({ id: "x", label: { bad: new LiveList([]) } as any, checks: new LiveList<string>([]) })),
      /can't sit inside a plain JSON value/,
    );
    assert.throws(() => settings.set("title", new Date() as unknown as string), /can't be stored/);
    // A bad value deep inside a new tree: nothing from that tree is written.
    const bad = new LiveObject({ id: "y", label: "ok", checks: new LiveList<string>(["fine", undefined as unknown as string]) });
    assert.throws(() => cards.push(bad), /undefined can't be stored/);
    assert.equal(cards.length, 0);
    assert.equal(bad.get("label"), "ok", "the rejected tree is still usable (detached)");

    // clone() is the way to copy.
    cards.push(card("c", "copy me"));
    cards.push(cards.get(0)!.clone());
    await waitFor("two cards", () => snap(alice)!.cards!.length === 2);
    assert.deepEqual(snap(alice)!.cards![1], snap(alice)!.cards![0]);
  });

  it("detached structures are readable and clones are independent", () => {
    const original = new LiveObject({ n: 1, list: new LiveList([new LiveObject({ x: 1 })]) });
    const copy = original.clone();
    copy.get("list").get(0)!.set("x", 2);
    copy.set("n", 5);
    assert.deepEqual(original.toImmutable(), { n: 1, list: [{ x: 1 }] });
    assert.deepEqual(copy.toImmutable(), { n: 5, list: [{ x: 2 }] });
  });

  it("storage keeps working after a rule-violation reset", async () => {
    const alice = join("alice", "demo-live-reset", undefined, initial);
    const bob = join("bob", "demo-live-reset", undefined, initial);
    await Promise.all([synced(alice), synced(bob)]);
    await waitFor("bob has storage", () => snap(bob)?.settings?.title === "Plan");

    let notified = 0;
    bob.subscribeStorage(() => notified++);
    const gen = bob.getGeneration();
    rawTodos(bob).push([rawMap({ id: "x", text: "forged", done: false, status: "approved" })]);
    await recovered(bob, gen);
    assert.ok(notified > 0, "storage subscribers hear about the reset");
    assert.equal(snap(bob)!.settings!.title, "Plan", "the new document has the server's storage");

    bob.mutate(({ storage }) => storage.get("settings")!.set("title", "After reset"));
    await waitFor("alice sees post-reset storage edit", () => snap(alice)!.settings!.title === "After reset");
  });
});

// ---------------------------------------------------------------------------
// Liveblocks typed JSON: toPlainLson / fromPlainLson and /api/rooms/:room/storage
// ---------------------------------------------------------------------------

/** The format the whiteboard stores (the sample this feature was built from). */
const SAMPLE = {
  liveblocksType: "LiveObject",
  data: {
    meshList: {
      liveblocksType: "LiveMap",
      data: {
        "8cb73256-8444-4a6d-88a3-2d38b0422e26": {
          liveblocksType: "LiveObject",
          data: {
            entityType: "PostIt",
            color: "#88CEF7",
            content: "",
            scale: 1,
            position: [76.00000000000001, 77],
            id: "8cb73256-8444-4a6d-88a3-2d38b0422e26",
            order: 1,
            created: { userId: "JDtW40", date: "2026-12-18T06:52:33.904Z" },
          },
        },
      },
    },
  },
};

const storageUrl = (room: string) => `${httpUrl}/api/rooms/${encodeURIComponent(room)}/storage`;

async function storageRequest(room: string, token: string | null, body?: unknown) {
  const res = await fetch(storageUrl(room), {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

describe("typed JSON (Liveblocks format)", () => {
  it("exports every Live type with its liveblocksType, and round-trips", () => {
    const tree = new LiveObject({
      title: "Plan",
      tags: new LiveList(["a", "b"]),
      scores: new LiveMap<string, number>([["alice", 3]]),
      meta: { nested: [1, { deep: true }] },
    });
    const expected = {
      liveblocksType: "LiveObject",
      data: {
        title: "Plan",
        tags: { liveblocksType: "LiveList", data: ["a", "b"] },
        scores: { liveblocksType: "LiveMap", data: { alice: 3 } },
        meta: { nested: [1, { deep: true }] },
      },
    };
    assert.deepEqual(toPlainLson(tree), expected);
    assert.deepEqual(JSON.parse(JSON.stringify(tree)), expected, "JSON.stringify uses the same format");
    assert.deepEqual(toPlainLson(fromPlainLson(expected)), expected);
    assert.deepEqual(toPlainLson(fromPlainLson(SAMPLE)), SAMPLE);
  });

  it("exports attached storage without the internal LiveMap marker", async () => {
    const alice = join("alice", "demo-json-attached", undefined, initial);
    await synced(alice);
    await waitFor("storage initialised", () => snap(alice)?.scores !== undefined);
    alice.mutate(({ storage }) => storage.get("scores")!.set("bob", 7));
    const { root } = await alice.getStorage();
    const json = JSON.stringify(root);
    assert.ok(!json.includes("\\u0000"), "no marker key");
    assert.deepEqual((toPlainLson(root) as any).data.scores, { liveblocksType: "LiveMap", data: { bob: 7 } });
  });

  it("rejects malformed input with the path of the bad node", () => {
    assert.throws(() => fromPlainLson({ liveblocksType: "LiveSet", data: [] }), /root: unknown liveblocksType/);
    assert.throws(
      () => fromPlainLson({ liveblocksType: "LiveObject", data: { l: { liveblocksType: "LiveList", data: {} } } }),
      /root\.l: LiveList data must be an array/,
    );
    assert.throws(() => parseStorage({ liveblocksType: "LiveMap", data: {} }), /must be a LiveObject/);
    assert.throws(
      () => parseStorage({ liveblocksType: "LiveObject", data: { plain: { inner: { liveblocksType: "LiveList", data: [] } } } }),
      /Live structure can't sit inside a plain JSON value/,
    );
    const evil = JSON.parse('{"liveblocksType":"LiveObject","data":{"o":{"__proto__":{"x":1}}}}');
    const o = (fromPlainLson(evil) as LiveObject).get("o") as Record<string, unknown>;
    assert.ok(Object.hasOwn(o, "__proto__"), "__proto__ stays an ordinary key");
    assert.equal(Object.getPrototypeOf(o), Object.prototype);
  });
});

describe("storage HTTP API", () => {
  it("needs a token for that room: read to export, write to import", async () => {
    const room = "demo-http-auth";
    assert.equal((await storageRequest(room, null)).status, 401);
    assert.equal((await storageRequest(room, "not-a-jwt")).status, 401);

    const otherRoom = (await fetchToken("demo-http-other", "alice")).token;
    assert.equal((await storageRequest(room, otherRoom)).status, 403, "tokens are scoped to one room");

    const carol = (await fetchToken(room, "carol")).token;
    assert.equal((await storageRequest(room, carol)).status, 200, "a viewer can export");
    assert.equal((await storageRequest(room, carol, SAMPLE)).status, 403, "a viewer can't import");
  });

  it("imports the sample, connected clients see it, and export returns it", async () => {
    const room = "demo-http-import";
    const bob = join("bob", room, undefined, initial);
    await synced(bob);
    await waitFor("bob initialised", () => snap(bob)?.settings !== undefined);

    const { token } = await fetchToken(room, "alice");
    const posted = await storageRequest(room, token, SAMPLE);
    assert.equal(posted.status, 200);
    assert.deepEqual(posted.json, SAMPLE, "keys missing from the import are removed");

    const live = () => snap(bob) as any;
    await waitFor("bob sees the import", () => live()?.meshList?.size === 1);
    assert.equal(live().settings, undefined);
    assert.deepEqual(
      live().meshList.get("8cb73256-8444-4a6d-88a3-2d38b0422e26").position,
      [76.00000000000001, 77],
    );
    const { root } = await bob.getStorage();
    assert.deepEqual(toPlainLson(root), SAMPLE, "the client exports the same JSON");

    assert.deepEqual((await storageRequest(room, token)).json, SAMPLE);
  });

  it("a malformed import is a 400 and changes nothing", async () => {
    const room = "demo-http-bad";
    const { token } = await fetchToken(room, "alice");
    assert.equal((await storageRequest(room, token, SAMPLE)).status, 200);

    const bad = structuredClone(SAMPLE) as any;
    bad.data.extra = { liveblocksType: "LiveList", data: "nope" };
    const res = await storageRequest(room, token, bad);
    assert.equal(res.status, 400);
    assert.match(res.json.error, /root\.extra: LiveList data must be an array/);
    assert.deepEqual((await storageRequest(room, token)).json, SAMPLE);
  });
});
