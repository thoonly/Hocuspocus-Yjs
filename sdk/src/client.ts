import type { LsonObject } from "./live.ts";
import type { Json, JsonObject } from "./protocol.ts";
import { Room } from "./room.ts";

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
}

export interface EnterRoomOptions<P, S extends LsonObject = LsonObject> {
  initialPresence: P;
  /** See `RoomOptions.initialStorage`. Used by whoever enters the room first in this client. */
  initialStorage?: S | (() => S);
}

export interface Client {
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

  return {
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
