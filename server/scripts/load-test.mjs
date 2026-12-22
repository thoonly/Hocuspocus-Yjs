// Concurrent-editing test: many headless clients edit one room at the same time.
//
//   node scripts/load-test.mjs [--clients 20] [--seconds 20] [--every 100] [--offline 3]
//                              [--url http://localhost:1234] [--user alice]
//
// --every    ms between edits of one client
// --offline  clients that drop for the middle third of the run, keep editing, then come back
//
// Each run uses a new demo-load-<time> room, which stays in the server's database.
// Exit code 0 = every check passed.
import { parseArgs } from "node:util";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import WebSocket from "ws";
import * as Y from "yjs";

const { values: args } = parseArgs({
  options: {
    clients: { type: "string", default: "20" },
    seconds: { type: "string", default: "20" },
    every: { type: "string", default: "100" },
    offline: { type: "string", default: "3" },
    url: { type: "string", default: "http://localhost:1234" },
    user: { type: "string", default: "alice" },
  },
});
const count = Number(args.clients);
const duration = Number(args.seconds) * 1000;
const every = Number(args.every);
const offline = Math.min(Number(args.offline), count - 1);
const room = `demo-load-${Date.now()}`;

async function fetchToken() {
  const res = await fetch(`${args.url}/api/auth`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ room, user: args.user }),
  });
  if (!res.ok) throw new Error(`/api/auth ${res.status}: ${await res.text()}`);
  return (await res.json()).token;
}

async function connect(label) {
  const token = await fetchToken();
  const doc = new Y.Doc();
  const socket = new HocuspocusProviderWebsocket({
    url: args.url.replace(/^http/, "ws"),
    WebSocketPolyfill: WebSocket,
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}: no sync in 10 s`)), 10_000);
    const provider = new HocuspocusProvider({
      websocketProvider: socket,
      name: room,
      document: doc,
      token,
      onSynced: () => {
        clearTimeout(timer);
        resolve({ label, doc, provider, socket });
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        reject(new Error(`${label}: refused (${reason})`));
      },
    });
    provider.attach();
  });
}

const close = ({ provider, socket }) => {
  provider.destroy();
  socket.destroy();
};

const snapshot = ({ doc }) => ({
  nodes: doc.getMap("nodes").toJSON(),
  writes: doc.getMap("writes").toJSON(),
});

console.log(`room ${room}: ${count} clients, ${args.seconds}s, one edit per ${every}ms each`);
const clients = [];
for (let i = 0; i < count; i++) clients.push(await connect(`client-${i}`));

// Delay from one client writing to another receiving. All clients share one clock.
const latencies = [];
const dropped = new Set(clients.slice(count - offline));
const steady = clients.filter((c) => !dropped.has(c));
for (const c of steady) {
  c.doc.getMap("writes").observe((event, tx) => {
    if (tx.local) return;
    for (const key of event.keysChanged) {
      // Edits made while offline arrive late by design; leave them out of the timing.
      if (!key.startsWith("offline:")) latencies.push(Date.now() - event.target.get(key));
    }
  });
}

const expected = new Set();
let isDown = false;
const timers = clients.map((c, i) => {
  let n = 0;
  return setInterval(() => {
    const key = `${isDown && dropped.has(c) ? "offline:" : ""}${c.label}:${n++}`;
    expected.add(key);
    c.doc.transact(() => {
      const nodes = c.doc.getMap("nodes");
      // Everyone drags the same node (conflict) and also their own.
      nodes.set("shared", { x: n, by: c.label });
      nodes.set(`own-${i}`, { x: n, by: c.label });
      c.doc.getMap("writes").set(key, Date.now());
    });
  }, every);
});

await sleep(duration / 3);
isDown = true;
for (const c of dropped) c.socket.disconnect();
if (offline) console.log(`${offline} clients offline, still editing`);
await sleep(duration / 3);
for (const c of dropped) await c.socket.connect();
isDown = false;
if (offline) console.log(`${offline} clients back`);
await sleep(duration / 3);
timers.forEach(clearInterval);
await sleep(5000); // let the last updates arrive

const failures = [];
const reference = snapshot(clients[0]);
const diverged = clients.filter((c) => !isDeepStrictEqual(snapshot(c), reference));
if (diverged.length) failures.push(`diverged from client-0: ${diverged.map((c) => c.label).join(", ")}`);
const lost = [...expected].filter((key) => !(key in reference.writes));
if (lost.length) failures.push(`${lost.length} edits missing, e.g. ${lost.slice(0, 3).join(", ")}`);

// Everyone leaves; a newcomer must still get the whole board from the server.
clients.forEach(close);
await sleep(2000);
const late = await connect("late-joiner");
if (!isDeepStrictEqual(snapshot(late), reference)) failures.push("late joiner got a different board");
close(late);

latencies.sort((a, b) => a - b);
const pct = (p) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))] ?? "-";
console.log(`edits: ${expected.size}, missing: ${lost.length}, diverged clients: ${diverged.length}`);
console.log(`delay ms: p50 ${pct(0.5)}, p95 ${pct(0.95)}, p99 ${pct(0.99)}, max ${latencies.at(-1) ?? "-"}`);
console.log(failures.length ? `FAIL\n- ${failures.join("\n- ")}` : "PASS");
process.exit(failures.length ? 1 : 0);
