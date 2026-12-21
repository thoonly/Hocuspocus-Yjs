import { LiveObject } from "@collab-poc/sdk";
import {
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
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
  type Entity,
  type EntityData,
  type EntityType,
  POSTIT_SIZE,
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
  baseSize,
  bounds,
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

/** What each creation tool drops on the board. PostIts have no `size` (see POSTIT_SIZE). */
const DEFAULTS: Record<"sticky" | "rect" | "ellipse" | "text", Pick<EntityData, "entityType" | "color" | "size">> = {
  sticky: { entityType: "PostIt", color: STICKY_COLORS[0]! },
  rect: { entityType: "Rectangle", color: SHAPE_COLORS[1]!, size: [220, 140] },
  ellipse: { entityType: "Ellipse", color: SHAPE_COLORS[2]!, size: [200, 140] },
  text: { entityType: "Text", color: INK_COLORS[0]!, size: [260, 60] },
};

/** CSS class suffix per entity type (canvas.css). */
const CLASS: Record<EntityType, string> = {
  PostIt: "sticky",
  Rectangle: "rect",
  Ellipse: "ellipse",
  Text: "text",
  Stroke: "stroke",
};

/** Two decimals is plenty for a scale factor and keeps the stored JSON short. */
const round2 = (n: number) => Math.round(n * 100) / 100;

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
  const items = useStorage((root) => root.meshList);
  const others = useOthers();
  const self = useSelf();
  const canWrite = self?.canWrite ?? false;
  const updatePresence = useUpdateMyPresence();
  const svgRef = useRef<SVGSVGElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const [draft, setDraft] = useState<number[] | null>(null);
  const [panning, setPanning] = useState(false);

  /** Entities in stacking order. Unchanged ones keep their identity, so ItemView memo works. */
  const ordered = useMemo(
    () => (items ? [...items.entries()].sort((a, b) => a[1].order - b[1].order) : []),
    [items],
  );
  const topZ = ordered.length ? ordered[ordered.length - 1]![1].order : 0;

  // ------------------------------------------------------------ mutations
  const createItem = useMutation(({ storage }, data: EntityData) => {
    storage.get("meshList").set(data.id, new LiveObject(data));
  }, []);
  const patchItem = useMutation(({ storage }, id: string, patch: Partial<EntityData>) => {
    storage.get("meshList").get(id)?.update(patch);
  }, []);
  const deleteItem = useMutation(({ storage }, id: string) => storage.get("meshList").delete(id), []);
  const created = () => ({ userId: self?.id ?? USER, date: new Date().toISOString() });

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
      if (it.entityType === "Stroke" && hitsStroke(it, p, ERASER_RADIUS / cam.z)) return deleteItem(id);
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
    // preventDefault stops the follow-up mousedown, whose default action would blur
    // the new item's autofocused textarea and end editing straight away.
    e.preventDefault();
    const d = DEFAULTS[tool];
    const [w, h] = d.size ?? [POSTIT_SIZE, POSTIT_SIZE];
    const id = crypto.randomUUID();
    createItem({
      ...d,
      id,
      content: "",
      scale: 1,
      position: [Math.round(p.x - w / 2), Math.round(p.y - h / 2)],
      order: topZ + 1,
      created: created(),
    });
    setTool("select");
    setSelected(id);
    setEditing(id);
  };

  const onItemPointerDown = (e: ReactPointerEvent, id: string, it: Entity) => {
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
    gesture.current = { kind: "move", id, dx: p.x - it.position[0], dy: p.y - it.position[1] };
    capture(e.pointerId);
  };

  const onResizePointerDown = (e: ReactPointerEvent, id: string, it: Entity) => {
    e.stopPropagation();
    gesture.current = { kind: "resize", id, x: it.position[0], y: it.position[1] };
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
        patchItem(g.id, { position: [Math.round(p.x - g.dx), Math.round(p.y - g.dy)] });
        return;
      case "resize": {
        const it = items?.get(g.id);
        if (!it) return;
        const w = Math.max(MIN_SIZE, p.x - g.x);
        const h = Math.max(MIN_SIZE, p.y - g.y);
        // A PostIt stays square and grows by `scale`; the rest change their base size.
        if (it.entityType === "PostIt") patchItem(g.id, { scale: round2(Math.max(w, h) / POSTIT_SIZE) });
        else patchItem(g.id, { size: [Math.round(w / it.scale), Math.round(h / it.scale)] });
        return;
      }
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
    createItem({
      entityType: "Stroke",
      id: crypto.randomUUID(),
      ...s,
      color: ink.color,
      strokeWidth: ink.width,
      content: "",
      scale: 1,
      order: topZ + 1,
      created: created(),
    });
  };

  /**
   * Double-click to edit, handled on the board rather than on each item: a click on an
   * item captures the pointer on the svg (for dragging), so the browser sends the
   * click and dblclick to the svg, not to the item. Find the item under the pointer.
   */
  const onBoardDoubleClick = (e: ReactMouseEvent<SVGSVGElement>) => {
    if (tool !== "select" || spaceDown || !canWrite) return;
    const hit =
      (e.target as Element).closest("[data-item-id]") ??
      document.elementFromPoint(e.clientX, e.clientY)?.closest("[data-item-id]");
    const id = hit?.getAttribute("data-item-id");
    const it = id ? items?.get(id) : undefined;
    if (!id || !it || it.entityType === "Stroke") return;
    setSelected(id);
    setEditing(id);
  };

  // Stable callbacks for ItemView, so its memo isn't defeated by new functions every render.
  const latest = useRef({ onItemPointerDown, patchItem, setEditing });
  latest.current = { onItemPointerDown, patchItem, setEditing };
  const itemHandlers = useMemo(
    () => ({
      down: (e: ReactPointerEvent, id: string, it: Entity) => latest.current.onItemPointerDown(e, id, it),
      text: (id: string, patch: Partial<EntityData>) => latest.current.patchItem(id, patch),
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
  const sel = selectedItem ? bounds(selectedItem) : null;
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
      onDoubleClick={onBoardDoubleClick}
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
            onText={itemHandlers.text}
            onStopEditing={itemHandlers.stop}
          />
        ))}

        {/* Other people's selections, in their colour. */}
        {ordered.map(([id, e]) => {
          const who = othersSelecting.get(id);
          if (!who) return null;
          const it = bounds(e);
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
        {selectedItem && sel && (
          <g>
            <rect
              x={sel.x - 4}
              y={sel.y - 4}
              width={sel.w + 8}
              height={sel.h + 8}
              fill="none"
              stroke="#4262ff"
              strokeWidth={2}
              vectorEffect="non-scaling-stroke"
              pointerEvents="none"
            />
            {canWrite && selectedItem.entityType !== "Stroke" && (
              <rect
                className="resize-handle"
                x={sel.x + sel.w + 4 - 6 / cam.z}
                y={sel.y + sel.h + 4 - 6 / cam.z}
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
  item: Entity;
  editing: boolean;
  onPointerDown: (e: ReactPointerEvent, id: string, it: Entity) => void;
  onText: (id: string, patch: Partial<EntityData>) => void;
  onStopEditing: () => void;
}

/**
 * Memoised on the entity snapshot: unchanged entities keep their identity and skip
 * re-rendering. Drawn at base size, then scaled, so a scaled PostIt scales its text too.
 */
const ItemView = memo(function ItemView({ id, item: it, editing, onPointerDown, onText, onStopEditing }: ItemViewProps) {
  const common = {
    onPointerDown: (e: ReactPointerEvent) => onPointerDown(e, id, it),
    "data-item-id": id,
  };
  const transform = `translate(${it.position[0]} ${it.position[1]}) scale(${it.scale})`;
  const cls = CLASS[it.entityType];

  if (it.entityType === "Stroke") {
    return (
      <g {...common} transform={transform}>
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

  const [w, h] = baseSize(it);
  const body =
    it.entityType === "PostIt" ? (
      <rect width={w} height={h} fill={it.color} filter="url(#sticky-shadow)" />
    ) : it.entityType === "Rectangle" ? (
      <rect width={w} height={h} rx={6} fill={it.color} stroke="#1c2024" strokeWidth={2} />
    ) : it.entityType === "Ellipse" ? (
      <ellipse cx={w / 2} cy={h / 2} rx={w / 2} ry={h / 2} fill={it.color} stroke="#1c2024" strokeWidth={2} />
    ) : (
      <rect width={w} height={h} fill="transparent" />
    );
  const isText = it.entityType === "Text";

  return (
    <g {...common} transform={transform} className={`item item-${cls}`}>
      {body}
      <foreignObject width={w} height={h}>
        {editing ? (
          <textarea
            className={`item-text item-text-${cls} editing`}
            style={isText ? { color: it.color } : undefined}
            value={it.content}
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => onText(id, { content: e.target.value.slice(0, 2000) })}
            onBlur={onStopEditing}
            onKeyDown={(e) => {
              if (e.key === "Escape") e.currentTarget.blur();
            }}
          />
        ) : (
          <div className={`item-text item-text-${cls}`} style={isText ? { color: it.color } : undefined}>
            {it.content || (isText ? <span className="placeholder">Text</span> : null)}
          </div>
        )}
      </foreignObject>
    </g>
  );
});
