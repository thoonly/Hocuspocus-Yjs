import { LiveMap, LiveObject } from "@collab-poc/sdk";
import { createRoomContext } from "@collab-poc/sdk/react";
import { USER, client } from "../collab.ts";

export { USER };
export const ROOM_ID = new URLSearchParams(location.search).get("room") ?? "demo-board";

export type ItemType = "sticky" | "rect" | "ellipse" | "text" | "stroke";

/**
 * One thing on the board. Positions are in world units (the board is infinite;
 * each viewer has their own pan/zoom), so items and cursors line up for everyone.
 *
 * Each item is its own LiveObject: concurrent edits to *different* fields merge
 * (one person moves a sticky while another types in it); the same field is
 * last-writer-wins.
 */
export type ItemData = {
  type: ItemType;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Fill for stickies/shapes, ink for strokes and text. */
  color: string;
  text: string;
  /** Stacking order: higher is in front. */
  z: number;
  /** Who created it (a UI label set by the client, not verified). */
  by: string;
  /** Strokes only: flat [x0, y0, x1, y1, ...] relative to (x, y). */
  points?: number[];
  /** Strokes only. */
  strokeWidth?: number;
};

export type Item = Readonly<ItemData>;
export type Point = { x: number; y: number };

export type BoardPresence = {
  /** Pointer in world units, or null when off the board. */
  cursor: Point | null;
  /**
   * The pen stroke being drawn now (absolute world points), so others see it grow.
   * Only the latest points are sent: presence is capped at 8 KiB per user.
   */
  drawing: { color: string; width: number; points: number[] } | null;
  /** Id of the item this user has selected, shown to others as a coloured outline. */
  selection: string | null;
};

export type BoardStorage = {
  title: string;
  items: LiveMap<string, LiveObject<ItemData>>;
};

export const initialStorage = (): BoardStorage => ({
  title: "Untitled board",
  items: new LiveMap<string, LiveObject<ItemData>>(),
});

export const {
  RoomProvider,
  useRoom,
  useStatus,
  useSelf,
  useOthers,
  useUpdateMyPresence,
  useStorage,
  useMutation,
  useRejectionListener,
} = createRoomContext<BoardPresence, BoardStorage>(client);
