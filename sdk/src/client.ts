import type { LsonObject } from "./live.ts";
import type { Json, JsonObject } from "./protocol.ts";
import { type Refusal, Room } from "./room.ts";

export interface ClientOptions {
  /** WebSocket URL of the Hocuspocus server, e.g. `ws://localhost:1234`. */
  url: string;
  /**
   * Called for every (re)connect. Should POST to *your* backend and resolve
   * with `{ token }`; throw (or reject) to refuse the connection.
   */
  authEndpoint: (room: string) => Promise<{ token: string }>;
  /** Only needed on runtimes without a global `WebSocket` (Node < 22). */
  WebSocketPolyfill?: unknown;
  /** Send each room's presence at most once per this many ms. 0 (default) sends at once. */
  throttle?: number;
  /**
   * Buffer outgoing storage and presence changes this many ms and send them merged. Local
   * changes still apply at once. 0 (default) sends every change as it happens.
   */
  flushDelay?: number;
  /** In a browser, ask before closing the tab while any room has unconfirmed writes. */
  preventUnsavedChanges?: boolean;
}

export interface EnterRoomOptions<P, S extends LsonObject = LsonObject> {
  initialPresence: P;
  /** See `RoomOptions.initialStorage`. Used by whoever enters the room first in this client. */
  initialStorage?: S | (() => S);
}

export interface Client {
  /** A room entered and not yet left, or `null`. */
  getRoom(id: string): Room<any, any, any> | null;

  /** Every room's refusals, including rooms entered later. `null` once a refused room is let in. */
  subscribeRefusals(listener: (roomId: string, refusal: Refusal | null) => void): () => void;

  /**
   * Join a room. Entering the same room id again shares one connection;
   * call `leave()` once per `enterRoom()`.
   */
  enterRoom<
    P extends JsonObject = JsonObject,
    S extends LsonObject = LsonObject,
    E extends Json = Json,
  >(
    id: string,
    options: EnterRoomOptions<P, S>,
  ): { room: Room<P, S, E>; leave: () => void };
}

export function createClient(options: ClientOptions): Client {
  const rooms = new Map<string, { room: Room<any, any, any>; refs: number }>();

  const refusalListeners = new Set<(roomId: string, refusal: Refusal | null) => void>();

  if (options.preventUnsavedChanges && typeof window !== "undefined") {
    window.addEventListener("beforeunload", (event) => {
      const unsaved = [...rooms.values()].some((r) => r.room.getStorageStatus() === "synchronizing");
      if (unsaved) event.preventDefault();
    });
  }

  return {
    getRoom: (id) => rooms.get(id)?.room ?? null,

    subscribeRefusals(listener) {
      refusalListeners.add(listener);
      return () => void refusalListeners.delete(listener);
    },

    enterRoom(id, { initialPresence, initialStorage }) {
      let entry = rooms.get(id);
      if (!entry) {
        entry = {
          refs: 0,
          room: new Room({
            id,
            url: options.url,
            auth: options.authEndpoint,
            initialPresence,
            initialStorage,
            WebSocketPolyfill: options.WebSocketPolyfill,
            throttle: options.throttle,
            flushDelay: options.flushDelay,
            onRefusal: (refusal) => refusalListeners.forEach((l) => l(id, refusal)),
          }),
        };
        rooms.set(id, entry);
      }
      const current = entry;
      current.refs++;

      let left = false;
      return {
        room: current.room,
        leave() {
          if (left) return;
          left = true;
          current.refs--;
          // Deferred so React StrictMode's mount -> unmount -> mount does not
          // tear the connection down and rebuild it.
          setTimeout(() => {
            if (current.refs === 0 && rooms.get(id) === current) {
              rooms.delete(id);
              current.room.destroy();
            }
          }, 0);
        },
      };
    },
  };
}
