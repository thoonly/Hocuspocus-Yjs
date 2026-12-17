import { LiveObject } from "@collab-poc/sdk";
import {
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type SetStateAction,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type BoardPresence,
  type Item,
  type ItemData,
  type ItemType,
  type Point,
  USER,
  useMutation,
  useOthers,
  useSelf,
  useStorage,
  useUpdateMyPresence,
} from "./collab.ts";
import {
  type Camera,
  MIN_SIZE,
  hitsStroke,
  normaliseStroke,
  toPath,
  toWorld,
  zoomAt,
} from "./geometry.ts";

export type Tool = "select" | "hand" | "sticky" | "rect" | "ellipse" | "text" | "pen" | "eraser";

export const STICKY_COLORS = ["#fff9b1", "#f5d128", "#d5f692", "#a6ccf5", "#ffcee0", "#c9b7f5"];
export const SHAPE_COLORS = ["#ffffff", "#a6ccf5", "#d5f692", "#ffcee0", "#fff9b1", "#e6e6e6"];
export const INK_COLORS = ["#1c2024", "#4f46e5", "#0891b2", "#16a34a", "#d97706", "#dc2626"];

/** Longest pen stroke kept, in points. */
const MAX_POINTS = 2000;
/** Numbers of the in-progress stroke sent through presence (the 8 KiB cap). */
const PRESENCE_TAIL = 240;
const ERASER_RADIUS = 10;

const DEFAULTS: Record<Exclude<ItemType, "stroke">, Pick<ItemData, "w" | "h" | "color" | "text">> = {
  sticky: { w: 200, h: 200, color: STICKY_COLORS[0]!, text: "" },
  rect: { w: 220, h: 140, color: SHAPE_COLORS[1]!, text: "" },
  ellipse: { w: 200, h: 140, color: SHAPE_COLORS[2]!, text: "" },
  text: { w: 260, h: 60, color: INK_COLORS[0]!, text: "" },
};

type Gesture =
  | { kind: "pan"; sx: number; sy: number; cam: Camera }
  | { kind: "move"; id: string; dx: number; dy: number }
  | { kind: "resize"; id: string; x: number; y: number }
  | { kind: "draw"; points: number[] }
  | { kind: "erase" };

export interface BoardProps {
  cam: Camera;
  setCam: Dispatch<SetStateAction<Camera>>;
  size: { w: number; h: number };
  tool: Tool;
  setTool: (t: Tool) => void;
  ink: { color: string; width: number };
  selected: string | null;
  setSelected: (id: string | null) => void;
  editing: string | null;
  setEditing: (id: string | null) => void;
  spaceDown: boolean;
}

export function Board(props: BoardProps) {
  const { cam, setCam, size, tool, setTool, ink, selected, setSelected, editing, setEditing, spaceDown } = props;
  const items = useStorage((root) => root.items);
  const others = useOthers();
  const self = useSelf();
  const canWrite = self?.canWrite ?? false;
  const updatePresence = useUpdateMyPresence();
  const svgRef = useRef<SVGSVGElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const [draft, setDraft] = useState<number[] | null>(null);
  const [panning, setPanning] = useState(false);

  /** Items in stacking order. Unchanged items keep their identity, so ItemView memo works. */
  const ordered = useMemo(
    () => (items ? [...items.entries()].sort((a, b) => a[1].z - b[1].z) : []),
    [items],
  );
  const topZ = ordered.length ? ordered[ordered.length - 1]![1].z : 0;

  // ------------------------------------------------------------ mutations
  const createItem = useMutation(({ storage }, id: string, data: ItemData) => {
    storage.get("items").set(id, new LiveObject(data));
  }, []);
  const patchItem = useMutation(({ storage }, id: string, patch: Partial<ItemData>) => {
    storage.get("items").get(id)?.update(patch);
  }, []);
  const deleteItem = useMutation(({ storage }, id: string) => storage.get("items").delete(id), []);

  // ------------------------------------------------------------- presence
  // At most one presence update per ~30 ms; later patches win. A timer rather than
  // requestAnimationFrame, which pauses in background tabs and would hold back
  // e.g. clearing the cursor or selection until the tab is visible again.
  const pending = useRef<Partial<BoardPresence> | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sendPresence = useCallback(
    (patch: Partial<BoardPresence>) => {
      pending.current = { ...pending.current, ...patch };
      if (timer.current) return;
      timer.current = setTimeout(() => {
        timer.current = null;
        const p = pending.current;
        pending.current = null;
        if (p) updatePresence(p);
      }, 30);
    },
    [updatePresence],
  );
  useEffect(
    () => () => {
      // Reset, not just cancel: StrictMode runs this cleanup and then mounts again, and
      // a stale handle would make every later send think one is already pending.
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      pending.current = null;
    },
    [],
  );
  useEffect(() => sendPresence({ selection: selected }), [selected, sendPresence]);

  // Someone else deleted what we had selected.
  useEffect(() => {
    if (selected && items && !items.has(selected)) {
      setSelected(null);
      setEditing(null);
    }
  }, [items, selected, setSelected, setEditing]);

  // ----------------------------------------------------------------- wheel
  // Native listener: React's onWheel is passive, so it can't stop the page from zooming.
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = svg.getBoundingClientRect();
      const sx = e.clientX - r.left;
      const sy = e.clientY - r.top;
      setCam((c) =>
        e.ctrlKey || e.metaKey
          ? zoomAt(c, c.z * Math.exp(-e.deltaY * 0.01), sx, sy) // pinch or Ctrl+wheel: zoom
          : { ...c, x: c.x + e.deltaX / c.z, y: c.y + e.deltaY / c.z }, // wheel / two fingers: pan
      );
    };
    svg.addEventListener("wheel", onWheel, { passive: false });
    return () => svg.removeEventListener("wheel", onWheel);
  }, [setCam]);

  // -------------------------------------------------------------- pointer
  const worldOf = (e: { clientX: number; clientY: number }): Point => {
    const r = svgRef.current!.getBoundingClientRect();
    return toWorld(cam, e.clientX - r.left, e.clientY - r.top);
  };

  const capture = (pointerId: number) => {
    try {
      svgRef.current?.setPointerCapture(pointerId);
    } catch {
      // Synthetic pointers can't be captured; the gesture still works.
    }
  };

  const startPan = (e: ReactPointerEvent) => {
    gesture.current = { kind: "pan", sx: e.clientX, sy: e.clientY, cam };
    setPanning(true);
    capture(e.pointerId);
  };

  const eraseAt = (p: Point) => {
    for (let i = ordered.length - 1; i >= 0; i--) {
      const [id, it] = ordered[i]!;
      if (it.type === "stroke" && hitsStroke(it, p, ERASER_RADIUS / cam.z)) return deleteItem(id);
    }
  };

  const onBoardPointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (items === null) return;
    const p = worldOf(e);
    if (e.button === 1 || tool === "hand" || spaceDown) return startPan(e);
    if (e.button !== 0) return;
    setEditing(null);

    if (tool === "select" || !canWrite) {
      setSelected(null);
      return startPan(e); // drag on empty board pans, like Miro
    }
    if (tool === "pen") {
      gesture.current = { kind: "draw", points: [Math.round(p.x), Math.round(p.y)] };
      setDraft((gesture.current as { points: number[] }).points);
      capture(e.pointerId);
      return;
    }
    if (tool === "eraser") {
      gesture.current = { kind: "erase" };
      capture(e.pointerId);
      return eraseAt(p);
    }
    // sticky / rect / ellipse / text: drop one centred on the click, then edit it.
    const d = DEFAULTS[tool];
    const id = crypto.randomUUID();
    createItem(id, {
      type: tool,
      ...d,
      x: Math.round(p.x - d.w / 2),
      y: Math.round(p.y - d.h / 2),
      z: topZ + 1,
      by: self?.id ?? USER,
    });
    setTool("select");
    setSelected(id);
    setEditing(id);
  };

  const onItemPointerDown = (e: ReactPointerEvent, id: string, it: Item) => {
    // Pen, eraser and creation tools draw over items; let the board handle them.
    if (editing === id) {
      e.stopPropagation(); // clicks inside the text box just move the caret
      return;
    }
    if (tool !== "select" || spaceDown || e.button !== 0) return;
    e.stopPropagation();
    setEditing(null);
    setSelected(id);
    if (!canWrite) return;
    const p = worldOf(e);
    gesture.current = { kind: "move", id, dx: p.x - it.x, dy: p.y - it.y };
    capture(e.pointerId);
  };

  const onResizePointerDown = (e: ReactPointerEvent, id: string, it: Item) => {
    e.stopPropagation();
    gesture.current = { kind: "resize", id, x: it.x, y: it.y };
    capture(e.pointerId);
  };

  const onPointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    const p = worldOf(e);
    sendPresence({ cursor: { x: Math.round(p.x), y: Math.round(p.y) } });
    const g = gesture.current;
    if (!g) return;
    switch (g.kind) {
      case "pan":
        setCam({ ...g.cam, x: g.cam.x - (e.clientX - g.sx) / g.cam.z, y: g.cam.y - (e.clientY - g.sy) / g.cam.z });
        return;
      case "move":
        // Live: others see the item move while it is dragged.
        patchItem(g.id, { x: Math.round(p.x - g.dx), y: Math.round(p.y - g.dy) });
        return;
      case "resize":
        patchItem(g.id, {
          w: Math.max(MIN_SIZE, Math.round(p.x - g.x)),
          h: Math.max(MIN_SIZE, Math.round(p.y - g.y)),
        });
        return;
      case "erase":
        return eraseAt(p);
      case "draw": {
        const pts = g.points;
        if (pts.length >= MAX_POINTS * 2) return;
        const x = Math.round(p.x);
        const y = Math.round(p.y);
        if (Math.hypot(x - pts[pts.length - 2]!, y - pts[pts.length - 1]!) < 2 / cam.z) return;
        g.points = [...pts, x, y];
        setDraft(g.points);
        sendPresence({ drawing: { ...ink, points: g.points.slice(-PRESENCE_TAIL) } });
      }
    }
  };

  const onPointerUp = () => {
    const g = gesture.current;
    gesture.current = null;
    setPanning(false);
    if (g?.kind !== "draw") return;
    setDraft(null);
    sendPresence({ drawing: null });
    const s = normaliseStroke(g.points, ink.width);
    createItem(crypto.randomUUID(), {
      type: "stroke",
      ...s,
      color: ink.color,
      strokeWidth: ink.width,
      text: "",
      z: topZ + 1,
      by: self?.id ?? USER,
    });
  };

  const onItemDoubleClick = (id: string, it: Item) => {
    if (canWrite && it.type !== "stroke") {
      setSelected(id);
      setEditing(id);
    }
  };

  // Stable callbacks for ItemView, so its memo isn't defeated by new functions every render.
  const latest = useRef({ onItemPointerDown, onItemDoubleClick, patchItem, setEditing });
  latest.current = { onItemPointerDown, onItemDoubleClick, patchItem, setEditing };
  const itemHandlers = useMemo(
    () => ({
      down: (e: ReactPointerEvent, id: string, it: Item) => latest.current.onItemPointerDown(e, id, it),
      dbl: (id: string, it: Item) => latest.current.onItemDoubleClick(id, it),
      text: (id: string, patch: Partial<ItemData>) => latest.current.patchItem(id, patch),
      stop: () => latest.current.setEditing(null),
    }),
    [],
  );

  // ----------------------------------------------------------------- render
  const othersSelecting = useMemo(() => {
    const m = new Map<string, { name: string; color: string }>();
    for (const o of others) if (o.presence.selection) m.set(o.presence.selection, o.info);
    return m;
  }, [others]);

  const selectedItem = selected ? items?.get(selected) : undefined;
  const cursorClass = panning
    ? "grabbing"
    : spaceDown || tool === "hand"
      ? "grab"
      : tool === "select"
        ? "default"
        : canWrite
          ? tool
          : "default";

  return (
    <svg
      ref={svgRef}
      className={`board-svg cur-${cursorClass}`}
      width={size.w}
      height={size.h}
      onPointerDown={onBoardPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onPointerLeave={() => sendPresence({ cursor: null })}
      role="application"
      aria-label="Whiteboard"
    >
      <defs>
        <pattern
          id="grid"
          width={24 * cam.z}
          height={24 * cam.z}
          x={-cam.x * cam.z}
          y={-cam.y * cam.z}
          patternUnits="userSpaceOnUse"
        >
          <circle cx={1} cy={1} r={cam.z < 0.4 ? 0 : 1} fill="#c9cdd3" />
        </pattern>
        <filter id="sticky-shadow" x="-10%" y="-10%" width="130%" height="140%">
          <feDropShadow dx="0" dy="3" stdDeviation="4" floodColor="#000" floodOpacity="0.12" />
        </filter>
      </defs>
      <rect width={size.w} height={size.h} fill="url(#grid)" />

      <g transform={`scale(${cam.z}) translate(${-cam.x} ${-cam.y})`}>
        {ordered.map(([id, it]) => (
          <ItemView
            key={id}
            id={id}
            item={it}
            editing={editing === id}
            onPointerDown={itemHandlers.down}
            onDoubleClick={itemHandlers.dbl}
            onText={itemHandlers.text}
            onStopEditing={itemHandlers.stop}
          />
        ))}

        {/* Other people's selections, in their colour. */}
        {ordered.map(([id, it]) => {
          const who = othersSelecting.get(id);
          if (!who) return null;
          return (
            <g key={`sel-${id}`} pointerEvents="none">
              <rect
                x={it.x - 4}
                y={it.y - 4}
                width={it.w + 8}
                height={it.h + 8}
                fill="none"
                stroke={who.color}
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
              <g transform={`translate(${it.x - 4} ${it.y - 6}) scale(${1 / cam.z})`}>
                <rect y={-20} width={who.name.length * 7.5 + 12} height={20} rx={4} fill={who.color} />
                <text x={6} y={-6} className="sel-label">
                  {who.name}
                </text>
              </g>
            </g>
          );
        })}

        {/* My selection with a resize handle. */}
        {selectedItem && (
          <g>
            <rect
              x={selectedItem.x - 4}
              y={selectedItem.y - 4}
              width={selectedItem.w + 8}
              height={selectedItem.h + 8}
              fill="none"
              stroke="#4262ff"
              strokeWidth={2}
              vectorEffect="non-scaling-stroke"
              pointerEvents="none"
            />
            {canWrite && selectedItem.type !== "stroke" && (
              <rect
                className="resize-handle"
                x={selectedItem.x + selectedItem.w + 4 - 6 / cam.z}
                y={selectedItem.y + selectedItem.h + 4 - 6 / cam.z}
                width={12 / cam.z}
                height={12 / cam.z}
                fill="#fff"
                stroke="#4262ff"
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
                onPointerDown={(e) => onResizePointerDown(e, selected!, selectedItem)}
              />
            )}
          </g>
        )}

        {/* Strokes in progress: others' (from presence) and mine. */}
        {others.map((o) =>
          o.presence.drawing && Array.isArray(o.presence.drawing.points) ? (
            <path
              key={`draft-${o.connectionId}`}
              d={toPath(o.presence.drawing.points)}
              stroke={o.presence.drawing.color}
              strokeWidth={o.presence.drawing.width}
              fill="none"
              strokeLinecap="round"
              strokeLinejoin="round"
              opacity={0.6}
              pointerEvents="none"
            />
          ) : null,
        )}
        {draft && (
          <path
            d={toPath(draft)}
            stroke={ink.color}
            strokeWidth={ink.width}
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
            pointerEvents="none"
          />
        )}

        {/* Other people's cursors: Miro-style arrow + name tag, constant size on screen. */}
        {others.map((o) => {
          const c = o.presence.cursor;
          if (!c || !Number.isFinite(c.x) || !Number.isFinite(c.y)) return null;
          return (
            <g
              key={`cur-${o.connectionId}`}
              className="board-cursor"
              transform={`translate(${c.x} ${c.y}) scale(${1 / cam.z})`}
              pointerEvents="none"
            >
              <path d="M0 0 L0 17 L4.5 12.5 L8 20 L11 18.7 L7.6 11.5 L13.5 11.5 Z" fill={o.info.color} stroke="#fff" strokeWidth={1.5} />
              <rect x={14} y={16} width={o.info.name.length * 7.5 + 14} height={22} rx={11} fill={o.info.color} />
              <text x={21} y={31} className="cursor-name">
                {o.info.name}
              </text>
            </g>
          );
        })}
      </g>
    </svg>
  );
}

interface ItemViewProps {
  id: string;
  item: Item;
  editing: boolean;
  onPointerDown: (e: ReactPointerEvent, id: string, it: Item) => void;
  onDoubleClick: (id: string, it: Item) => void;
  onText: (id: string, patch: Partial<ItemData>) => void;
  onStopEditing: () => void;
}

/** Memoised on the item snapshot: unchanged items keep their identity and skip re-rendering. */
const ItemView = memo(function ItemView({ id, item: it, editing, onPointerDown, onDoubleClick, onText, onStopEditing }: ItemViewProps) {
  const common = {
    onPointerDown: (e: ReactPointerEvent) => onPointerDown(e, id, it),
    onDoubleClick: () => onDoubleClick(id, it),
    "data-item-id": id,
  };

  if (it.type === "stroke") {
    return (
      <g {...common} transform={`translate(${it.x} ${it.y})`}>
        {/* Wide transparent copy so thin lines are easy to click. */}
        <path d={toPath(it.points ?? [])} stroke="transparent" strokeWidth={Math.max(16, it.strokeWidth ?? 0)} fill="none" strokeLinecap="round" />
        <path
          d={toPath(it.points ?? [])}
          stroke={it.color}
          strokeWidth={it.strokeWidth}
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    );
  }

  const body =
    it.type === "sticky" ? (
      <rect width={it.w} height={it.h} fill={it.color} filter="url(#sticky-shadow)" />
    ) : it.type === "rect" ? (
      <rect width={it.w} height={it.h} rx={6} fill={it.color} stroke="#1c2024" strokeWidth={2} />
    ) : it.type === "ellipse" ? (
      <ellipse cx={it.w / 2} cy={it.h / 2} rx={it.w / 2} ry={it.h / 2} fill={it.color} stroke="#1c2024" strokeWidth={2} />
    ) : (
      <rect width={it.w} height={it.h} fill="transparent" />
    );

  return (
    <g {...common} transform={`translate(${it.x} ${it.y})`} className={`item item-${it.type}`}>
      {body}
      <foreignObject width={it.w} height={it.h}>
        {editing ? (
          <textarea
            className={`item-text item-text-${it.type} editing`}
            style={it.type === "text" ? { color: it.color } : undefined}
            value={it.text}
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => onText(id, { text: e.target.value.slice(0, 2000) })}
            onBlur={onStopEditing}
            onKeyDown={(e) => {
              if (e.key === "Escape") e.currentTarget.blur();
            }}
          />
        ) : (
          <div className={`item-text item-text-${it.type}`} style={it.type === "text" ? { color: it.color } : undefined}>
            {it.text || (it.type === "text" ? <span className="placeholder">Text</span> : null)}
          </div>
        )}
      </foreignObject>
    </g>
  );
});
