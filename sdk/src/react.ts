import { HocuspocusRoomContext } from "@hocuspocus/provider-react";
import {
  Fragment,
  type ReactNode,
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Client } from "./client.ts";
import type { LiveObject, LsonObject, ToImmutable } from "./live.ts";
import type { Json, JsonObject } from "./protocol.ts";
import type {
  MutationContext,
  Other,
  Room,
  RoomEvent,
  RoomStatus,
  Self,
  StorageStatus,
} from "./room.ts";

export interface RoomProviderProps<P, S extends LsonObject = LsonObject> {
  id: string;
  /** Read once when the room is entered. */
  initialPresence: P;
  /**
   * Keys missing from storage after the first sync get these values. Existing keys
   * are never overwritten. Prefer a function: `initialStorage={() => ({ ... })}`.
   */
  initialStorage?: S | (() => S);
  /** Rendered until the room object exists (one tick). */
  fallback?: ReactNode;
  children?: ReactNode;
}

/**
 * Same shape as Liveblocks' `createRoomContext`: call it once with your
 * client and export the hooks.
 *
 *   export const { RoomProvider, useOthers, ... } = createRoomContext<Presence, Storage, Events>(client);
 */
export function createRoomContext<
  P extends JsonObject = JsonObject,
  S extends LsonObject = LsonObject,
  E extends Json = Json,
>(client: Client) {
  type R = Room<P, S, E>;
  type Root = ToImmutable<LiveObject<S>>;
  const RoomContext = createContext<R | null>(null);

  function RoomProvider({
    id,
    initialPresence,
    initialStorage,
    fallback = null,
    children,
  }: RoomProviderProps<P, S>) {
    const [room, setRoom] = useState<R | null>(null);
    const presenceRef = useRef(initialPresence);
    presenceRef.current = initialPresence;
    const storageRef = useRef(initialStorage);
    storageRef.current = initialStorage;

    useEffect(() => {
      const entered = client.enterRoom<P, S, E>(id, {
        initialPresence: presenceRef.current,
        initialStorage: storageRef.current,
      });
      setRoom(entered.room);
      return () => {
        entered.leave();
        setRoom(null);
      };
    }, [id]);

    // After a rule violation the room swaps its Y.Doc. Remounting the subtree makes
    // everything bound to the old document (editors, subscriptions) start over cleanly.
    const generation = useSyncExternalStore(
      room ? room.subscribeReset : noopSubscribe,
      room ? room.getGeneration : zero,
    );

    // Publish our provider through @hocuspocus/provider-react's own context, so its
    // hooks (useHocuspocusProvider, useHocuspocusSyncStatus, ...) and anything built
    // on them work inside <RoomProvider>. The room keeps owning the provider (auth,
    // rule-violation resets, commands); a reset swaps it, so recompute per generation.
    // biome-ignore lint/correctness/useExhaustiveDependencies: generation marks a provider swap
    const hocuspocusRoom = useMemo(() => (room ? { provider: room.provider } : null), [room, generation]);

    if (!room) return fallback;
    return createElement(
      RoomContext.Provider,
      { value: room },
      createElement(
        HocuspocusRoomContext.Provider,
        { value: hocuspocusRoom },
        createElement(Fragment, { key: generation }, children),
      ),
    );
  }

  function useRoom(): R {
    const room = useContext(RoomContext);
    if (!room) throw new Error("Room hooks must be used inside <RoomProvider>");
    return room;
  }

  /** "connecting" | "connected" | "synced" | "disconnected" | "forbidden" */
  function useStatus(): RoomStatus {
    const room = useRoom();
    return useSyncExternalStore(room.subscribeStatus, room.getStatus);
  }

  function useSelf(): Self<P> | null;
  function useSelf<T>(selector: (me: Self<P>) => T, isEqual?: (a: T, b: T) => boolean): T | null;
  function useSelf<T>(selector?: (me: Self<P>) => T, isEqual?: (a: T, b: T) => boolean) {
    return useSelected(useRoom(), selector, isEqual);
  }

  function useSelected<T>(
    room: R,
    selector?: (me: Self<P>) => T,
    isEqual: (a: T, b: T) => boolean = Object.is,
  ): Self<P> | T | null {
    const cache = useRef<{ self: Self<P> | null; value: Self<P> | T | null } | null>(null);
    const getSnapshot = () => {
      const self = room.getSelf();
      const last = cache.current;
      const next = self === null ? null : selector ? selector(self) : self;
      const value =
        last && selector && last.value !== null && next !== null && isEqual(last.value as T, next as T)
          ? last.value
          : next;
      cache.current = { self, value };
      return value;
    };
    return useSyncExternalStore(room.subscribePresence, getSnapshot, getSnapshot);
  }

  /**
   * `useSelf` that suspends until the room has let us in, so it never returns `null`.
   * Needs a `<Suspense>` boundary above.
   */
  const connections = new WeakMap<R, Promise<void>>();
  const admitted = (room: R) =>
    room.getSelf() !== null && room.getStatus() !== "connecting" && room.getStatus() !== "forbidden";

  function useSuspenseSelf(): Self<P>;
  function useSuspenseSelf<T>(selector: (me: Self<P>) => T, isEqual?: (a: T, b: T) => boolean): T;
  function useSuspenseSelf<T>(selector?: (me: Self<P>) => T, isEqual?: (a: T, b: T) => boolean) {
    const room = useRoom();
    if (room.getSelf() === null) {
      let pending = connections.get(room);
      if (!pending) {
        pending = new Promise<void>((resolve) => {
          const off = room.subscribeStatus(() => {
            if (!admitted(room)) return;
            off();
            connections.delete(room);
            resolve();
          });
        });
        connections.set(room, pending);
      }
      throw pending;
    }
    return useSelected(room, selector, isEqual) as Self<P> | T;
  }

  function useClient(): Client {
    return client;
  }

  /** Whether this client's storage writes are confirmed. */
  function useSyncStatus(options: { smooth?: boolean } = {}): SyncState {
    const status: SyncState =
      useStorageStatus() === "synchronizing" ? "synchronizing" : "synchronized";
    const [settled, setSettled] = useState(status);
    useEffect(() => {
      // smooth: report "synchronized" only once nothing new has been written for a moment
      const timer = setTimeout(() => setSettled(status), status === "synchronizing" ? 0 : SMOOTH_MS);
      return () => clearTimeout(timer);
    }, [status]);
    if (!options.smooth) return status;
    return status === "synchronizing" ? status : settled;
  }

  function useStorageStatus(): StorageStatus {
    const room = useRoom();
    return useSyncExternalStore(room.subscribeStorageStatus, room.getStorageStatus);
  }

  function useOthers(): readonly Other<P>[] {
    const room = useRoom();
    return useSyncExternalStore(room.subscribePresence, room.getOthers);
  }

  function useUpdateMyPresence(): (patch: Partial<P>) => void {
    return useRoom().updatePresence;
  }

  function useMyPresence(): [P, (patch: Partial<P>) => void] {
    const room = useRoom();
    const presence = useSyncExternalStore(
      room.subscribePresence,
      room.getMyPresence,
    );
    return [presence, room.updatePresence];
  }

  /** Top-level `Y.Array` named `name` as plain JSON. `null` until the room has synced. */
  function useStorageArray<T = unknown>(name: string): T[] | null {
    const room = useRoom();
    const store = room.getArrayStore<T>(name);
    const ready = useSyncExternalStore(room.subscribeStatus, room.isStorageReady);
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
    return ready ? snapshot : null;
  }

  /** Top-level `Y.Map` named `name` as a plain object. `null` until the room has synced. */
  function useStorageMap<T = unknown>(name: string): Record<string, T> | null {
    const room = useRoom();
    const store = room.getMapStore<T>(name);
    const ready = useSyncExternalStore(room.subscribeStatus, room.isStorageReady);
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
    return ready ? snapshot : null;
  }

  /**
   * Liveblocks-style: select from an immutable snapshot of storage. `null` until
   * storage has loaded. Re-renders only when the selected value changes
   * (`Object.is`, or pass `shallow` for selectors that build new arrays/objects).
   *
   *   const title = useStorage((root) => root.settings.title);
   */
  function useStorage<T>(
    selector: (root: Root) => T,
    isEqual: (a: T, b: T) => boolean = Object.is,
  ): T | null {
    const room = useRoom();
    const cache = useRef<{ root: Root | null; selector: unknown; value: T | null } | null>(null);
    const getSnapshot = (): T | null => {
      const root = room.getStorageSnapshot();
      const last = cache.current;
      if (last && last.root === root && last.selector === selector) return last.value;
      const next = root === null ? null : selector(root);
      const value =
        last && last.value !== null && next !== null && isEqual(last.value, next) ? last.value : next;
      cache.current = { root, selector, value };
      return value;
    };
    return useSyncExternalStore(room.subscribeStorage, getSnapshot, getSnapshot);
  }

  /**
   * Returns a function that runs `callback` as one Yjs transaction.
   * `ctx.storage` is the LiveObject storage root.
   * Throws `ReadOnlyError` when the user only has `room:read`.
   */
  function useMutation<A extends unknown[], Ret>(
    callback: (ctx: MutationContext<P, S>, ...args: A) => Ret,
    deps: readonly unknown[],
  ): (...args: A) => Ret {
    const room = useRoom();
    // `deps` is caller-provided, like React's own useCallback.
    return useCallback(
      (...args: A) => room.mutate((ctx) => callback(ctx, ...args)),
      [room, ...deps],
    );
  }

  function useBroadcastEvent(): (event: E) => void {
    return useRoom().broadcastEvent;
  }

  /**
   * Returns a function that asks the server to run a named action, e.g.
   * `command("approve", { id })`. The promise rejects with `CommandError`
   * (message from the server) when the server refuses.
   */
  function useCommand(): (name: string, args?: Json) => Promise<void> {
    return useRoom().runCommand;
  }

  /**
   * Called when the server rejected one of your changes for breaking the room's
   * rules. The room has already reset to the server's state; use this to tell the user.
   */
  function useRejectionListener(listener: (e: { reason: string }) => void): void {
    const room = useRoom();
    const ref = useRef(listener);
    ref.current = listener;
    useEffect(() => room.subscribeRejections((e) => ref.current(e)), [room]);
  }

  /** Events sent by *other* users (never your own). */
  function useEventListener(listener: (e: RoomEvent<E>) => void): void {
    const room = useRoom();
    const ref = useRef(listener);
    ref.current = listener;
    useEffect(() => room.subscribeEvents((e) => ref.current(e)), [room]);
  }

  return {
    RoomProvider,
    useRoom,
    useStatus,
    useSelf,
    useOthers,
    useMyPresence,
    useUpdateMyPresence,
    useStorage,
    useStorageArray,
    useStorageMap,
    useMutation,
    useCommand,
    useRejectionListener,
    useBroadcastEvent,
    useEventListener,
    useClient,
    useSyncStatus,
    useStorageStatus,
    /** The same hooks, except `useSelf` suspends instead of returning `null`. */
    suspense: {
      RoomProvider,
      useRoom,
      useStatus,
      useSelf: useSuspenseSelf,
      useOthers,
      useUpdateMyPresence,
      useClient,
      useSyncStatus,
      useBroadcastEvent,
      useEventListener,
    },
  };
}

/**
 * The official Hocuspocus React hooks, re-exported so apps import them from one
 * place (and the same module instance as the context <RoomProvider> fills).
 * They work anywhere inside <RoomProvider>.
 *
 * Prefer this SDK's hooks where they overlap: `useOthers` only lists users whose
 * identity the server verified, while `useHocuspocusAwareness` returns raw
 * awareness states, including ones not yet stamped by the server.
 */
export {
  useHocuspocusAwareness,
  useHocuspocusConnectionStatus,
  useHocuspocusEvent,
  useHocuspocusProvider,
  useHocuspocusSyncStatus,
} from "@hocuspocus/provider-react";
export type { ConnectionStatus, SyncStatus } from "@hocuspocus/provider-react";

type SyncState = "synchronizing" | "synchronized";
/** How long writes must stay confirmed before a smooth sync status says so. */
const SMOOTH_MS = 1000;
const noopSubscribe = () => () => {};
const zero = () => 0;
