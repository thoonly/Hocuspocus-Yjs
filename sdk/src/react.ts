import {
  Fragment,
  type ReactNode,
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Client } from "./client.ts";
import type { Json, JsonObject } from "./protocol.ts";
import type {
  MutationContext,
  Other,
  Room,
  RoomEvent,
  RoomStatus,
  Self,
} from "./room.ts";

export interface RoomProviderProps<P> {
  id: string;
  /** Read once when the room is entered. */
  initialPresence: P;
  /** Rendered until the room object exists (one tick). */
  fallback?: ReactNode;
  children?: ReactNode;
}

/**
 * Same shape as Liveblocks' `createRoomContext`: call it once with your
 * client and export the hooks.
 *
 *   export const { RoomProvider, useOthers, ... } = createRoomContext<Presence, Events>(client);
 */
export function createRoomContext<
  P extends JsonObject = JsonObject,
  E extends Json = Json,
>(client: Client) {
  const RoomContext = createContext<Room<P, E> | null>(null);

  function RoomProvider({
    id,
    initialPresence,
    fallback = null,
    children,
  }: RoomProviderProps<P>) {
    const [room, setRoom] = useState<Room<P, E> | null>(null);
    const presenceRef = useRef(initialPresence);
    presenceRef.current = initialPresence;

    useEffect(() => {
      const entered = client.enterRoom<P, E>(id, {
        initialPresence: presenceRef.current,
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

    if (!room) return fallback;
    return createElement(
      RoomContext.Provider,
      { value: room },
      createElement(Fragment, { key: generation }, children),
    );
  }

  function useRoom(): Room<P, E> {
    const room = useContext(RoomContext);
    if (!room) throw new Error("Room hooks must be used inside <RoomProvider>");
    return room;
  }

  /** "connecting" | "connected" | "synced" | "disconnected" | "forbidden" */
  function useStatus(): RoomStatus {
    const room = useRoom();
    return useSyncExternalStore(room.subscribeStatus, room.getStatus);
  }

  function useSelf(): Self<P> | null {
    const room = useRoom();
    return useSyncExternalStore(room.subscribePresence, room.getSelf);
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
   * Returns a function that runs `callback` as one Yjs transaction.
   * Throws `ReadOnlyError` when the user only has `room:read`.
   */
  function useMutation<A extends unknown[], R>(
    callback: (ctx: MutationContext<P>, ...args: A) => R,
    deps: readonly unknown[],
  ): (...args: A) => R {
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
    useStorageArray,
    useStorageMap,
    useMutation,
    useCommand,
    useRejectionListener,
    useBroadcastEvent,
    useEventListener,
  };
}

const noopSubscribe = () => () => {};
const zero = () => 0;
