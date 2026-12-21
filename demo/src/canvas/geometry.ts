import { type Entity, POSTIT_SIZE, type Point } from "./collab.ts";

export type Camera = { x: number; y: number; z: number };

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 4;
export const MIN_SIZE = 40;

export const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

export type Rect = { x: number; y: number; w: number; h: number };

/** Size at scale 1: what an entity is drawn at before `scale` is applied. */
export function baseSize(e: Entity): [number, number] {
  return e.entityType === "PostIt" ? [POSTIT_SIZE, POSTIT_SIZE] : (e.size ?? [0, 0]);
}

/** Where an entity is on the board, scale applied. */
export function bounds(e: Entity): Rect {
  const [w, h] = baseSize(e);
  return { x: e.position[0], y: e.position[1], w: w * e.scale, h: h * e.scale };
}

/** Screen pixel (relative to the board element) -> world units. */
export const toWorld = (cam: Camera, sx: number, sy: number): Point => ({
  x: sx / cam.z + cam.x,
  y: sy / cam.z + cam.y,
});

/** World units -> screen pixel (relative to the board element). */
export const toScreen = (cam: Camera, p: Point): Point => ({
  x: (p.x - cam.x) * cam.z,
  y: (p.y - cam.y) * cam.z,
});

/** Zoom to `z`, keeping the world point under screen pixel (sx, sy) where it is. */
export function zoomAt(cam: Camera, z: number, sx: number, sy: number): Camera {
  const next = clamp(z, MIN_ZOOM, MAX_ZOOM);
  const anchor = toWorld(cam, sx, sy);
  return { x: anchor.x - sx / next, y: anchor.y - sy / next, z: next };
}

/** A camera that shows all `entities` in a viewport of `vw` x `vh` pixels. */
export function fitCamera(entities: readonly Entity[], vw: number, vh: number): Camera {
  if (entities.length === 0 || vw === 0 || vh === 0) return { x: -vw / 2, y: -vh / 2, z: 1 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const e of entities) {
    const it = bounds(e);
    minX = Math.min(minX, it.x);
    minY = Math.min(minY, it.y);
    maxX = Math.max(maxX, it.x + it.w);
    maxY = Math.max(maxY, it.y + it.h);
  }
  const pad = 80;
  const z = clamp(Math.min(vw / (maxX - minX + pad * 2), vh / (maxY - minY + pad * 2)), MIN_ZOOM, 1.5);
  return { x: (minX + maxX) / 2 - vw / 2 / z, y: (minY + maxY) / 2 - vh / 2 / z, z };
}

/** Smooth path through flat [x0, y0, x1, y1, ...] points. One point draws a dot. */
export function toPath(p: readonly number[]): string {
  if (p.length < 2) return "";
  if (p.length === 2) return `M${p[0]} ${p[1]}l0.01 0`;
  let d = `M${p[0]} ${p[1]}`;
  for (let i = 2; i < p.length - 2; i += 2) {
    d += `Q${p[i]} ${p[i + 1]} ${(p[i]! + p[i + 2]!) / 2} ${(p[i + 1]! + p[i + 3]!) / 2}`;
  }
  return `${d}L${p[p.length - 2]} ${p[p.length - 1]}`;
}

/** Turn absolute stroke points into (bounding box, points relative to its corner). */
export function normaliseStroke(abs: readonly number[], width: number) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < abs.length; i += 2) {
    minX = Math.min(minX, abs[i]!);
    maxX = Math.max(maxX, abs[i]!);
    minY = Math.min(minY, abs[i + 1]!);
    maxY = Math.max(maxY, abs[i + 1]!);
  }
  const half = width / 2;
  const x = Math.round(minX - half);
  const y = Math.round(minY - half);
  const points = abs.map((v, i) => Math.round(v - (i % 2 === 0 ? x : y)));
  const size: [number, number] = [Math.round(maxX - minX + width), Math.round(maxY - minY + width)];
  return { position: [x, y] as [number, number], size, points };
}

/** Is world point `p` within `radius` of the stroke's line? */
export function hitsStroke(e: Entity, p: Point, radius: number): boolean {
  const pts = e.points ?? [];
  // Work in the stroke's own (unscaled) units.
  const s = e.scale || 1;
  const r = radius / s + (e.strokeWidth ?? 0) / 2;
  const px = (p.x - e.position[0]) / s;
  const py = (p.y - e.position[1]) / s;
  if (pts.length === 2) return Math.hypot(px - pts[0]!, py - pts[1]!) <= r;
  for (let i = 0; i + 3 < pts.length; i += 2) {
    if (segmentDistance(px, py, pts[i]!, pts[i + 1]!, pts[i + 2]!, pts[i + 3]!) <= r) return true;
  }
  return false;
}

function segmentDistance(px: number, py: number, x1: number, y1: number, x2: number, y2: number) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : clamp(((px - x1) * dx + (py - y1) * dy) / len2, 0, 1);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}
