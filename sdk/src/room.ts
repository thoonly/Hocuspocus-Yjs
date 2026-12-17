import { HocuspocusProvider, WebSocketStatus } from "@hocuspocus/provider";
import * as Y from "yjs";
import {
  RULE_VIOLATION_PREFIX,
  type CommandFrameIn,
  type CommandFrameOut,
  type EventFrameIn,
  type EventFrameOut,
  type Json,
  type JsonObject,
  type SessionUser,
  type TokenSession,
  type UserInfo,
} from "./protocol.ts";
import {
  type LiveObject,
  type LsonObject,
  type ToImmutable,
  _observeStorage,
  _setWriteGuard,
  _storageRoot,
  cloneLson,
} from "./live.ts";
import { type RebindableStore, createYStore } from "./store.ts";
import { decodeSession } from "./token.ts";

export type RoomStatus =
  /** Opening the socket / authenticating. */
  | "connecting"
  /** Authenticated, still syncing storage. */
  | "connected"
  /** Authenticated and storage is in sync. */
  | "synced"
  | "disconnected"
  /** The server (or the auth endpoint) refused us. See `getAuthError()`. */
  | "forbidden";

export interface User<P> {
  /** Unique per tab/connection. The same person in two tabs has two. */
  connectionId: number;
  /** Verified by the server. */
  id: string;
  info: UserInfo;
  presence: P;
  canWrite: boolean;
}
export interface Self<P> extends User<P> {
  /** From your access token. A hint for the UI: the server enforces roles itself. */
  roles: string[];
}
export type Other<P> = User<P>;

export interface RoomEvent<E> {
  user: SessionUser;
  event: E;
}

/** Name of the top-level Y.Map that holds the LiveObject storage root. */
export const STORAGE_ROOT = "storage";

export interface MutationContext<P, S extends LsonObject = LsonObject> {
  /** The storage root (Liveblocks-style). Throws if storage has not loaded yet. */
  storage: LiveObject<S>;
  doc: Y.Doc;
  getArray<T = unknown>(name: string): Y.Array<T>;
  getMap<T = unknown>(name: string): Y.Map<T>;
  self: Self<P> | null;
  setMyPresence(patch: Partial<P>): void;
}

export class ReadOnlyError extends Error {
  constructor() {
    super("This room is read-only for the current user.");
    this.name = "ReadOnlyError";
  }
}

/** A server-side command was refused or could not be delivered. */
export class CommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandError";
  }
}

export interface RoomOptions<P, S extends LsonObject = LsonObject> {
  id: string;
  url: string;
  auth: (room: string) => Promise<{ token: string }>;
  initialPresence: P;
  /**
   * Keys missing from storage after the first sync are set to these values (by a
   * user who can write). Existing keys are never overwritten. A function is called
   * each time; an object is deep-cloned each time.
   */
  initialStorage?: S | (() => S);
  WebSocketPolyfill?: unknown;
}

type Listener = () => void;

const COMMAND_TIMEOUT_MS = 10_000;

export class Room<
  P extends JsonObject = JsonObject,
  S extends LsonObject = LsonObject,
  E extends Json = Json,
> {
  readonly id: string;
  /**
   * Escape hatch: the raw Yjs document (use for Tiptap, Monaco, etc.).
   * REPLACED when the room resets after a rule violation (see `subscribeReset`).
   * React users get a remount of the `<RoomProvider>` subtree, so reading
   * `room.doc` during render is always current.
   */
  doc!: Y.Doc;
  /** Escape hatch: the raw Hocuspocus provider (its `awareness` is the presence channel). Replaced on reset. */
  provider!: HocuspocusProvider;

  private readonly opts: RoomOptions<P, S>;
  private storageRoot!: LiveObject<S>;
  private startPresence: P;
  private session: TokenSession | null = null;
  private authError: string | null = null;
  private tokenError: string | null = null;
  private hasSynced = false;
  private destroyed = false;
  private generation = 0;
  private commandSeq = 0;

  private selfSnapshot: Self<P> | null = null;
  private othersSnapshot: Other<P>[] = [];

  private readonly statusListeners = new Set<Listener>();
  private readonly presenceListeners = new Set<Listener>();
  private readonly resetListeners = new Set<Listener>();
  private readonly storageListeners = new Set<Listener>();
  private readonly rejectionListeners = new Set<(e: { reason: string }) => void>();
  private readonly eventListeners = new Set<(e: RoomEvent<E>) => void>();
  private readonly stores = new Map<string, RebindableStore<any>>();
  private readonly pendingCommands = new Map<
    string,
    { resolve: () => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(opts: RoomOptions<P, S>) {
    this.opts = opts;
    this.id = opts.id;
    this.startPresence = opts.initialPresence;
    this.connect();
  }

  /** Create a fresh Y.Doc + provider. Used at startup and after a reset. */
  private connect() {
    this.doc = new Y.Doc();
    const opts = this.opts;

    const root = this.doc.getMap<unknown>(STORAGE_ROOT);
    this.storageRoot = _storageRoot<S>(root);
    // Writes through Live structures (even outside `mutate`) are refused for viewers.
    _setWriteGuard(this.doc, () => {
      if (!this.canWrite) throw new ReadOnlyError();
    });
    _observeStorage(root, () => this.emitStorage());

    const provider = new HocuspocusProvider({
      url: opts.url,
      name: opts.id,
      document: this.doc,
      // Called on every (re)connect, so tokens are always fresh.
      token: async () => {
        let token: string;
        try {
          ({ token } = await opts.auth(opts.id));
          this.session = decodeSession(token);
          this.tokenError = null;
        } catch (err) {
          // The provider wraps this in "Failed to get token during sendToken()…";
          // keep the original message so apps can show it.
          this.tokenError = err instanceof Error ? err.message : String(err);
          throw err;
        }
        this.awareness.setLocalStateField("user", this.session);
        this.rebuildPresence();
        return token;
      },
      ...(opts.WebSocketPolyfill ? { WebSocketPolyfill: opts.WebSocketPolyfill as any } : {}),
    });
    this.provider = provider;

    const awareness = provider.awareness!;
    awareness.setLocalStateField("presence", this.startPresence);
    if (this.session) awareness.setLocalStateField("user", this.session);
    awareness.on("change", () => this.rebuildPresence());

    provider.on("status", () => this.emitStatus());
    provider.on("synced", ({ state }: { state: boolean }) => {
      if (state && !this.hasSynced) {
        this.hasSynced = true;
        this.initStorage();
        this.emitStorage();
      }
      this.emitStatus();
    });
    provider.on("authenticated", () => {
      this.authError = null;
      this.rebuildPresence(); // canWrite is now known
      this.emitStatus();
    });
    provider.on("authenticationFailed", ({ reason }: { reason: string }) => {
      this.authError = this.tokenError ?? reason;
      this.emitStatus();
    });
    provider.on("stateless", ({ payload }: { payload: string }) => this.handleStateless(payload));
    provider.on("close", ({ event }: { event: { code: number; reason: string } }) => {
      // Only the reason text reaches us (not the server's numeric code).
      if (!event.reason?.startsWith(RULE_VIOLATION_PREFIX)) return;
      const reason = event.reason.slice(RULE_VIOLATION_PREFIX.length) || "Rejected by the server's rules";
      // Deferred: we are inside the old provider's own event dispatch.
      setTimeout(() => this.reset(reason), 0);
    });
  }

  private get awareness() {
    return this.provider.awareness!;
  }

  // ---------------------------------------------------------------- status

  getStatus = (): RoomStatus => {
    if (this.authError) return "forbidden";
    const ws = this.provider.configuration.websocketProvider.status;
    if (ws === WebSocketStatus.Disconnected) return "disconnected";
    if (ws === WebSocketStatus.Connecting || !this.provider.isAuthenticated) {
      return "connecting";
    }
    return this.provider.isSynced ? "synced" : "connected";
  };

  /** Reason given by the server/auth endpoint when status is "forbidden". */
  getAuthError = (): string | null => this.authError;

  subscribeStatus = (listener: Listener) => subscribe(this.statusListeners, listener);

  /** True once the room has synced at least once (stays true across reconnects, false again after a reset). */
  isStorageReady = (): boolean => this.hasSynced;

  /** False for viewers (`room:read`). Unknown (false) until authenticated. */
  get canWrite(): boolean {
    return this.provider.authorizedScope === "read-write";
  }

  private emitStatus() {
    if (this.destroyed) return;
    this.statusListeners.forEach((l) => l());
  }

  // -------------------------------------------------------------- presence

  getSelf = (): Self<P> | null => this.selfSnapshot;
  getOthers = (): Other<P>[] => this.othersSnapshot;
  /** Own presence; available before the token round trip finishes (unlike `getSelf`). */
  getMyPresence = (): P => (this.awareness.getLocalState()?.presence ?? this.startPresence) as P;
  subscribePresence = (listener: Listener) => subscribe(this.presenceListeners, listener);

  updatePresence = (patch: Partial<P>) => {
    if (this.destroyed) return;
    const current = (this.awareness.getLocalState()?.presence ?? {}) as P;
    this.awareness.setLocalStateField("presence", { ...current, ...patch });
  };

  private rebuildPresence() {
    if (this.destroyed) return;
    const me = this.awareness.clientID;

    const others: Other<P>[] = [];
    this.awareness.getStates().forEach((state, clientId) => {
      const user = state.user as (SessionUser & { canWrite?: boolean }) | undefined;
      // States without a server-stamped user are not (yet) trustworthy: skip.
      if (clientId === me || typeof user?.id !== "string") return;
      others.push({
        connectionId: clientId,
        id: user.id,
        info: { name: user.name, color: user.color },
        presence: (state.presence ?? {}) as P,
        canWrite: user.canWrite === true,
      });
    });
    others.sort((a, b) => a.connectionId - b.connectionId);
    this.othersSnapshot = others;

    this.selfSnapshot = this.session && {
      connectionId: me,
      id: this.session.id,
      info: { name: this.session.name, color: this.session.color },
      presence: this.getMyPresence(),
      canWrite: this.canWrite,
      roles: this.session.roles,
    };

    this.presenceListeners.forEach((l) => l());
  }

  // --------------------------------------------------------------- storage

  getArrayStore<T>(name: string): RebindableStore<T[]> {
    return this.store(`array:${name}`, () => this.doc.getArray(name));
  }

  getMapStore<T>(name: string): RebindableStore<Record<string, T>> {
    return this.store(`map:${name}`, () => this.doc.getMap(name));
  }

  private store<T>(key: string, type: () => Y.AbstractType<any>): RebindableStore<T> {
    let store = this.stores.get(key);
    if (!store) this.stores.set(key, (store = createYStore<T>(type)));
    return store;
  }

  /**
   * Run `fn` as a single Yjs transaction (one undo step, one network message).
   * Throws `ReadOnlyError` for viewers: the server would reject the change and
   * the local copy would silently diverge, so we refuse it up front.
   *
   * The server may still reject the change if it breaks the room's rules
   * (see `subscribeRejections`); the room then resets to the server's state.
   */
  mutate<R>(fn: (ctx: MutationContext<P, S>) => R): R {
    if (!this.canWrite) throw new ReadOnlyError();
    const room = this;
    return this.doc.transact(
      () =>
        fn({
          get storage() {
            return room.requireStorage();
          },
          doc: this.doc,
          getArray: (name) => this.doc.getArray(name),
          getMap: (name) => this.doc.getMap(name),
          self: this.selfSnapshot,
          setMyPresence: this.updatePresence,
        }),
      this,
    ) as R;
  }

  // ------------------------------------------------------ Live storage

  /**
   * Immutable snapshot of the whole storage tree, or `null` until the first sync.
   * The same object is returned until something changes, and unchanged subtrees
   * keep their identity across changes (good for React memoisation).
   */
  getStorageSnapshot = (): ToImmutable<LiveObject<S>> | null =>
    this.hasSynced ? this.storageRoot.toImmutable() : null;

  subscribeStorage = (listener: Listener) => subscribe(this.storageListeners, listener);

  /** The storage root once loaded. Replaced after a reset (see `subscribeReset`). */
  getStorage = (): Promise<{ root: LiveObject<S> }> =>
    new Promise((resolve) => {
      if (this.hasSynced) return resolve({ root: this.storageRoot });
      const off = this.subscribeStorage(() => {
        if (!this.hasSynced) return;
        off();
        resolve({ root: this.storageRoot });
      });
    });

  private requireStorage(): LiveObject<S> {
    // Writing before the first sync could replace whole subtrees that already
    // exist on the server (last writer wins on the same key), so refuse it.
    if (!this.hasSynced) throw new Error("Storage has not loaded yet");
    return this.storageRoot;
  }

  private initStorage() {
    const init = this.opts.initialStorage;
    if (!init || !this.canWrite) return;
    const values =
      typeof init === "function"
        ? init()
        : (Object.fromEntries(
            Object.entries(init).map(([k, v]) => [k, v === undefined ? v : cloneLson(v)]),
          ) as S);
    const root = this.storageRoot as LiveObject<LsonObject>;
    const missing = Object.entries(values).filter(([k, v]) => v !== undefined && root.get(k) === undefined);
    if (missing.length === 0) return;
    this.doc.transact(() => {
      for (const [k, v] of missing) root.set(k, v);
    }, this);
  }

  private emitStorage() {
    if (this.destroyed) return;
    this.storageListeners.forEach((l) => l());
  }

  // -------------------------------------------------------------- commands

  /**
   * Ask the server to run a named action (for example `"approve"`). Resolves when
   * it succeeded; rejects with `CommandError` (message from the server) when it was
   * refused. The resulting change arrives through normal storage sync.
   */
  runCommand = (name: string, args: Json = {}): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const status = this.getStatus();
      if (status !== "connected" && status !== "synced") {
        return reject(new CommandError("Not connected"));
      }
      const id = String(++this.commandSeq);
      const timer = setTimeout(() => {
        this.pendingCommands.delete(id);
        reject(new CommandError("The server did not answer in time"));
      }, COMMAND_TIMEOUT_MS);
      this.pendingCommands.set(id, { resolve, reject, timer });

      const frame: CommandFrameIn = { t: "command", id, name, args };
      this.provider.sendStateless(JSON.stringify(frame));
    });

  private failPendingCommands(message: string) {
    for (const pending of this.pendingCommands.values()) {
      clearTimeout(pending.timer);
      pending.reject(new CommandError(message));
    }
    this.pendingCommands.clear();
  }

  // ------------------------------------------------------------- broadcast

  /** Fire-and-forget event to everyone else in the room. Dropped while offline. */
  broadcastEvent = (event: E) => {
    const status = this.getStatus();
    if (status !== "connected" && status !== "synced") return;
    const frame: EventFrameIn = { t: "event", event };
    this.provider.sendStateless(JSON.stringify(frame));
  };

  subscribeEvents = (listener: (e: RoomEvent<E>) => void) => subscribe(this.eventListeners, listener);

  private handleStateless(payload: string) {
    let frame: EventFrameOut | CommandFrameOut;
    try {
      frame = JSON.parse(payload);
    } catch {
      return;
    }
    if (frame?.t === "event") {
      const e: RoomEvent<E> = { user: frame.from, event: frame.event as E };
      this.eventListeners.forEach((l) => l(e));
    } else if (frame?.t === "command-result") {
      const pending = this.pendingCommands.get(frame.id);
      if (!pending) return;
      this.pendingCommands.delete(frame.id);
      clearTimeout(pending.timer);
      if (frame.ok) pending.resolve();
      else pending.reject(new CommandError(frame.error ?? "Command failed"));
    }
  }

  // ----------------------------------------------------- rule violations

  /**
   * Called when the server rejected one of our updates because it broke the
   * room's rules. By then the local document already contains the rejected
   * change, and Yjs cannot remove it, so the room resets: fresh document, fresh
   * connection, server state. Everything not yet sent in that update is lost.
   */
  subscribeRejections = (listener: (e: { reason: string }) => void) =>
    subscribe(this.rejectionListeners, listener);

  /** Bumped on every reset. */
  getGeneration = () => this.generation;
  subscribeReset = (listener: Listener) => subscribe(this.resetListeners, listener);

  private reset(reason: string) {
    if (this.destroyed) return;
    this.startPresence = this.getMyPresence();
    this.failPendingCommands("The room was reset");

    this.provider.destroy();
    this.doc.destroy();
    this.hasSynced = false;
    this.authError = null;
    this.generation++;

    this.connect();
    this.stores.forEach((s) => s.rebind());
    this.rebuildPresence();
    this.emitStatus();
    this.emitStorage();
    this.resetListeners.forEach((l) => l());
    this.rejectionListeners.forEach((l) => l({ reason }));
  }

  // ------------------------------------------------------------- lifecycle

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.failPendingCommands("The room was closed");
    this.provider.destroy();
    this.doc.destroy();
    this.statusListeners.clear();
    this.presenceListeners.clear();
    this.resetListeners.clear();
    this.storageListeners.clear();
    this.rejectionListeners.clear();
    this.eventListeners.clear();
    this.stores.clear();
  }
}

function subscribe<L>(set: Set<L>, listener: L): () => void {
  set.add(listener);
  return () => void set.delete(listener);
}
