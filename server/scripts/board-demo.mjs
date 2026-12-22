// Watch concurrent editing in a real browser. Every --step ms:
// - the first half of the test users paste a copy of their last sticky note and type their username in it
// - the rest start a new line in their one text box, which they fill with lorem ipsum
// Each goes from 1 to --objects notes or lines. Then everyone stays connected, with the full
// board, for --seconds more.
//
// With --spike it is a spike test instead: --base users work for 15 s, then all the others join at the
// same moment, work for --seconds (default 30) and leave at the same moment, and the first ones go on
// for another 15 s. Everyone works until the time is up, so --objects is not used.
//
// 1. Once: npm run test-users   (creates user-01 ... user-20)
// 2. Open the board in the browser that will watch (that creates its storage).
// 3. node scripts/board-demo.mjs [--room demo-1] [--clients 20] [--objects 100] [--step 1000]
//                                [--every 100] [--seconds 0] [--url http://localhost:1234] [--keep]
//    node scripts/board-demo.mjs --spike [--base 4] [--clients 20] [--seconds 30] [...]
//
// The delay it reports is from a key press until another user has it, flush delay included. All users
// run in this one process, so a busy script adds to it: that is what "script hold-up" shows.
//
// The watching browser counts towards MAX_CONNECTIONS_PER_ROOM: 20 users + 1 browser needs 21.
// Users refused because the room is full are reported, and the rest carry on.
// --every is the ms between key presses. Ctrl+C ends the run early, also while it holds.
// It only touches the objects it adds (ids "load-note-<user>-<n>" and "load-text-<user>"), and
// removes them at the end unless --keep.
// Exit code 0 = everyone got in, and all (after a spike: those still there) see each object with the text and position its user left.
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import WebSocket from "ws";
import * as Y from "yjs";

const { values: args } = parseArgs({
  options: {
    room: { type: "string", default: "demo-1" },
    clients: { type: "string", default: "20" },
    seconds: { type: "string" },
    every: { type: "string", default: "100" },
    objects: { type: "string", default: "100" },
    step: { type: "string", default: "1000" },
    url: { type: "string", default: "http://localhost:1234" },
    keep: { type: "boolean", default: false },
    spike: { type: "boolean", default: false },
    base: { type: "string", default: "4" },
  },
});
const wanted = Number(args.clients);
const seconds = Number(args.seconds ?? (args.spike ? 30 : 0));
const base = Number(args.base);
/** Before and after the spike. */
const CALM_SECONDS = 15;
const objects = args.spike
  ? Math.ceil(((2 * CALM_SECONDS + seconds) * 1000) / Number(args.step)) + 1
  : Number(args.objects);
const usage =
  (!(seconds >= 0) && "--seconds must be a number of at least 0") ||
  (args.spike && seconds < 5 && "--seconds must be at least 5 for a spike") ||
  (args.spike &&
    !(Number.isInteger(base) && base >= 2 && base < wanted) &&
    "--base must be a whole number from 2 to one less than --clients") ||
  ((!Number.isInteger(objects) || objects < 1) && "--objects must be a whole number of at least 1");
if (usage) {
  console.error(usage);
  process.exit(1);
}
const userId = (i) => `user-${String(i + 1).padStart(2, "0")}`;
const COLORS = ["#fde68a", "#bfdbfe", "#bbf7d0", "#fbcfe8", "#ddd6fe"];

async function connect(user) {
  const res = await fetch(`${args.url}/api/auth`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ room: args.room, user }),
  });
  if (res.status === 401) throw new Error(`no user ${user}: run "npm run test-users" first`);
  if (!res.ok) throw new Error(`/api/auth ${res.status}: ${await res.text()}`);
  const { token } = await res.json();
  const doc = new Y.Doc();
  const socket = new HocuspocusProviderWebsocket({
    url: args.url.replace(/^http/, "ws"),
    WebSocketPolyfill: WebSocket,
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      provider.destroy();
      socket.destroy();
      reject(new Error(`${user}: no sync in 10 s`));
    }, 10_000);
    const provider = new HocuspocusProvider({
      websocketProvider: socket,
      name: args.room,
      document: doc,
      token,
      flushDelay: 100, // as the preview does
      onSynced: () => {
        clearTimeout(timer);
        resolve({ user, doc, provider, socket });
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        socket.destroy();
        if (reason === "room-full") resolve(null);
        else reject(new Error(`${user}: refused (${reason})`));
      },
    });
    provider.attach();
  });
}

// where the app keeps a board's objects: storage.meshList, one Y.Map per object
const meshList = ({ doc }) => doc.getMap("storage").get("meshList");
// Each note user has a square block of notes, in rows of five blocks. The text boxes, which grow
// downwards, stand side by side under them.
const side = Math.ceil(Math.sqrt(objects));
const NOTE_GAP = 80;
const TEXT_GAP = 140;
const block = (side + 1) * NOTE_GAP;
const notePosition = (i, n) => [
  ((i % 5) - 2) * block + ((n % side) - (side - 1) / 2) * NOTE_GAP,
  (1.5 - Math.floor(i / 5)) * block - (Math.floor(n / side) - (side - 1) / 2) * NOTE_GAP,
];
const textPosition = (i) => [
  (i - noteUsers - (slots - noteUsers - 1) / 2) * TEXT_GAP,
  (2 - Math.ceil(noteUsers / 5)) * block,
];

/** Everyone in the room now. The first one also measures the delay. */
const clients = [];
let refused = 0;
const failed = [];
/** Lets one user in. `undefined` if they could not. */
async function join(i) {
  const client = await connect(userId(i)).catch((err) => void failed.push(err.message));
  if (client) clients.push(client);
  else if (client === null) refused++;
  return client ?? undefined;
}

// Users 0 to noteUsers - 1 paste notes and the rest type, so take the first ones from both groups.
const early = args.spike
  ? Array.from({ length: base }, (_, n) => (n % 2 ? Math.ceil(wanted / 2) + (n - 1) / 2 : n / 2))
  : Array.from({ length: wanted }, (_, i) => i);
for (const i of early) await join(i);
/** Users the board has a place for. */
const slots = args.spike ? wanted : clients.length;
const noteUsers = Math.ceil(slots / 2);
const reportMissing = () => {
  if (refused) console.log(`room full: ${refused} of ${wanted} users refused`);
  for (const message of new Set(failed)) console.log(`could not join: ${message}`);
};
if (!clients.length || (args.spike && clients.length < base)) {
  reportMissing();
  process.exit(1);
}
if (!meshList(clients[0])) {
  console.error(`room ${args.room} has no board yet: open it in the browser, then run this again`);
  process.exit(1);
}

const LOREM =
  "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore " +
  "et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut " +
  "aliquip ex ea commodo consequat. ";
const every = Number(args.every);
const step = Number(args.step);
/** Key presses that fit in one step; the last is the Enter, or the paste of the next note. */
const keys = Math.max(2, Math.round(step / every));
const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
/** Waits; `false` once the run is over. */
const pause = (ms) => sleep(ms, true, { signal: stop.signal }).catch(() => false);

/** Shows the user's cursor and which object they hold, as the app does. */
function setPresence(c, id, [x, y]) {
  c.provider.setAwarenessField("presence", {
    cursor: { type: "whiteboard", x, y, storageKey: null },
    connectedFrom: null,
    views: {},
    selections: { "": [id] },
    edits: { "": [id] },
  });
}

/** id -> what was typed there and has not reached the first user yet, oldest first. */
const onTheWay = {};
const markTyped = (id, content) => (onTheWay[id] ??= []).push({ content, at: Date.now() });
/** One per key press that reached the first user: when it was typed, and how long it took. */
const arrivals = [];
meshList(clients[0]).observeDeep((events, transaction) => {
  if (transaction.local) return;
  const now = Date.now();
  for (const event of events) {
    const isNew = event.target === meshList(clients[0]);
    if (!isNew && !event.keysChanged.has("content")) continue;
    for (const object of isNew ? [...event.keysChanged].map((id) => event.target.get(id)) : [event.target]) {
      const typed = onTheWay[object?.get("id")] ?? [];
      const last = typed.findLastIndex(({ content }) => content === object.get("content"));
      // One flush can carry several key presses. The earlier ones arrive with the last.
      for (const { at } of typed.splice(0, last + 1)) arrivals.push({ at, delay: now - at });
    }
  }
});

/** Adds one object, on top of the stack like the app, and shows the user holding it. */
function create(c, fields) {
  // Never a big `order` such as a timestamp: the board turns it into depth, and stops drawing past
  // its camera's range.
  let top = 0;
  meshList(c).forEach((o) => {
    if (o instanceof Y.Map) top = Math.max(top, o.get("order") ?? 0);
  });
  c.doc.transact(() => {
    const object = new Y.Map();
    for (const [key, value] of Object.entries({ ...fields, order: top + 1 })) object.set(key, value);
    meshList(c).set(fields.id, object);
  });
  markTyped(fields.id, fields.content);
  setPresence(c, fields.id, fields.position);
}

/** What every user left on the board: id -> { content, position }. */
const expected = {};
function type(c, id, content) {
  expected[id].content = content;
  markTyped(id, content);
  meshList(c).get(id).set("content", content);
}

/** Pastes a copy of the last note and types the username in it, once a step. */
async function pasteNotes(c, i, at) {
  let content = "";
  const lettersPerKey = Math.ceil(c.user.length / (keys - 1));
  for (let n = 0; n < objects; n++) {
    if (!(await at(n, 0))) return;
    const id = `load-note-${i}-${n}`;
    expected[id] = { content, position: notePosition(i, n) }; // a copy brings its text along
    create(c, { id, entityType: "PostIt", color: COLORS[i % COLORS.length], scale: 0.25, ...expected[id] });
    for (let key = 1; key < keys && (key - 1) * lettersPerKey < c.user.length; key++) {
      if (!(await at(n, key))) return;
      type(c, id, (content = c.user.slice(0, key * lettersPerKey)));
    }
  }
}

/** Types lorem ipsum in one text box, with a new line once a step. */
async function typeLines(c, i, at) {
  if (!(await at(0, 0))) return;
  const id = `load-text-${i}`;
  let content = "";
  let next = 0;
  expected[id] = { content, position: textPosition(i) };
  // `width` is before scaling: the box is width x scale wide
  create(c, { id, entityType: "Text", width: 300, scale: 0.4, ...expected[id] });
  for (let line = 0; line < objects; line++) {
    for (let key = 1; key < keys; key++) {
      if (!(await at(line, key))) return;
      if (key === 1 && LOREM[next % LOREM.length] === " ") next++;
      type(c, id, (content += LOREM[next++ % LOREM.length]));
    }
    if (line === objects - 1) return;
    if (!(await at(line + 1, 0))) return;
    type(c, id, (content += "\n"));
  }
}

/** One user working from `from` on, until they have all their notes or lines, or until `until`. */
function work(c, i, from, until = Infinity) {
  /** Waits for a key press of a step, by the clock so delays do not add up. `false` = stop. */
  const at = async (n, key) => {
    const due = from + n * step + key * (step / keys);
    return due < until && (await pause(Math.max(0, due - Date.now())));
  };
  return (i < noteUsers ? pasteNotes : typeLines)(c, i, at);
}

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
const spread = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted.length
    ? { p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), max: sorted.at(-1) }
    : { p50: "-", p95: "-", max: "-" };
};

const phases = [];
const scriptDelay = monitorEventLoopDelay({ resolution: 10 });
scriptDelay.enable();
/** Runs one part of the test, and notes what the server and this script went through meanwhile. */
async function phase(name, run) {
  const from = Date.now();
  scriptDelay.reset();
  await run();
  const to = Date.now();
  const scriptMs = scriptDelay.count ? Math.max(0, Math.round(scriptDelay.max / 1e6 - 10)) : 0;
  const users = clients.length;
  const window = Math.min(60, Math.max(1, Math.round((to - from) / 1000)));
  // Not there on an older server, and needs the admin secret in production.
  const server = await fetch(`${args.url}/metrics?seconds=${window}`)
    .then(async (res) => (res.ok ? (await res.json()).server : undefined))
    .catch(() => undefined);
  phases.push({ name, from, to, users, scriptMs, server });
}

const startedAt = Date.now();
const progress = setInterval(() => {
  const elapsed = Math.round((Date.now() - startedAt) / 1000);
  // The map also holds a marker entry, which is not an object.
  const onBoard = [...meshList(clients[0]).values()].filter((o) => o instanceof Y.Map).length;
  const lines = expected[`load-text-${noteUsers}`]?.content.split("\n").length ?? 0;
  console.log(`${elapsed}s: ${clients.length} users, ${onBoard} objects on the board, ${lines} lines in the first text box`);
}, 10_000);

function leave({ provider, socket }) {
  provider.destroy();
  socket.destroy();
}

async function ramp() {
  const ARRIVAL_MS = 250; // users start one after another, so you can see them arrive
  const fullAfter = Math.round((objects * step + (slots - 1) * ARRIVAL_MS) / 1000);
  console.log(
    `${slots} users in ${args.room}: ${noteUsers} paste sticky notes, ${slots - noteUsers} type in a text box, ` +
      `each from 1 to ${objects} notes or lines, one every ${step} ms (about ${fullAfter}s), ` +
      `then hold for ${seconds}s`,
  );
  await phase("ramp", () => Promise.all(clients.map((c, i) => work(c, i, startedAt + i * ARRIVAL_MS))));
  if (seconds && !stop.signal.aborted) {
    console.log(`everyone is at ${objects}: holding for ${seconds}s`);
    await phase("hold", () => pause(seconds * 1000));
  }
}

async function spike() {
  const jump = wanted - base;
  console.log(
    `${args.room}: ${base} users for ${CALM_SECONDS}s, ${jump} more at once for ${seconds}s, ` +
      `then ${base} again for ${CALM_SECONDS}s`,
  );
  const spikeAt = startedAt + CALM_SECONDS * 1000;
  const spikeEnd = spikeAt + seconds * 1000;
  const calmWork = clients.map((c, n) => work(c, early[n], startedAt, spikeEnd + CALM_SECONDS * 1000));

  await phase("before", () => pause(spikeAt - Date.now()));
  const joinMs = [];
  const visitors = [];
  if (!stop.signal.aborted) {
    console.log(`spike: ${jump} users join`);
    await phase("spike", async () => {
      const late = Array.from({ length: wanted }, (_, i) => i).filter((i) => !early.includes(i));
      await Promise.all(
        late.map(async (i) => {
          const from = Date.now();
          const client = await join(i);
          if (!client) return;
          joinMs.push(Date.now() - from);
          visitors.push(client);
          await work(client, i, Date.now(), spikeEnd);
        }),
      );
      await pause(Math.max(0, spikeEnd - Date.now()));
    });
    // A closed tab loses what the server has not confirmed; here everyone waits for that, as the app asks.
    const giveUpAt = Date.now() + 5000;
    while (visitors.some((c) => c.provider.hasUnsyncedChanges) && Date.now() < giveUpAt) await sleep(20);
    console.log(`spike over: ${visitors.length} users leave`);
    for (const client of visitors) {
      clients.splice(clients.indexOf(client), 1);
      leave(client);
    }
  }
  await phase("after", () => Promise.all(calmWork));
  const { p50, p95, max } = spread(joinMs);
  console.log(`joining at once, ${joinMs.length} of ${jump} users: p50 ${p50} ms, p95 ${p95} ms, max ${max} ms`);
}

await (args.spike ? spike() : ramp());
clearInterval(progress);
const total = Object.keys(expected).length;
await sleep(3000); // let the last updates arrive

console.table(
  phases.map(({ name, from, to, users, scriptMs, server }) => {
    const { p50, p95, max } = spread(arrivals.filter(({ at }) => at >= from && at < to).map(({ delay }) => delay));
    return {
      phase: name,
      seconds: Math.round((to - from) / 1000),
      users,
      "delay p50 ms": p50,
      "p95 ms": p95,
      "max ms": max,
      "updates/s": server?.storage.updatesPerSecond ?? "-",
      "KB/s": server ? Math.round(server.storage.bytesPerSecond / 100) / 10 : "-",
      "server CPU %": server?.cpuPercent ?? "-",
      "server hold-up ms": server?.eventLoop.maxDelayMs ?? "-",
      "script hold-up ms": scriptMs,
    };
  }),
);
reportMissing();

const seenBy = (c) =>
  Object.fromEntries(
    Object.keys(expected).map((id) => {
      const object = meshList(c).get(id);
      return [id, { content: object?.get("content"), position: object?.get("position") }];
    }),
  );
const wrong = clients.filter((c) => !isDeepStrictEqual(seenBy(c), expected));
console.log(
  wrong.length
    ? `FAIL: ${wrong.length} users see different objects: ${wrong.map((c) => c.user).join(", ")}`
    : `PASS: all ${clients.length} users${args.spike ? " still there" : ""} see the final text and position of all ${total.toLocaleString("en")} objects`,
);

if (!args.keep) {
  const [{ doc }] = clients;
  doc.transact(() => {
    for (const id of Object.keys(expected)) meshList(clients[0]).delete(id);
  });
  await sleep(1000);
}
clients.forEach(leave);
process.exit(wrong.length || refused || failed.length ? 1 : 0);
