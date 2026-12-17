import { LiveList, LiveMap, LiveObject, createClient } from "@collab-poc/sdk";
import { createRoomContext } from "@collab-poc/sdk/react";

const HTTP_URL = import.meta.env.VITE_COLLAB_HTTP_URL ?? "http://localhost:1234";
const WS_URL = import.meta.env.VITE_COLLAB_WS_URL ?? "ws://localhost:1234";

// Demo-only "login": pick who you are with ?user=alice|bob|carol|mallory.
// In a real app the identity comes from your own session, not the URL.
const params = new URLSearchParams(location.search);
export const USER = params.get("user") ?? "alice";
export const ROOM_ID = params.get("room") ?? "demo-1";

export type Presence = {
  /** Pointer position as a fraction of the viewport (0..1), or null when outside. */
  cursor: { x: number; y: number } | null;
};

export type Events = { type: "reaction"; emoji: string };

/** Liveblocks-style storage tree (the LiveObject root holds these keys). */
export type Project = LiveObject<{
  name: string;
  color: string;
  tags: LiveList<string>;
  /** user id -> true */
  starredBy: LiveMap<string, boolean>;
}>;
export type Storage = { project: Project };

export const initialStorage = (): Storage => ({
  project: new LiveObject({
    name: "Untitled project",
    color: "#4f46e5",
    tags: new LiveList(["poc"]),
    starredBy: new LiveMap<string, boolean>(),
  }),
});

/**
 * `status`, `approvedBy` and `approvedAt` are owned by the server: they change only
 * through the submit / approve / reopen commands (see server/src/rules/todos.ts).
 */
export type Todo = {
  id: string;
  text: string;
  done: boolean;
  status: "draft" | "pending" | "approved";
  approvedBy?: string;
  approvedAt?: number;
};

const client = createClient({
  url: WS_URL,
  // Same contract as Liveblocks' authEndpoint callback: call *your* backend, return { token }.
  authEndpoint: async (room) => {
    const res = await fetch(`${HTTP_URL}/api/auth`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ room, user: USER }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error ?? `Auth endpoint answered ${res.status}`);
    }
    return (await res.json()) as { token: string };
  },
});

export const {
  RoomProvider,
  useRoom,
  useStatus,
  useSelf,
  useOthers,
  useUpdateMyPresence,
  useStorage,
  useStorageArray,
  useMutation,
  useCommand,
  useRejectionListener,
  useBroadcastEvent,
  useEventListener,
} = createRoomContext<Presence, Storage, Events>(client);
