/** GET /metrics: what is counted, and who may read it. */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import WebSocket from "ws";
import * as Y from "yjs";
import type { Metrics } from "../src/metrics.ts";
import { createCollabServer } from "../src/server.ts";

const adminSecret = "test-admin-secret-0123456789";
type Report = ReturnType<Metrics["report"]>;

async function start(secret: string | null) {
  const server = createCollabServer({
    port: 0,
    dbPath: ":memory:",
    quiet: true,
    stopOnSignals: false,
    seedDemoUsers: true,
    adminSecret: secret,
  });
  await server.listen();
  return { server, url: `http://127.0.0.1:${server.address.port}` };
}

async function inProduction(run: () => Promise<void>) {
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    await run();
  } finally {
    if (before === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = before;
  }
}

describe("metrics", () => {
  let server: ReturnType<typeof createCollabServer>;
  let url: string;
  const get = (query = "", secret = adminSecret) =>
    fetch(`${url}/metrics${query}`, { headers: { authorization: `Bearer ${secret}` } });
  const report = async (query = "") => (await (await get(query)).json()) as Report;

  before(async () => {
    ({ server, url } = await start(adminSecret));
  });
  after(async () => {
    await server.destroy();
  });

  it("is open in development and needs the admin secret in production", async () => {
    assert.equal((await fetch(`${url}/metrics`)).status, 200);
    await inProduction(async () => {
      assert.equal((await fetch(`${url}/metrics`)).status, 401);
      assert.equal((await get("", "wrong")).status, 401);
      assert.equal((await get()).status, 200);
    });
    // Only metrics are open.
    assert.equal((await fetch(`${url}/api/users`)).status, 401);
  });

  it("serves the dashboard and what it loads, without a secret", async () => {
    const res = await fetch(url);
    assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    const page = await res.text();
    const assets = [...page.matchAll(/(?:src|href)="(\/dashboard\/[^"]+)"/g)].map((m) => m[1]!);
    assert.equal(assets.length, 2);
    for (const asset of assets) assert.equal((await fetch(`${url}${asset}`)).status, 200, asset);
  });

  it("refuses a bad window", async () => {
    for (const seconds of ["0", "61", "1.5", "x"]) {
      assert.equal((await get(`?seconds=${seconds}`)).status, 400, seconds);
    }
  });

  it("counts updates, presence and saves per room", async () => {
    const room = "demo-metrics";
    const auth = await fetch(`${url}/api/auth`, {
      method: "POST",
      body: JSON.stringify({ room, user: "alice" }),
    });
    const { token } = (await auth.json()) as { token: string };
    const document = new Y.Doc();
    const websocketProvider = new HocuspocusProviderWebsocket({
      url: url.replace("http", "ws"),
      WebSocketPolyfill: WebSocket,
    });
    const provider = new HocuspocusProvider({ websocketProvider, name: room, document, token });
    const synced = new Promise<void>((resolve) => provider.on("synced", () => resolve()));
    provider.attach();
    await synced;

    const sent: number[] = [];
    document.on("update", (update: Uint8Array) => sent.push(update.byteLength));
    for (let i = 0; i < 5; i++) document.getMap("storage").set("text", "x".repeat(i * 10));
    provider.setAwarenessField("presence", { n: 1 });

    await sleep(2100); // past the second it happened in
    const open = (await report("?seconds=60")).rooms.find((r) => r.id === room)!;
    assert.equal(open.connections, 1);
    assert.equal(open.total.updates, 5);
    assert.equal(open.total.updateBytes, sent.reduce((a, b) => a + b, 0));
    assert.equal(open.storage.maxBytes, Math.max(...sent));
    assert.ok(open.storage.updatesPerSecond > 0);
    assert.ok(open.total.presenceMessages >= 1);

    // Leaving stores the room at once.
    provider.destroy();
    websocketProvider.destroy();
    await sleep(1500);
    const after = await report("?seconds=60");
    const left = after.rooms.find((r) => r.id === room)!;
    assert.equal(left.connections, 0);
    assert.ok(left.saves.count >= 1);
    assert.equal(left.saves.failed, 0);
    assert.ok(left.saves.averageMs > 0);
    assert.ok(left.saves.averageBytes > 0);

    assert.equal(after.server.openRooms, 0);
    assert.equal(after.server.total.updates, 5);
    assert.ok(after.server.memory.rssBytes > 0);
    assert.ok(after.server.cpuPercent >= 0);

    // A short window no longer reaches the edits, but the totals keep them.
    const recent = (await report("?seconds=1")).rooms.find((r) => r.id === room)!;
    assert.equal(recent.storage.updatesPerSecond, 0);
    assert.equal(recent.total.updates, 5);
  });

  it("without an admin secret set, is off in production only", async () => {
    const other = await start(null);
    try {
      assert.equal((await fetch(`${other.url}/metrics`)).status, 200);
      await inProduction(async () => {
        assert.equal((await fetch(`${other.url}/metrics`)).status, 503);
      });
    } finally {
      await other.server.destroy();
    }
  });
});
