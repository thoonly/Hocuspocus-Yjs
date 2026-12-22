import { HocuspocusProvider, WebSocketStatus } from "@hocuspocus/provider";
import * as Y from "yjs";
import {
  RULE_VIOLATION_PREFIX,
  STORAGE_ROOT,
  type AuthFailureReason,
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
  type StorageUpdate,
  _observeStorage,
  _setWriteGuard,
  _subscribeNode,
  _storageRoot,
  cloneLson,
} from "./live.ts";
import { type RebindableStore, createYStore } from "./store.ts";
import { decodeSession } from "./token.ts";
import { share } from "./share.ts";

export type RoomStatus =
  /** Opening the socket / authenticating. */
  | "connecting"
  /** Authenticated, still syncing storage. */
  | "connected"
  /** Authenticated and storage is in sync. */
  | "synced"
  | "disconnected"
  /** Was connected, lost the connection, and is trying again. */
  | "reconnecting"
  /** The server (or the auth endpoint) refused us. See `getRefusal()`. */
  | "forbidden";

// Type aliases, not interfaces: these must be assignable to JSON, to be stored.
export type User<P> = {
  /** Unique per tab/connection. The same person in two tabs has two. */
  connectionId: number;
  /** Verified by the server. */
  id: string;
  info: UserInfo;
  presence: P;
  canWrite: boolean;
};
export type Self<P> = User<P> & {
  /** From your access token. A hint for the UI: the server enforces roles itself. */
  roles: string[];
};
export type Other<P> = User<P>;

/** `not-loaded`/`loading` before the first sync; `synchronizing` while writes are unconfirmed. */
export type StorageStatus = "not-loaded" | "loading" | "synchronizing" | "synchronized";

export type RefusalReason = AuthFailureReason | "auth-endpoint";

export interface Refusal {
  reason: RefusalReason;
  message: string;
  /** `room-full` can succeed later (call `reconnect()`); the others need something to change. */
  retryable: boolean;
}

export interface OthersEvent<P> {
  type: "enter" | "leave" | "update" | "reset";
  others: readonly Other<P>[];
}

export interface HistoryState {
  canUndo: boolean;
  canRedo: boolean;
}

/** Undo/redo of this client's own storage writes. */
export interface History {
  undo(): void;
  redo(): void;
  canUndo(): boolean;
  canRedo(): boolean;
  clear(): void;
  /** Until `resume()`, everything written is one undo step. */
  pause(): void;
  resume(): void;
  subscribe(listener: (state: HistoryState) => void): () => void;
}

export interface RoomEvent<E> {
  user: SessionUser;
  /** The sender's connection, as in `others`; -1 if unknown. */
  connectionId: number;
  event: E;
}

export { STORAGE_ROOT };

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
  /** Send presence at most once per this many ms. 0 (default) sends every change at once. */
  throttle?: number;
  /** See `ClientOptions.flushDelay`. */
  flushDelay?: number;
  /** Told when the room is refused, and `null` once it is let in. */
  onRefusal?: (refusal: Refusal | null) => void;
}

type Listener = () => void;

const COMMAND_TIMEOUT_MS = 10_000;
/** Origin of the initial-storage write, which must not be undoable. */
const SEED_ORIGIN = Symbol("initial-storage");
const AUTH_RETRY_MIN_MS = 1_000;
const AUTH_RETRY_MAX_MS = 30_000;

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
  private refusal: Refusal | null = null;
  private wasAuthenticated = false;
  private authRetry: ReturnType<typeof setTimeout> | null = null;
  private authAttempts = 0;
  private undoManager!: Y.UndoManager;
  private pendingPresence: Partial<P> | null = null;
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastStatusKey = "";
  private lastStorageStatus: StorageStatus = "loading";
  private wroteWhileOffline = false;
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
  private readonly storageStatusListeners = new Set<(status: StorageStatus) => void>();
  private readonly othersListeners = new Set<(event: OthersEvent<P>) => void>();
  private readonly refusalListeners = new Set<(refusal: Refusal | null) => void>();
  private readonly historyListeners = new Set<(state: HistoryState) => void>();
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
    _setWriteGuard(
      this.doc,
      () => {
        if (!this.canWrite) throw new ReadOnlyError();
      },
      this,
    );
    _observeStorage(root, () => this.emitStorage());

    // captureTimeout 0: every transaction is its own step unless history is paused.
    this.undoManager = new Y.UndoManager(root, {
      trackedOrigins: new Set([this]),
      captureTimeout: 0,
    });
    const emitHistory = () => this.emitHistory();
    this.undoManager.on("stack-item-added", emitHistory);
    this.undoManager.on("stack-item-popped", emitHistory);
    this.undoManager.on("stack-cleared", emitHistory);
    this.doc.on("update", (_update: Uint8Array, origin: unknown) => {
      if (origin === this && !this.provider.isAuthenticated) this.wroteWhileOffline = true;
    });

    const provider = new HocuspocusProvider({
      url: opts.url,
      name: opts.id,
      document: this.doc,
      flushDelay: opts.flushDelay || false,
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
      } else if (state && this.wroteWhileOffline) {
        // "synced" fires when the server's state arrives, before it has applied the writes we
        // made offline. One more round trip, so "synchronized" means they are confirmed.
        this.wroteWhileOffline = false;
        provider.forceSync();
      }
      this.emitStorageStatus();
      this.emitStatus();
    });
    provider.on("authenticated", () => {
      this.authError = null;
      this.authAttempts = 0;
      this.wasAuthenticated = true;
      this.clearAuthRetry();
      this.rebuildPresence(); // canWrite is now known
      this.emitStatus();
      this.setRefusal(null);
    });
    provider.on("authenticationFailed", ({ reason }: { reason: string }) => {
      this.handleRefusal(reason);
    });
    provider.on("unsyncedChanges", () => this.emitStorageStatus());
    provider.on("stateless", ({ payload }: { payload: string }) => this.handleStateless(payload));
    provider.on("close", ({ event }: { event: { code: number; reason: string } }) => {
      // Sent but not confirmed: after reconnecting these need the same care as offline writes.
      if (this.hasSynced && provider.hasUnsyncedChanges) this.wroteWhileOffline = true;
      // Only the reason text reaches us (not the server's numeric code).
      if (!event.reason?.startsWith(RULE_VIOLATION_PREFIX)) return;
      const reason = event.reason.slice(RULE_VIOLATION_PREFIX.length) || "Rejected by the server's rules";
      // Deferred: we are inside the old provider's own event dispatch.
      setTimeout(() => this.reset(reason), 0);
    });
  }

  private handleRefusal(serverReason: string) {
    const reason: RefusalReason = this.tokenError
      ? "auth-endpoint"
      : (serverReason as AuthFailureReason);
    const message = this.tokenError ?? serverReason;
    // A failing auth endpoint or an expired token usually fixes itself, so the room retries
    // on its own and is not "forbidden". A full room is the app's call: see `reconnect()`.
    if (reason === "auth-endpoint" || reason === "token-expired") {
      const delay = Math.min(AUTH_RETRY_MAX_MS, AUTH_RETRY_MIN_MS * 2 ** this.authAttempts++);
      this.clearAuthRetry();
      this.authRetry = setTimeout(() => this.reconnect(), delay);
    }
    if (reason !== "token-expired") {
      this.authError = message;
      this.setRefusal({ reason, message, retryable: reason === "room-full" || reason === "auth-endpoint" });
    }
    this.emitStatus();
  }

  private clearAuthRetry() {
    if (this.authRetry) clearTimeout(this.authRetry);
    this.authRetry = null;
  }

  private setRefusal(refusal: Refusal | null) {
    if (this.destroyed || (!refusal && !this.refusal)) return;
    this.refusal = refusal;
    this.refusalListeners.forEach((l) => l(refusal));
    this.opts.onRefusal?.(refusal);
  }

  getRefusal = (): Refusal | null => this.refusal;
  subscribeRefusal = (listener: (refusal: Refusal | null) => void) =>
    subscribe(this.refusalListeners, listener);

  /** Ask to be let in again, after a refusal or without waiting for the next retry. */
  reconnect = () => {
    if (this.destroyed) return;
    this.clearAuthRetry();
    this.authError = null;
    const socket = this.provider.configuration.websocketProvider;
    if (socket.status === WebSocketStatus.Connected && !this.provider.isAuthenticated) {
      void this.provider.authenticate();
    } else {
      // Also restarts the sync on a healthy socket.
      socket.disconnect();
      void socket.connect();
    }
    this.emitStatus();
  };

  private get awareness() {
    return this.provider.awareness!;
  }

  // ---------------------------------------------------------------- status

  getStatus = (): RoomStatus => {
    if (this.authError) return "forbidden";
    const ws = this.provider.configuration.websocketProvider.status;
    if (ws === WebSocketStatus.Connected && this.provider.isAuthenticated) {
      return this.provider.isSynced ? "synced" : "connected";
    }
    if (this.wasAuthenticated) return "reconnecting";
    return ws === WebSocketStatus.Disconnected ? "disconnected" : "connecting";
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
    const key = `${this.getStatus()} ${this.canWrite} ${this.hasSynced}`;
    if (key === this.lastStatusKey) return;
    this.lastStatusKey = key;
    this.statusListeners.forEach((l) => l());
  }

  getStorageStatus = (): StorageStatus => {
    if (!this.hasSynced) return this.authError ? "not-loaded" : "loading";
    return this.wroteWhileOffline || this.provider.hasUnsyncedChanges
      ? "synchronizing"
      : "synchronized";
  };

  subscribeStorageStatus = (listener: (status: StorageStatus) => void) =>
    subscribe(this.storageStatusListeners, listener);

  /** Resolves once every write made so far is confirmed by the server, or the room is closed. */
  whenStorageSynchronized = (): Promise<void> =>
    new Promise((resolve) => {
      if (this.destroyed || this.getStorageStatus() === "synchronized") return resolve();
      const off = this.subscribeStorageStatus((status) => {
        if (status !== "synchronized") return;
        off();
        resolve();
      });
      this.closeWaiters.add(resolve);
    });
  private readonly closeWaiters = new Set<() => void>();

  private emitStorageStatus() {
    if (this.destroyed) return;
    const status = this.getStorageStatus();
    if (status === this.lastStorageStatus) return;
    this.lastStorageStatus = status;
    this.storageStatusListeners.forEach((l) => l(status));
  }

  // -------------------------------------------------------------- presence

  getSelf = (): Self<P> | null => this.selfSnapshot;
  getOthers = (): Other<P>[] => this.othersSnapshot;
  /** Own presence; available before the token round trip finishes (unlike `getSelf`). */
  getMyPresence = (): P => {
    const sent = (this.awareness.getLocalState()?.presence ?? this.startPresence) as P;
    if (!this.pendingPresence) return sent;
    return (this.mergedPresence ??= { ...sent, ...this.pendingPresence });
  };
  private mergedPresence: P | null = null;
  subscribePresence = (listener: Listener) => subscribe(this.presenceListeners, listener);
  /** Changes to who else is here, or to their presence. Your own changes don't call this. */
  subscribeOthers = (listener: (event: OthersEvent<P>) => void) =>
    subscribe(this.othersListeners, listener);

  updatePresence = (patch: Partial<P>) => {
    if (this.destroyed) return;
    this.pendingPresence = { ...this.pendingPresence, ...patch };
    this.mergedPresence = null;
    if (!this.opts.throttle) return this.flushPresence();
    // Send at once when idle, then at most once per interval. A timer, not
    // requestAnimationFrame, which pauses in background tabs.
    if (this.presenceTimer) return;
    this.flushPresence();
    const tick = () => {
      this.presenceTimer = null;
      if (!this.pendingPresence) return;
      this.flushPresence();
      this.presenceTimer = setTimeout(tick, this.opts.throttle);
    };
    this.presenceTimer = setTimeout(tick, this.opts.throttle);
  };

  private flushPresence() {
    const patch = this.pendingPresence;
    if (!patch) return;
    this.pendingPresence = null;
    this.mergedPresence = null;
    const current = (this.awareness.getLocalState()?.presence ?? {}) as P;
    this.awareness.setLocalStateField("presence", { ...current, ...patch });
  }

  private readonly otherCache = new Map<number, { state: object; other: Other<P> }>();

  private rebuildPresence() {
    if (this.destroyed) return;
    const me = this.awareness.clientID;

    const others: Other<P>[] = [];
    const seen = new Set<number>();
    let entered = false;
    let changed = false;
    this.awareness.getStates().forEach((state, clientId) => {
      const user = state.user as (SessionUser & { canWrite?: boolean }) | undefined;
      // States without a server-stamped user are not (yet) trustworthy: skip.
      if (clientId === me || typeof user?.id !== "string") return;
      seen.add(clientId);
      const cached = this.otherCache.get(clientId);
      if (cached?.state === state) return void others.push(cached.other);
      // Awareness decodes a whole new object on every update. Keep the old references for
      // whatever did not change, so consumers can compare by identity.
      const next = share(cached?.other, {
        connectionId: clientId,
        id: user.id,
        info: { name: user.name, color: user.color, ...(user.avatar ? { avatar: user.avatar } : {}) },
        presence: (state.presence ?? {}) as P,
        canWrite: user.canWrite === true,
      });
      this.otherCache.set(clientId, { state, other: next });
      others.push(next);
      if (!cached) entered = true;
      else if (next !== cached.other) changed = true;
    });
    let left = false;
    for (const clientId of this.otherCache.keys()) {
      if (seen.has(clientId)) continue;
      this.otherCache.delete(clientId);
      left = true;
    }
    others.sort((a, b) => a.connectionId - b.connectionId);
    if (entered || left || changed) this.othersSnapshot = others;

    this.selfSnapshot = this.session && {
      connectionId: me,
      id: this.session.id,
      info: {
        name: this.session.name,
        color: this.session.color,
        ...(this.session.avatar ? { avatar: this.session.avatar } : {}),
      },
      presence: this.getMyPresence(),
      canWrite: this.canWrite,
      roles: this.session.roles,
    };

    this.presenceListeners.forEach((l) => l());
    if (entered) this.emitOthers("enter");
    if (left) this.emitOthers("leave");
    if (changed && !entered && !left) this.emitOthers("update");
  }

  private emitOthers(type: OthersEvent<P>["type"]) {
    const event = { type, others: this.othersSnapshot };
    this.othersListeners.forEach((l) => l(event));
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
   * Told which keys of which Live nodes changed, once per transaction, for your own writes
   * and everyone else's. `isDeep` includes everything inside `node`.
   */
  subscribe = (
    node: Parameters<typeof _subscribeNode>[0],
    listener: (updates: StorageUpdate[]) => void,
    options: { isDeep?: boolean } = {},
  ): (() => void) => _subscribeNode(node, listener, options.isDeep === true);

  /** Make several storage writes one transaction: one notification, one undo step. */
  batch = <R>(fn: () => R): R => this.doc.transact(fn, this) as R;

  readonly history: History = {
    undo: () => {
      if (!this.canWrite) throw new ReadOnlyError();
      this.undoManager.undo();
    },
    redo: () => {
      if (!this.canWrite) throw new ReadOnlyError();
      this.undoManager.redo();
    },
    canUndo: () => this.undoManager.canUndo(),
    canRedo: () => this.undoManager.canRedo(),
    clear: () => this.undoManager.clear(),
    pause: () => {
      this.undoManager.stopCapturing();
      this.undoManager.captureTimeout = Number.MAX_SAFE_INTEGER;
    },
    resume: () => {
      this.undoManager.captureTimeout = 0;
      this.undoManager.stopCapturing();
    },
    subscribe: (listener) => subscribe(this.historyListeners, listener),
  };

  private emitHistory() {
    const state = { canUndo: this.undoManager.canUndo(), canRedo: this.undoManager.canRedo() };
    this.historyListeners.forEach((l) => l(state));
  }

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
    }, SEED_ORIGIN);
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
      const e: RoomEvent<E> = {
        user: frame.from,
        connectionId: frame.connectionId,
        event: frame.event as E,
      };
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
    this.wroteWhileOffline = false;
    this.otherCache.clear();
    this.othersSnapshot = [];
    this.emitOthers("reset");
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
    this.clearAuthRetry();
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    this.closeWaiters.forEach((resolve) => resolve());
    this.closeWaiters.clear();
    this.undoManager.destroy();
    this.provider.destroy();
    this.doc.destroy();
    this.statusListeners.clear();
    this.presenceListeners.clear();
    this.resetListeners.clear();
    this.storageListeners.clear();
    this.rejectionListeners.clear();
    this.eventListeners.clear();
    this.storageStatusListeners.clear();
    this.othersListeners.clear();
    this.refusalListeners.clear();
    this.historyListeners.clear();
    this.stores.clear();
  }
}

function subscribe<L>(set: Set<L>, listener: L): () => void {
  set.add(listener);
  return () => void set.delete(listener);
}
