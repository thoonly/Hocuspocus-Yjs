// The page at `/`: polls /metrics and draws it, asking for the admin secret only if the server
// wants one (in production). Room ids come from clients,
// so everything is written with textContent, never as HTML.

const WINDOW_SECONDS = 30;
const POLL_MS = 2000;
const HISTORY_MS = 5 * 60 * 1000;
/** Leave a break in the line when samples are further apart (the server was away). */
const GAP_MS = 15_000;
const SECRET_KEY = "collab-admin-secret";

const $ = (id) => document.getElementById(id);
const SVG = "http://www.w3.org/2000/svg";

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
}
function svg(tag, attrs, text) {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

const number = (n) => n.toLocaleString("en", { maximumFractionDigits: 1 });
const percent = (n) => `${number(n)}%`;
const ms = (n) => `${number(n)} ms`;
function bytes(n) {
  if (n < 1000) return `${number(n)} B`;
  if (n < 1e6) return `${number(n / 1e3)} KB`;
  return `${number(n / 1e6)} MB`;
}
const clock = (at) => new Date(at).toLocaleTimeString("en-GB");
function duration(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h ? `${h} h ${m} min` : m ? `${m} min` : `${seconds} s`;
}

/** Each is one line on its own chart: the units differ, so they never share an axis. */
const CHARTS = [
  { title: "Storage updates per second", read: (s) => s.storage.updatesPerSecond, format: number, min: 5 },
  { title: "Storage data per second", read: (s) => s.storage.bytesPerSecond, format: bytes, min: 1000 },
  { title: "Presence messages per second", read: (s) => s.presence.messagesPerSecond, format: number, min: 5 },
  { title: "CPU, share of one core", read: (s) => s.cpuPercent, format: percent, min: 10 },
];

/** Smallest of 1, 2, 5 x 10^n that is at least `n`. */
function niceCeil(n) {
  const unit = 10 ** Math.floor(Math.log10(n));
  return [1, 2, 5, 10].find((step) => step * unit >= n * 0.9999) * unit;
}

const HEIGHT = 150;
const PAD = { top: 10, right: 10, bottom: 20, left: 56 };

class Chart {
  constructor(spec) {
    this.spec = spec;
    this.value = el("div", { className: "value" });
    this.svg = svg("svg", { role: "img", tabindex: "0" });
    this.tip = el("div", { className: "tip", hidden: true });
    this.plot = el("div", { className: "plot" }, this.svg, this.tip);
    this.root = el("div", { className: "card" }, el("h2", { textContent: spec.title }), this.value, this.plot);
    this.samples = [];
    /** Time under the pointer or keyboard cursor; null = none. */
    this.at = null;

    this.svg.addEventListener("pointermove", (event) => {
      const x = event.clientX - this.svg.getBoundingClientRect().left;
      this.at = this.end - HISTORY_MS * (1 - (x - PAD.left) / (this.width - PAD.left - PAD.right));
      this.draw();
    });
    const leave = () => {
      this.at = null;
      this.draw();
    };
    this.svg.addEventListener("pointerleave", leave);
    this.svg.addEventListener("blur", leave);
    this.svg.addEventListener("keydown", (event) => {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
      if (!step || this.samples.length === 0) return;
      event.preventDefault();
      const last = this.samples.length - 1;
      const next = this.at === null ? last : this.nearest() + step;
      this.at = this.samples[Math.min(last, Math.max(0, next))].at;
      this.draw();
    });
    new ResizeObserver(() => this.draw()).observe(this.plot);
  }

  nearest() {
    let best = 0;
    this.samples.forEach((sample, i) => {
      if (Math.abs(sample.at - this.at) < Math.abs(this.samples[best].at - this.at)) best = i;
    });
    return best;
  }

  update(history) {
    this.samples = history.map(({ at, server }) => ({ at, y: this.spec.read(server) }));
    this.draw();
  }

  draw() {
    this.width = this.plot.clientWidth;
    if (this.samples.length === 0 || this.width === 0) return;
    const { title, format, min } = this.spec;
    const latest = this.samples.at(-1);
    this.end = latest.at;
    this.value.textContent = format(latest.y);

    const right = this.width - PAD.right;
    const bottom = HEIGHT - PAD.bottom;
    const top = niceCeil(Math.max(min, ...this.samples.map((s) => s.y)));
    const x = (at) => right - ((this.end - at) / HISTORY_MS) * (right - PAD.left);
    const y = (value) => bottom - (value / top) * (bottom - PAD.top);

    const nodes = [];
    for (const tick of [0, top / 2, top]) {
      const line = { x1: PAD.left, x2: right, y1: y(tick), y2: y(tick), class: tick ? "grid" : "base" };
      nodes.push(svg("line", line));
      nodes.push(svg("text", { x: PAD.left - 8, y: y(tick) + 4, "text-anchor": "end" }, format(tick)));
    }
    nodes.push(svg("text", { x: PAD.left, y: HEIGHT - 4 }, "5 min ago"));
    nodes.push(svg("text", { x: right, y: HEIGHT - 4, "text-anchor": "end" }, "now"));

    const runs = [];
    for (const sample of this.samples) {
      const run = runs.at(-1);
      if (run && sample.at - run.at(-1).at <= GAP_MS) run.push(sample);
      else runs.push([sample]);
    }
    for (const run of runs) {
      const line = run.map((s) => `${x(s.at)},${y(s.y)}`).join("L");
      nodes.push(svg("path", { class: "area", d: `M${x(run[0].at)},${bottom}L${line}L${x(run.at(-1).at)},${bottom}Z` }));
      nodes.push(svg("path", { class: "line", d: `M${line}` }));
    }

    const picked = this.at === null ? null : this.samples[this.nearest()];
    const marked = picked ?? latest;
    if (picked) {
      nodes.push(svg("line", { class: "cross", x1: x(picked.at), x2: x(picked.at), y1: PAD.top, y2: bottom }));
    }
    nodes.push(svg("circle", { class: "dot", cx: x(marked.at), cy: y(marked.y), r: 5 }));

    this.svg.setAttribute("viewBox", `0 0 ${this.width} ${HEIGHT}`);
    this.svg.setAttribute("aria-label", `${title}: ${format(marked.y)} at ${clock(marked.at)}`);
    this.svg.replaceChildren(...nodes);

    this.tip.hidden = !picked;
    if (picked) {
      this.tip.replaceChildren(el("strong", { textContent: format(picked.y) }), el("span", { textContent: clock(picked.at) }));
      const left = x(picked.at) + 10;
      const width = this.tip.offsetWidth;
      this.tip.style.left = `${left + width > this.width ? x(picked.at) - 10 - width : left}px`;
    }
  }
}

const charts = CHARTS.map((spec) => new Chart(spec));
$("charts").append(...charts.map((chart) => chart.root));
$("history-head").append(...CHARTS.map(({ title }) => el("th", { scope: "col", textContent: title })));

let history = [];

function drawTiles(server) {
  const { saves } = server;
  const tiles = [
    ["Connections", number(server.connections), `in ${number(server.openRooms)} open rooms`],
    ["Database saves", number(saves.count), `average ${ms(saves.averageMs)}`],
    ["Longest save", ms(saves.maxMs), `average size ${bytes(saves.averageBytes)}`],
    ["Failed saves", number(saves.failed), `${number(server.total.failedSaves)} since the start`, saves.failed > 0],
    ["Longest hold-up", ms(server.eventLoop.maxDelayMs), "event loop delay"],
    ["Memory", bytes(server.memory.rssBytes), `${bytes(server.memory.heapUsedBytes)} of it in use by JS`],
  ];
  $("tiles").replaceChildren(
    ...tiles.map(([label, value, note, problem]) =>
      el(
        "div",
        { className: "tile" },
        el("p", { textContent: label }),
        el("div", { className: problem ? "value problem-value" : "value", textContent: value }),
        el("p", { textContent: note }),
      ),
    ),
  );
}

const row = (cells) => el("tr", {}, ...cells.map((textContent) => el("td", { textContent })));

function draw(report) {
  const { server, rooms, windowSeconds } = report;
  const now = Date.now();
  history = [...history.filter(({ at }) => now - at <= HISTORY_MS), { at: now, server }];

  $("window").textContent =
    `Rates are averages, and saves are counts, over the last ${windowSeconds} s. ` +
    "The charts start when you open this page.";
  for (const chart of charts) chart.update(history);
  drawTiles(server);
  $("no-rooms").hidden = rooms.length > 0;
  $("rooms").replaceChildren(
    ...rooms.map(({ id, connections, storage, presence, saves }) =>
      row([
        id,
        number(connections),
        number(storage.updatesPerSecond),
        bytes(storage.bytesPerSecond),
        bytes(storage.averageBytes),
        bytes(storage.maxBytes),
        number(presence.messagesPerSecond),
        saves.failed ? `${number(saves.count)} (${number(saves.failed)} failed)` : number(saves.count),
        ms(saves.averageMs),
        bytes(saves.averageBytes),
      ]),
    ),
  );
  $("history").replaceChildren(
    ...history.toReversed().map(({ at, server: s }) => row([clock(at), ...CHARTS.map((c) => c.format(c.read(s)))])),
  );
  setStatus(`Live · up ${duration(server.uptimeSeconds)}`);
}

function setStatus(text, problem = false) {
  if ($("status").textContent !== text) $("status").textContent = text;
  $("status").classList.toggle("problem", problem);
  $("report").classList.toggle("stale", problem);
}

let timer;
/** Replaced on each sign-in or sign-out, so an answer to an earlier one is dropped. */
let session = {};

function askForSecret(error = "") {
  session = {};
  clearTimeout(timer);
  sessionStorage.removeItem(SECRET_KEY);
  history = [];
  setStatus("");
  $("report").hidden = true;
  $("forget").hidden = true;
  $("sign-in").hidden = false;
  $("sign-in-error").textContent = error;
  $("secret").value = "";
  $("secret").focus();
}

async function poll(secret, mine) {
  try {
    const res = await fetch(`/metrics?seconds=${WINDOW_SECONDS}`, {
      headers: secret ? { authorization: `Bearer ${secret}` } : {},
      signal: AbortSignal.timeout(10_000),
    });
    const body = await res.json();
    if (mine !== session) return;
    if (res.status === 401) return askForSecret(secret ? "That is not this server's admin secret." : "");
    if (res.status === 503) return askForSecret("Metrics are off: set ADMIN_SECRET on the server and restart it.");
    if (!res.ok) throw new Error(body.error);
    if (secret) sessionStorage.setItem(SECRET_KEY, secret);
    $("sign-in").hidden = true;
    $("report").hidden = false;
    $("forget").hidden = !secret;
    draw(body);
  } catch (err) {
    if (mine !== session) return;
    console.error(err);
    setStatus("No answer from the server. Trying again...", true);
  }
  timer = setTimeout(poll, POLL_MS, secret, mine);
}

function start(secret) {
  clearTimeout(timer);
  session = {};
  poll(secret, session);
}

$("sign-in").addEventListener("submit", (event) => {
  event.preventDefault();
  $("sign-in-error").textContent = "";
  start($("secret").value.trim());
});
$("forget").addEventListener("click", () => askForSecret());

// The docs page can be turned off.
fetch("/openapi.json").then((res) => {
  $("docs").hidden = !res.headers.get("content-type")?.includes("json");
}, () => {});

start(sessionStorage.getItem(SECRET_KEY) ?? "");
