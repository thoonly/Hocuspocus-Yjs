/**
 * Liveblocks-style Live structures (LiveObject, LiveList, LiveMap) on top of Yjs.
 *
 *   LiveObject -> Y.Map             (per-key last-writer-wins, like Liveblocks)
 *   LiveList   -> Y.Array           (concurrent inserts are all kept)
 *   LiveMap    -> Y.Map + a hidden marker entry, so it can be told apart from a
 *                 LiveObject when it arrives from another client
 *
 * A Live structure is either *detached* (created with `new`, not in storage yet;
 * its data lives in plain JS) or *attached* (inserted into storage; it reads and
 * writes the underlying Yjs type). Attaching happens when you insert it into an
 * attached parent. Like Liveblocks, a structure can be inserted only once: use
 * `.clone()` to put a copy somewhere else.
 *
 * Plain JSON values (strings, numbers, plain objects, arrays...) are stored as
 * immutable values: replacing them is the only way to change them.
 *
 * `toPlainLson` / `fromPlainLson` (and `JSON.stringify` on any Live structure)
 * use Liveblocks' typed JSON format, which says what each node is:
 *
 *   { "liveblocksType": "LiveObject", "data": { "items": { "liveblocksType": "LiveMap", "data": { ... } } } }
 */
import * as Y from "yjs";
import type { Json } from "./protocol.ts";

export type Lson = Json | LiveObject<any> | LiveList<any> | LiveMap<string, any>;
export type LsonObject = { [key: string]: Lson | undefined };

/** The read-only plain-JS shape of a Live structure (what `useStorage` gives you). */
export type ToImmutable<T> =
  T extends LiveObject<infer O>
    ? { readonly [K in keyof O]: ToImmutable<O[K]> }
    : T extends LiveList<infer I>
      ? readonly ToImmutable<I>[]
      : T extends LiveMap<infer K, infer V>
        ? ReadonlyMap<K, ToImmutable<V>>
        : T;

/**
 * Liveblocks' typed JSON form of a Live structure: every Live node says what it
 * is, plain JSON values are left as they are.
 */
export type PlainLson =
  | Json
  | { liveblocksType: "LiveObject"; data: { [key: string]: PlainLson } }
  | { liveblocksType: "LiveMap"; data: { [key: string]: PlainLson } }
  | { liveblocksType: "LiveList"; data: PlainLson[] };

type AnyLive = LiveObject<any> | LiveList<any> | LiveMap<string, any>;
type AnyY = Y.AbstractType<any>;

/** Marks a Y.Map as a LiveMap. The NUL character keeps it out of normal keys. */
const MAP_MARKER = "\u0000LiveMap";

/** One wrapper per Yjs type, so `root.get("x") === root.get("x")`. */
const wrappers = new WeakMap<AnyY, AnyLive>();
/** Cached immutable snapshots, dropped whenever the type or a descendant changes. */
const snapshots = new WeakMap<AnyY, unknown>();
/** Per-document check run before every write (the room throws ReadOnlyError for viewers). */
const writeGuards = new WeakMap<Y.Doc, { check: () => void; origin: unknown }>();

// ------------------------------------------------------------------ internals

const isLive = (v: unknown): v is AnyLive =>
  v instanceof LiveObject || v instanceof LiveList || v instanceof LiveMap;

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

/** Drop the cached snapshots of `y` and of every ancestor. */
function invalidate(y: AnyY | null) {
  let t: unknown = y;
  while (t instanceof Y.AbstractType) {
    snapshots.delete(t);
    t = t._item?.parent ?? null;
  }
}

/** Run a write on an attached type: viewer check, one transaction, cache invalidation. */
function write<R>(y: AnyY, fn: () => R): R {
  const doc = y.doc;
  const guard = doc ? writeGuards.get(doc) : undefined;
  guard?.check();
  try {
    return doc ? doc.transact(fn, guard?.origin) : fn();
  } finally {
    invalidate(y);
  }
}

function checkJson(v: unknown, path: string): void {
  if (v === null || typeof v === "string" || typeof v === "boolean") return;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new TypeError(`${path}: ${v} is not valid JSON`);
    return;
  }
  if (isLive(v) || v instanceof Y.AbstractType) {
    throw new TypeError(
      `${path}: a Live structure can't sit inside a plain JSON value. Use LiveObject / LiveList / LiveMap all the way down.`,
    );
  }
  if (Array.isArray(v)) return v.forEach((x, i) => checkJson(x, `${path}[${i}]`));
  const proto = typeof v === "object" ? Object.getPrototypeOf(v) : undefined;
  if (proto === Object.prototype || proto === null) {
    for (const [k, x] of Object.entries(v as object)) {
      // Left out when stored, as JSON.stringify does.
      if (x !== undefined) checkJson(x, `${path}.${k}`);
    }
    return;
  }
  throw new TypeError(`${path}: ${typeof v} values can't be stored (JSON or Live structures only)`);
}

/** A validated JSON value without its `undefined` object properties. */
function withoutUndefined<T>(v: T): T {
  if (Array.isArray(v)) return v.map(withoutUndefined) as T;
  if (v === null || typeof v !== "object") return v;
  return Object.fromEntries(
    Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .map(([k, x]) => [k, withoutUndefined(x)]),
  ) as T;
}

/** Validate a whole value tree before changing anything, so a bad value can't leave half an insert behind. */
function checkValue(v: unknown, seen: Set<AnyLive>, path: string): void {
  if (v === undefined) throw new TypeError(`${path}: undefined can't be stored; delete the key instead`);
  if (!isLive(v)) return checkJson(v, path);
  if (v._isAttached()) {
    throw new Error(
      `${path}: this ${v.kind} is already in storage. A Live structure can be inserted only once; insert .clone() instead.`,
    );
  }
  if (seen.has(v)) throw new Error(`${path}: the same ${v.kind} appears twice`);
  seen.add(v);
  for (const [k, child] of v._detachedEntries()) checkValue(child, seen, `${path}.${k}`);
}

/** Turn a validated value into what goes into Yjs. Attaches Live structures. */
function convert(v: Lson): unknown {
  return isLive(v) ? v._toY() : deepFreeze(structuredClone(withoutUndefined(v)));
}

function prepare(v: unknown, path: string): unknown {
  checkValue(v, new Set(), path);
  return convert(v as Lson);
}

function fromY(v: unknown): Lson {
  if (v instanceof Y.Map) {
    const known = wrappers.get(v);
    if (known) return known;
    return v.has(MAP_MARKER) ? LiveMap._wrap(v) : LiveObject._wrap(v);
  }
  if (v instanceof Y.Array) return wrappers.get(v) ?? LiveList._wrap(v);
  // Another Yjs type (e.g. Y.Text) put there by raw Yjs code: expose it read-only.
  if (v instanceof Y.AbstractType) return v.toJSON() as Json;
  return v as Lson;
}

/** Immutable snapshot of a raw value stored in Yjs, cached per Yjs type. */
function immutableOfY(v: unknown): unknown {
  if (!(v instanceof Y.AbstractType)) return deepFreeze(v);
  if (snapshots.has(v)) return snapshots.get(v);
  const live = fromY(v);
  const snap = isLive(live) ? live._buildImmutable() : live;
  snapshots.set(v, snap);
  return snap;
}

/** Immutable snapshot of a value held by a detached structure (not cached). */
function immutableOfLson(v: Lson): unknown {
  return isLive(v) ? v.toImmutable() : deepFreeze(structuredClone(v));
}

/** Deep copy: Live structures become new detached ones; JSON is immutable, so it is shared. */
export function cloneLson<T extends Lson>(v: T): T {
  return (isLive(v) ? v.clone() : v) as T;
}

function checkIndex(index: number, size: number, what: string) {
  if (!Number.isInteger(index) || index < 0 || index >= size) {
    throw new RangeError(`${what} ${index} is out of range (0..${size - 1})`);
  }
}

function checkKey(key: string) {
  if (key === MAP_MARKER) throw new Error("This key is reserved");
}

// ------------------------------------------------------------------ LiveObject

export class LiveObject<O extends LsonObject = LsonObject> {
  readonly kind = "LiveObject" as const;
  #y: Y.Map<unknown> | null = null;
  #data: Map<string, Lson> | null = new Map();

  constructor(data?: O) {
    for (const [k, v] of Object.entries(data ?? {})) {
      checkKey(k);
      if (v !== undefined) this.#data!.set(k, v);
    }
  }

  /** @internal */
  static _wrap(y: Y.Map<unknown>): LiveObject<any> {
    const o = new LiveObject();
    o.#y = y;
    o.#data = null;
    wrappers.set(y, o);
    return o;
  }

  get<K extends keyof O & string>(key: K): O[K] {
    return (this.#y ? fromY(this.#y.get(key)) : this.#data!.get(key)) as O[K];
  }

  /** Setting `undefined` deletes the key. */
  set<K extends keyof O & string>(key: K, value: O[K]): void {
    checkKey(key);
    if (value === undefined) return this.delete(key);
    const y = this.#y;
    if (!y) {
      this.#data!.set(key, value as Lson);
      return;
    }
    write(y, () => y.set(key, prepare(value, key)));
  }

  delete(key: keyof O & string): void {
    const y = this.#y;
    if (!y) {
      this.#data!.delete(key);
      return;
    }
    write(y, () => y.delete(key));
  }

  /** Set several keys at once (one transaction). Keys not mentioned are left alone. */
  update(patch: Partial<O>): void {
    const apply = () => {
      for (const [k, v] of Object.entries(patch)) this.set(k as keyof O & string, v as O[keyof O & string]);
    };
    if (this.#y) write(this.#y, apply);
    else apply();
  }

  /** Shallow: nested Live structures stay Live. */
  toObject(): O {
    return Object.fromEntries(this.#entries()) as O;
  }

  /** Read-only plain copy. For attached objects it is cached and reused until something inside changes. */
  toImmutable(): ToImmutable<LiveObject<O>> {
    return (this.#y ? immutableOfY(this.#y) : this._buildImmutable()) as ToImmutable<LiveObject<O>>;
  }

  /** Liveblocks' typed JSON form, also what `JSON.stringify` gives. */
  toJSON(): PlainLson {
    return toPlainLson(this);
  }

  /** A detached deep copy, which you can insert somewhere else. */
  clone(): LiveObject<O> {
    return new LiveObject(
      Object.fromEntries(this.#entries().map(([k, v]) => [k, cloneLson(v)])) as O,
    );
  }

  #entries(): [string, Lson][] {
    if (!this.#y) return [...this.#data!];
    return [...this.#y.entries()].map(([k, v]) => [k, fromY(v)]);
  }

  /** @internal */
  _yType() {
    return this.#y;
  }
  /** @internal */
  _isAttached() {
    return this.#y !== null;
  }
  /** @internal */
  _detachedEntries(): [string, Lson][] {
    return this.#data ? [...this.#data] : [];
  }
  /** @internal */
  _toY(): Y.Map<unknown> {
    const y = new Y.Map<unknown>();
    for (const [k, v] of this.#data!) y.set(k, convert(v));
    this.#y = y;
    this.#data = null;
    wrappers.set(y, this);
    return y;
  }
  /** @internal */
  _buildImmutable(): unknown {
    const y = this.#y;
    const entries = y
      ? [...y.entries()].map(([k, v]) => [k, immutableOfY(v)])
      : [...this.#data!].map(([k, v]) => [k, immutableOfLson(v)]);
    return Object.freeze(Object.fromEntries(entries));
  }
}

// -------------------------------------------------------------------- LiveList

export class LiveList<T extends Lson = Lson> {
  readonly kind = "LiveList" as const;
  #y: Y.Array<unknown> | null = null;
  #data: T[] | null;

  constructor(items: readonly T[] = []) {
    this.#data = [...items];
  }

  /** @internal */
  static _wrap(y: Y.Array<unknown>): LiveList<any> {
    const l = new LiveList();
    l.#y = y;
    l.#data = null;
    wrappers.set(y, l);
    return l;
  }

  get length(): number {
    return this.#y ? this.#y.length : this.#data!.length;
  }

  get(index: number): T | undefined {
    if (!Number.isInteger(index) || index < 0 || index >= this.length) return undefined;
    return (this.#y ? fromY(this.#y.get(index)) : this.#data![index]) as T;
  }

  push(item: T): void {
    this.insert(item, this.length);
  }

  insert(item: T, index: number): void {
    checkIndex(index, this.length + 1, "Index");
    const y = this.#y;
    if (!y) {
      this.#data!.splice(index, 0, item);
      return;
    }
    write(y, () => y.insert(index, [prepare(item, `[${index}]`)]));
  }

  delete(index: number): void {
    checkIndex(index, this.length, "Index");
    const y = this.#y;
    if (!y) {
      this.#data!.splice(index, 1);
      return;
    }
    write(y, () => y.delete(index, 1));
  }

  /** Replace the item at `index`. */
  set(index: number, item: T): void {
    checkIndex(index, this.length, "Index");
    const y = this.#y;
    if (!y) {
      this.#data![index] = item;
      return;
    }
    write(y, () => {
      const value = prepare(item, `[${index}]`);
      y.delete(index, 1);
      y.insert(index, [value]);
    });
  }

  /**
   * Move an item so it ends up at `targetIndex`.
   * Yjs has no native move: this deletes the item and inserts a copy. Nested Live
   * structures inside the moved item are therefore new objects afterwards, and an
   * edit another user makes to that item at the same moment is lost.
   */
  move(index: number, targetIndex: number): void {
    checkIndex(index, this.length, "Index");
    checkIndex(targetIndex, this.length, "Target index");
    if (index === targetIndex) return;
    const y = this.#y;
    if (!y) {
      const [item] = this.#data!.splice(index, 1);
      this.#data!.splice(targetIndex, 0, item!);
      return;
    }
    write(y, () => {
      const copy = prepare(cloneLson(fromY(y.get(index))), `[${targetIndex}]`);
      y.delete(index, 1);
      y.insert(targetIndex, [copy]);
    });
  }

  clear(): void {
    const y = this.#y;
    if (!y) {
      this.#data!.length = 0;
      return;
    }
    if (y.length > 0) write(y, () => y.delete(0, y.length));
  }

  toArray(): T[] {
    return this.#y ? (this.#y.toArray().map(fromY) as T[]) : [...this.#data!];
  }

  [Symbol.iterator](): Iterator<T> {
    return this.toArray()[Symbol.iterator]();
  }
  forEach(fn: (item: T, index: number) => void): void {
    this.toArray().forEach(fn);
  }
  map<U>(fn: (item: T, index: number) => U): U[] {
    return this.toArray().map(fn);
  }
  filter(fn: (item: T, index: number) => boolean): T[] {
    return this.toArray().filter(fn);
  }
  find(fn: (item: T, index: number) => boolean): T | undefined {
    return this.toArray().find(fn);
  }
  findIndex(fn: (item: T, index: number) => boolean): number {
    return this.toArray().findIndex(fn);
  }
  some(fn: (item: T, index: number) => boolean): boolean {
    return this.toArray().some(fn);
  }
  every(fn: (item: T, index: number) => boolean): boolean {
    return this.toArray().every(fn);
  }
  indexOf(item: T): number {
    return this.toArray().indexOf(item);
  }

  toImmutable(): readonly ToImmutable<T>[] {
    return (this.#y ? immutableOfY(this.#y) : this._buildImmutable()) as readonly ToImmutable<T>[];
  }

  /** Liveblocks' typed JSON form, also what `JSON.stringify` gives. */
  toJSON(): PlainLson {
    return toPlainLson(this);
  }

  clone(): LiveList<T> {
    return new LiveList(this.toArray().map(cloneLson));
  }

  /** @internal */
  _yType() {
    return this.#y;
  }
  /** @internal */
  _isAttached() {
    return this.#y !== null;
  }
  /** @internal */
  _detachedEntries(): [string, Lson][] {
    return this.#data ? this.#data.map((v, i) => [String(i), v]) : [];
  }
  /** @internal */
  _toY(): Y.Array<unknown> {
    const y = new Y.Array<unknown>();
    y.insert(0, this.#data!.map(convert));
    this.#y = y;
    this.#data = null;
    wrappers.set(y, this);
    return y;
  }
  /** @internal */
  _buildImmutable(): unknown {
    const items = this.#y ? this.#y.toArray().map(immutableOfY) : this.#data!.map(immutableOfLson);
    return Object.freeze(items);
  }
}

// --------------------------------------------------------------------- LiveMap

export class LiveMap<K extends string = string, V extends Lson = Lson> {
  readonly kind = "LiveMap" as const;
  #y: Y.Map<unknown> | null = null;
  #data: Map<K, V> | null = new Map();

  constructor(entries?: Iterable<readonly [K, V]> | null) {
    for (const [k, v] of entries ?? []) {
      checkKey(k);
      this.#data!.set(k, v);
    }
  }

  /** @internal */
  static _wrap(y: Y.Map<unknown>): LiveMap<string, any> {
    const m = new LiveMap();
    m.#y = y;
    m.#data = null;
    wrappers.set(y, m);
    return m;
  }

  get(key: K): V | undefined {
    if (key === MAP_MARKER) return undefined;
    return (this.#y ? fromY(this.#y.get(key)) : this.#data!.get(key)) as V | undefined;
  }

  set(key: K, value: V): void {
    checkKey(key);
    const y = this.#y;
    if (!y) {
      this.#data!.set(key, value);
      return;
    }
    write(y, () => y.set(key, prepare(value, key)));
  }

  delete(key: K): void {
    checkKey(key);
    const y = this.#y;
    if (!y) {
      this.#data!.delete(key);
      return;
    }
    write(y, () => y.delete(key));
  }

  has(key: K): boolean {
    if (key === MAP_MARKER) return false;
    return this.#y ? this.#y.has(key) : this.#data!.has(key);
  }

  get size(): number {
    return this.#y ? this.#y.size - (this.#y.has(MAP_MARKER) ? 1 : 0) : this.#data!.size;
  }

  entries(): [K, V][] {
    if (!this.#y) return [...this.#data!];
    return [...this.#y.entries()]
      .filter(([k]) => k !== MAP_MARKER)
      .map(([k, v]) => [k as K, fromY(v) as V]);
  }
  keys(): K[] {
    return this.entries().map(([k]) => k);
  }
  values(): V[] {
    return this.entries().map(([, v]) => v);
  }
  forEach(fn: (value: V, key: K) => void): void {
    this.entries().forEach(([k, v]) => fn(v, k));
  }
  [Symbol.iterator](): Iterator<[K, V]> {
    return this.entries()[Symbol.iterator]();
  }

  toImmutable(): ReadonlyMap<K, ToImmutable<V>> {
    return (this.#y ? immutableOfY(this.#y) : this._buildImmutable()) as ReadonlyMap<K, ToImmutable<V>>;
  }

  /** Liveblocks' typed JSON form, also what `JSON.stringify` gives. */
  toJSON(): PlainLson {
    return toPlainLson(this);
  }

  clone(): LiveMap<K, V> {
    return new LiveMap(this.entries().map(([k, v]) => [k, cloneLson(v)] as const));
  }

  /** @internal */
  _yType() {
    return this.#y;
  }
  /** @internal */
  _isAttached() {
    return this.#y !== null;
  }
  /** @internal */
  _detachedEntries(): [string, Lson][] {
    return this.#data ? [...this.#data] : [];
  }
  /** @internal */
  _toY(): Y.Map<unknown> {
    const y = new Y.Map<unknown>();
    y.set(MAP_MARKER, true);
    for (const [k, v] of this.#data!) y.set(k, convert(v));
    this.#y = y;
    this.#data = null;
    wrappers.set(y, this);
    return y;
  }
  /** @internal */
  _buildImmutable(): unknown {
    const entries: [string, unknown][] = this.#y
      ? [...this.#y.entries()].filter(([k]) => k !== MAP_MARKER).map(([k, v]) => [k, immutableOfY(v)])
      : [...this.#data!].map(([k, v]) => [k, immutableOfLson(v)]);
    return new Map(entries);
  }
}

// ------------------------------------------------- typed JSON (Liveblocks format)

/** Liveblocks' typed JSON form of a value. Works on attached and detached structures. */
export function toPlainLson(v: Lson): PlainLson {
  if (v instanceof LiveObject) {
    return { liveblocksType: "LiveObject", data: plainEntries(Object.entries(v.toObject())) };
  }
  if (v instanceof LiveMap) {
    return { liveblocksType: "LiveMap", data: plainEntries(v.entries()) };
  }
  if (v instanceof LiveList) {
    return { liveblocksType: "LiveList", data: v.toArray().map(toPlainLson) };
  }
  return v;
}

function plainEntries(entries: [string, Lson | undefined][]): { [key: string]: PlainLson } {
  const out: { [key: string]: PlainLson } = {};
  for (const [k, v] of entries) if (v !== undefined) out[k] = toPlainLson(v);
  return out;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Build *detached* Live structures from Liveblocks' typed JSON, ready to insert.
 * Any object with a `liveblocksType` key is read as a Live node, wherever it is;
 * one inside a plain JSON value is rejected when you insert the result. Throws a
 * TypeError naming the path of the first malformed node.
 */
export function fromPlainLson(p: unknown, path = "root"): Lson {
  if (Array.isArray(p)) return p.map((x, i) => fromPlainLson(x, `${path}[${i}]`)) as Json;
  if (!isPlainObject(p)) return p as Json;
  if (!("liveblocksType" in p)) {
    // fromEntries, not assignment: a "__proto__" key from JSON.parse must stay a key.
    return Object.fromEntries(
      Object.entries(p).map(([k, v]) => [k, fromPlainLson(v, `${path}.${k}`)]),
    ) as Json;
  }
  const { liveblocksType: type, data } = p;
  switch (type) {
    case "LiveObject":
    case "LiveMap": {
      if (!isPlainObject(data)) throw new TypeError(`${path}: ${type} data must be an object`);
      const entries = Object.entries(data).map(([k, v]) => [k, fromPlainLson(v, `${path}.${k}`)] as const);
      return type === "LiveObject" ? new LiveObject(Object.fromEntries(entries)) : new LiveMap(entries);
    }
    case "LiveList":
      if (!Array.isArray(data)) throw new TypeError(`${path}: LiveList data must be an array`);
      return new LiveList(data.map((v, i) => fromPlainLson(v, `${path}[${i}]`)));
    default:
      throw new TypeError(`${path}: unknown liveblocksType ${JSON.stringify(type)}`);
  }
}

// ------------------------------------------------- hooks for the Room (internal)

/** @internal Throw if `v` can't be inserted (the same checks as `set`), without changing anything. */
export function _checkLson(v: unknown, path: string): void {
  checkValue(v, new Set(), path);
}

/** @internal The storage root: a top-level Y.Map, always a LiveObject. */
export function _storageRoot<S extends LsonObject>(y: Y.Map<unknown>): LiveObject<S> {
  return (wrappers.get(y) as LiveObject<S> | undefined) ?? (LiveObject._wrap(y) as LiveObject<S>);
}

/** @internal Keep snapshots fresh for remote changes and raw-Yjs edits under the root. */
export function _observeStorage(root: Y.Map<unknown>, onChange: () => void): void {
  // Before any observer runs: a subscriber on a nested type is called before an
  // observer on the root, and must not read a stale snapshot.
  root.doc?.on("beforeObserverCalls", (transaction: Y.Transaction) => {
    for (const type of transaction.changed.keys()) invalidate(type as AnyY);
  });
  root.observeDeep(() => onChange());
}

/** @internal `origin` tags this client's transactions, which is what undo/redo tracks. */
export function _setWriteGuard(doc: Y.Doc, check: () => void, origin: unknown): void {
  writeGuards.set(doc, { check, origin });
}

/** What changed in one Live node during one transaction. */
export type StorageUpdate =
  | { type: "LiveObject"; node: LiveObject<any>; updates: Record<string, { type: "update" | "delete" }> }
  | { type: "LiveMap"; node: LiveMap<string, any>; updates: Record<string, { type: "update" | "delete" }> }
  | { type: "LiveList"; node: LiveList<any>; updates: { type: "insert" | "delete"; index: number }[] };

/** @internal Call `cb` once per transaction that changes `node` (or, with `deep`, anything inside it). */
export function _subscribeNode(
  node: AnyLive,
  cb: (updates: StorageUpdate[]) => void,
  deep: boolean,
): () => void {
  const y = node._yType();
  if (!y) throw new Error(`Can't subscribe to a ${node.kind} that is not in storage`);
  const report = (events: Y.YEvent<any>[]) => {
    const updates = events.flatMap((e) => toStorageUpdate(e) ?? []);
    if (updates.length > 0) cb(updates);
  };
  if (deep) {
    y.observeDeep(report);
    return () => y.unobserveDeep(report);
  }
  const shallowReport = (e: Y.YEvent<any>) => report([e]);
  y.observe(shallowReport);
  return () => y.unobserve(shallowReport);
}

function toStorageUpdate(e: Y.YEvent<any>): StorageUpdate | null {
  const node = fromY(e.target);
  if (node instanceof LiveList) {
    const updates: { type: "insert" | "delete"; index: number }[] = [];
    let index = 0;
    for (const op of e.changes.delta) {
      if (op.retain !== undefined) index += op.retain;
      else if (op.insert !== undefined) {
        for (let i = 0; i < op.insert.length; i++) updates.push({ type: "insert", index: index++ });
      } else for (let i = 0; i < (op.delete ?? 0); i++) updates.push({ type: "delete", index });
    }
    return updates.length ? { type: "LiveList", node, updates } : null;
  }
  if (!(node instanceof LiveObject) && !(node instanceof LiveMap)) return null;
  const updates: Record<string, { type: "update" | "delete" }> = {};
  for (const [key, change] of e.changes.keys) {
    if (key !== MAP_MARKER) updates[key] = { type: change.action === "delete" ? "delete" : "update" };
  }
  if (Object.keys(updates).length === 0) return null;
  return node instanceof LiveMap
    ? { type: "LiveMap", node, updates }
    : { type: "LiveObject", node, updates };
}

/**
 * Shallow equality for `useStorage` selectors that build new arrays or objects:
 * `useStorage((root) => root.items.filter(...), shallow)`.
 */
export function shallow(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  }
  if (a instanceof Map) {
    if (!(b instanceof Map) || a.size !== b.size) return false;
    for (const [k, v] of a) if (!b.has(k) || !Object.is(v, b.get(k))) return false;
    return true;
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return (
    ka.length === kb.length &&
    ka.every((k) => Object.hasOwn(b, k) && Object.is((a as any)[k], (b as any)[k]))
  );
}
