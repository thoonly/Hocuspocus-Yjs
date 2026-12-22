import { LiveMap, LiveObject } from "@collab-poc/sdk";
import { createRoomContext } from "@collab-poc/sdk/react";
import { USER, client } from "../collab.ts";

export { USER };
export const ROOM_ID = new URLSearchParams(location.search).get("room") ?? "demo-board";

export type EntityType = "PostIt" | "Rectangle" | "Ellipse" | "Text" | "Stroke";

/** Side of a PostIt at scale 1, in world units. PostIts have no `size`. */
export const POSTIT_SIZE = 200;

/**
 * One thing on the board, stored in `meshList` under its id. Positions are in
 * world units (the board is infinite; each viewer has their own pan/zoom), so
 * entities and cursors line up for everyone.
 *
 * Each entity is its own LiveObject: concurrent edits to *different* fields
 * merge (one person moves a PostIt while another types in it); the same field
 * is last-writer-wins. Exported as Liveblocks' typed JSON this looks like:
 *
 *   { "liveblocksType": "LiveObject", "data": { "entityType": "PostIt", "position": [76, 77], ... } }
 */
export type EntityData = {
  entityType: EntityType;
  /** Same as its key in `meshList`. */
  id: string;
  /** Fill for PostIts/shapes, ink for strokes and text. */
  color: string;
  content: string;
  /** Rendered size = base size × scale. Resizing a PostIt changes this. */
  scale: number;
  /** Top-left corner [x, y], world units. */
  position: [number, number];
  /** Stacking order: higher is in front. */
  order: number;
  /** Who created it and when (a UI label set by the client, not verified). */
  created: { userId: string; date: string };
  /** Base size [w, h] of everything but PostIts (those are POSTIT_SIZE square). */
  size?: [number, number];
  /** Strokes only: flat [x0, y0, x1, y1, ...] relative to `position`. */
  points?: number[];
  /** Strokes only. */
  strokeWidth?: number;
};

export type Entity = Readonly<EntityData>;
export type Point = { x: number; y: number };

export type BoardPresence = {
  /** Pointer in world units, or null when off the board. */
  cursor: Point | null;
  /**
   * The pen stroke being drawn now (absolute world points), so others see it grow.
   * Only the latest points are sent: presence is capped at 8 KiB per user.
   */
  drawing: { color: string; width: number; points: number[] } | null;
  /** Id of the entity this user has selected, shown to others as a coloured outline. */
  selection: string | null;
};

export type BoardStorage = {
  title: string;
  meshList: LiveMap<string, LiveObject<EntityData>>;
};

export const initialStorage = (): BoardStorage => ({
  title: "Untitled board",
  meshList: new LiveMap<string, LiveObject<EntityData>>(),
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
