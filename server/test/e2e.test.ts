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
  ReadOnlyError,
  type Room,
  type RoomEvent,
  createClient,
} from "../../sdk/src/index.ts";
import { createCollabServer } from "../src/server.ts";

type Presence = { cursor: { x: number; y: number } | null };
type Events = { type: "reaction"; emoji: string } | { type: "blob"; data: string };
type TestRoom = Room<Presence, Events>;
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
): TestRoom {
  const client = createClient({
    url: wsUrl,
    authEndpoint: authEndpoint ?? ((room) => fetchToken(room, user)),
  });
  const { room, leave } = client.enterRoom<Presence, Events>(roomId, {
    initialPresence: { cursor: null },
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
    await waitFor("bob offline", () => bob.getStatus() === "disconnected");
    rawTodos(bob).push([rawMap({ id: "offline", text: "smuggled", done: false, status: "approved" })]);
    await bob.provider.configuration.websocketProvider.connect();

    await waitFor("rejected on resync", () => rejected.length === 1);
    await recovered(bob, gen);
    assert.equal(todosOf(alice).length, 0);
    assert.equal(todosOf(bob).length, 0);
  });
});
