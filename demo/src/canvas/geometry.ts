import type { Item, Point } from "./collab.ts";

export type Camera = { x: number; y: number; z: number };

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 4;
export const MIN_SIZE = 40;

export const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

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

/** A camera that shows all `items` in a viewport of `vw` x `vh` pixels. */
export function fitCamera(items: readonly Item[], vw: number, vh: number): Camera {
  if (items.length === 0 || vw === 0 || vh === 0) return { x: -vw / 2, y: -vh / 2, z: 1 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const it of items) {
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
  return { x, y, w: Math.round(maxX - minX + width), h: Math.round(maxY - minY + width), points };
}

/** Is world point `p` within `radius` of the stroke's line? */
export function hitsStroke(item: Item, p: Point, radius: number): boolean {
  const pts = item.points ?? [];
  const r = radius + (item.strokeWidth ?? 0) / 2;
  const px = p.x - item.x;
  const py = p.y - item.y;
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
