import { useEffect, useReducer } from "react";
import { type CursorPosition, useOthers, useUpdateMyPresence } from "../collab.ts";

const ANCHOR_ATTR = "data-cursor-anchor";
const MAX_DEPTH = 12;
const STEP_RE = /^[A-Z][A-Z0-9-]{0,30}:\d{1,4}$/;

const fraction = (v: number, start: number, size: number) => (v - start) / size;

/** "TAG:index" steps from `anchor` down to `el` (at most MAX_DEPTH), and the element they reach. */
function pathFrom(anchor: Element, el: Element): { path: string[]; target: Element } {
  const chain: Element[] = [];
  for (let n: Element | null = el; n && n !== anchor; n = n.parentElement) chain.unshift(n);
  const kept = chain.slice(0, MAX_DEPTH);
  const path = kept.map((n) => `${n.tagName.toUpperCase()}:${Array.prototype.indexOf.call(n.parentElement!.children, n)}`);
  return { path, target: kept.at(-1) ?? anchor };
}

/** Follow a path received from another user; null if this page has no matching element. */
function resolvePath(anchor: Element, path: unknown): Element | null {
  if (!Array.isArray(path) || path.length > MAX_DEPTH) return null;
  let n: Element | undefined = anchor;
  for (const step of path) {
    if (typeof step !== "string" || !STEP_RE.test(step)) return null;
    const [tag, index] = step.split(":") as [string, string];
    n = n.children[Number(index)];
    if (!n || n.tagName.toUpperCase() !== tag) return null;
  }
  return n;
}

/**
 * Where the pointer is, in terms every viewer can map back onto their own layout
 * (their window may be a different size, scrolled elsewhere, or reflowed).
 */
function measure(clientX: number, clientY: number): CursorPosition {
  const hit = document.elementFromPoint(clientX, clientY);
  const anchor = hit?.closest<HTMLElement>(`[${ANCHOR_ATTR}]`);
  const r = anchor?.getBoundingClientRect();
  if (anchor && hit && r && r.width > 0 && r.height > 0) {
    const pos: CursorPosition = {
      anchor: anchor.getAttribute(ANCHOR_ATTR),
      x: fraction(clientX, r.left, r.width),
      y: fraction(clientY, r.top, r.height),
    };
    const { path, target } = pathFrom(anchor, hit);
    const t = target.getBoundingClientRect();
    if (path.length > 0 && t.width > 0 && t.height > 0) {
      pos.target = { path, x: fraction(clientX, t.left, t.width), y: fraction(clientY, t.top, t.height) };
    }
    return pos;
  }
  const page = document.documentElement;
  return { anchor: null, x: clientX + window.scrollX - page.scrollWidth / 2, y: clientY + window.scrollY };
}

const finite = (...v: unknown[]) => v.every((n) => typeof n === "number" && Number.isFinite(n));

/** Viewport position of a remote cursor in *this* window, or null if it can't be placed. */
function place(c: CursorPosition): { left: number; top: number } | null {
  if (!finite(c.x, c.y)) return null;
  if (c.anchor === null) {
    const page = document.documentElement;
    return { left: page.scrollWidth / 2 + c.x - window.scrollX, top: c.y - window.scrollY };
  }
  if (typeof c.anchor !== "string") return null;
  // The anchor name comes from another user: escape it before using it in a selector.
  const anchor = document.querySelector(`[${ANCHOR_ATTR}="${CSS.escape(c.anchor)}"]`);
  if (!anchor) return null;

  const t = c.target;
  const target = t && finite(t.x, t.y) ? resolvePath(anchor, t.path) : null;
  if (target && t) {
    const r = target.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return { left: r.left + t.x * r.width, top: r.top + t.y * r.height };
  }
  const r = anchor.getBoundingClientRect();
  return { left: r.left + c.x * r.width, top: r.top + c.y * r.height };
}

/** Everyone else's pointer, drawn over the page. Presence = Yjs awareness. */
export function Cursors() {
  const others = useOthers();
  const updateMyPresence = useUpdateMyPresence();
  // Remote cursors are stored relative to the page, so redraw when *our* view moves.
  const [, redraw] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    let frame = 0;
    let last: { x: number; y: number } | null = null;

    // At most one presence update per animation frame, measured at send time.
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        updateMyPresence({ cursor: last ? measure(last.x, last.y) : null });
      });
    };

    const onMove = (e: PointerEvent) => {
      last = { x: e.clientX, y: e.clientY };
      schedule();
    };
    const onLeave = () => {
      last = null;
      schedule();
    };
    // Scrolling moves the content under a still pointer: tell the others, and redraw theirs.
    const onScroll = () => {
      if (last) schedule();
      redraw();
    };

    window.addEventListener("pointermove", onMove);
    document.documentElement.addEventListener("mouseleave", onLeave);
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", redraw);
    return () => {
      window.removeEventListener("pointermove", onMove);
      document.documentElement.removeEventListener("mouseleave", onLeave);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", redraw);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [updateMyPresence]);

  return (
    <div className="cursor-layer" aria-hidden="true">
      {others.map((o) => {
        const pos = o.presence.cursor ? place(o.presence.cursor) : null;
        if (!pos) return null;
        return (
          <div
            key={o.connectionId}
            className="cursor"
            style={{ transform: `translate(${pos.left}px, ${pos.top}px)`, color: o.info.color }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
              <path d="M4 2l16 9-7 2-3 7z" />
            </svg>
            <span className="cursor-label" style={{ background: o.info.color }}>
              {o.info.name}
            </span>
          </div>
        );
      })}
    </div>
  );
}
