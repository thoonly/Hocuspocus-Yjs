import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { PageNav } from "../components/PageNav.tsx";
import { Board, INK_COLORS, SHAPE_COLORS, STICKY_COLORS, type Tool } from "./Board.tsx";
import {
  type Entity,
  type EntityData,
  ROOM_ID,
  RoomProvider,
  USER,
  initialStorage,
  useMutation,
  useOthers,
  useRejectionListener,
  useRoom,
  useSelf,
  useStatus,
  useStorage,
} from "./collab.ts";
import { type Camera, bounds, fitCamera, toScreen, zoomAt } from "./geometry.ts";

export function App() {
  return (
    <RoomProvider
      id={ROOM_ID}
      initialPresence={{ cursor: null, drawing: null, selection: null }}
      initialStorage={initialStorage}
      fallback={<p className="center muted">Opening board…</p>}
    >
      <BoardPage />
    </RoomProvider>
  );
}

const TOOLS: { id: Tool; label: string; key: string; icon: ReactNode; write?: boolean }[] = [
  { id: "select", label: "Select", key: "V", icon: <Icon d="M5 3l14 8-6 1.5L10 19z" /> },
  { id: "hand", label: "Hand (or hold Space)", key: "H", icon: <Icon d="M8 13V5.5a1.5 1.5 0 013 0V11m0-6.5a1.5 1.5 0 013 0V11m0-4.5a1.5 1.5 0 013 0V14a6 6 0 01-6 6h-1a6 6 0 01-5-2.7L3.8 14a1.5 1.5 0 012.4-1.8L8 14" /> },
  { id: "sticky", label: "Sticky note", key: "N", write: true, icon: <Icon d="M4 4h16v10l-6 6H4zM14 20v-6h6" /> },
  { id: "rect", label: "Rectangle", key: "R", write: true, icon: <Icon d="M4 6h16v12H4z" /> },
  { id: "ellipse", label: "Ellipse", key: "O", write: true, icon: <Icon d="M12 5c4.4 0 8 3.1 8 7s-3.6 7-8 7-8-3.1-8-7 3.6-7 8-7z" /> },
  { id: "text", label: "Text", key: "T", write: true, icon: <Icon d="M5 6V4h14v2M12 4v16M9 20h6" /> },
  { id: "pen", label: "Pen", key: "P", write: true, icon: <Icon d="M4 20l4-1 11-11-3-3L5 16zM14 7l3 3" /> },
  { id: "eraser", label: "Eraser (pen strokes)", key: "E", write: true, icon: <Icon d="M8 20h12M4 15l9-9 6 6-7 7H8z" /> },
];

const PEN_WIDTHS = [3, 6, 14];

function BoardPage() {
  const status = useStatus();
  const room = useRoom();
  const self = useSelf();
  const canWrite = self?.canWrite ?? false;
  const items = useStorage((root) => root.meshList);

  const rootRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [cam, setCam] = useState<Camera>({ x: 0, y: 0, z: 1 });
  const [tool, setTool] = useState<Tool>("select");
  const [ink, setInk] = useState({ color: INK_COLORS[0]!, width: PEN_WIDTHS[1]! });
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [spaceDown, setSpaceDown] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useRejectionListener(({ reason }) => setNotice(`Rejected by the server: ${reason}. The board was reset.`));

  // Track the board's pixel size.
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    // Measure now (so the first frame isn't blank), then follow resizes.
    const r0 = el.getBoundingClientRect();
    setSize({ w: Math.round(r0.width), h: Math.round(r0.height) });
    const ro = new ResizeObserver(([entry]) => {
      const r = entry!.contentRect;
      setSize({ w: Math.round(r.width), h: Math.round(r.height) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const list = useMemo(() => (items ? [...items.values()] : []), [items]);
  const topZ = useMemo(() => list.reduce((m, it) => Math.max(m, it.order), 0), [list]);

  // First time storage and size are known: frame the content (or centre the origin).
  const framed = useRef(false);
  useEffect(() => {
    if (framed.current || items === null || size.w === 0) return;
    framed.current = true;
    setCam(fitCamera(list, size.w, size.h));
  }, [items, list, size]);

  const fit = useCallback(() => setCam(fitCamera(list, size.w, size.h)), [list, size]);
  const zoomBy = useCallback(
    (factor: number) => setCam((c) => zoomAt(c, c.z * factor, size.w / 2, size.h / 2)),
    [size],
  );

  const deleteItem = useMutation(({ storage }, id: string) => storage.get("meshList").delete(id), []);
  const patchItem = useMutation(
    ({ storage }, id: string, patch: Partial<EntityData>) => storage.get("meshList").get(id)?.update(patch),
    [],
  );

  // Keyboard shortcuts (Miro-like). Ignored while typing.
  useEffect(() => {
    const typing = (t: EventTarget | null) =>
      t instanceof HTMLElement && (t.isContentEditable || t.tagName === "INPUT" || t.tagName === "TEXTAREA");
    const onDown = (e: KeyboardEvent) => {
      if (typing(e.target)) return;
      if (e.key === " ") {
        e.preventDefault();
        setSpaceDown(true);
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if ((e.key === "Delete" || e.key === "Backspace") && selected && canWrite) {
        e.preventDefault();
        deleteItem(selected);
        setSelected(null);
        return;
      }
      if (e.key === "Escape") return setSelected(null);
      if (e.key === "+" || e.key === "=") return zoomBy(1.2);
      if (e.key === "-") return zoomBy(1 / 1.2);
      if (e.key === "1" && e.shiftKey) return fit();
      if (e.key === "!") return fit();
      const t = TOOLS.find((x) => x.key.toLowerCase() === e.key.toLowerCase());
      if (t && (canWrite || !t.write)) setTool(t.id);
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.key === " ") setSpaceDown(false);
    };
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    return () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
    };
  }, [selected, canWrite, deleteItem, zoomBy, fit]);

  // Viewers can only look around.
  useEffect(() => {
    if (!canWrite && TOOLS.find((t) => t.id === tool)?.write) setTool("select");
  }, [canWrite, tool]);

  const selectedItem = selected ? items?.get(selected) : undefined;

  return (
    <div className="miro">
      <div className="board-area" ref={rootRef}>
        {size.w > 0 && (
          <Board
            cam={cam}
            setCam={setCam}
            size={size}
            tool={tool}
            setTool={setTool}
            ink={ink}
            selected={selected}
            setSelected={setSelected}
            editing={editing}
            setEditing={setEditing}
            spaceDown={spaceDown}
          />
        )}
      </div>

      {/* Top-left: app, board title, page menu */}
      <div className="panel top-left">
        <span className="logo">Collab POC</span>
        <span className="divider" />
        <BoardTitle canWrite={canWrite} />
        <span className="divider" />
        <PageNav current="canvas" user={USER} />
      </div>

      {/* Top-right: people and connection */}
      <div className="panel top-right">
        <People />
        <span className={`pill ${status}`}>{status}</span>
      </div>

      {(status === "forbidden" || notice) && (
        <div className="banner error floating" role="alert">
          {status === "forbidden"
            ? `Access denied${room.getAuthError() ? ` (${room.getAuthError()})` : ""}. This user has no permission for room ${room.id}.`
            : notice}
        </div>
      )}

      {/* Left: tools */}
      <div className="panel toolbar-left" role="toolbar" aria-label="Tools" aria-orientation="vertical">
        {TOOLS.map((t) => (
          <button
            key={t.id}
            className={tool === t.id ? "tool-btn on" : "tool-btn"}
            onClick={() => setTool(t.id)}
            disabled={t.write && !canWrite}
            title={`${t.label} (${t.key})`}
            aria-label={t.label}
            aria-pressed={tool === t.id}
          >
            {t.icon}
          </button>
        ))}
      </div>

      {/* Pen options, next to the toolbar */}
      {tool === "pen" && (
        <div className="panel pen-options" aria-label="Pen options">
          {INK_COLORS.map((c) => (
            <button
              key={c}
              className={c === ink.color ? "swatch on" : "swatch"}
              style={{ background: c }}
              onClick={() => setInk((i) => ({ ...i, color: c }))}
              aria-label={`Ink ${c}`}
            />
          ))}
          <span className="divider" />
          {PEN_WIDTHS.map((w) => (
            <button
              key={w}
              className={w === ink.width ? "width-btn on" : "width-btn"}
              onClick={() => setInk((i) => ({ ...i, width: w }))}
              aria-label={`Width ${w}`}
            >
              <span style={{ width: w + 4, height: w + 4 }} />
            </button>
          ))}
        </div>
      )}

      {/* Above the selected item: colours, bring to front, delete */}
      {selectedItem && canWrite && editing !== selected && (
        <SelectionBar
          item={selectedItem}
          cam={cam}
          onColor={(color) => patchItem(selected!, { color })}
          onFront={() => patchItem(selected!, { order: topZ + 1 })}
          onDelete={() => {
            deleteItem(selected!);
            setSelected(null);
          }}
        />
      )}

      {/* Bottom-right: zoom */}
      <div className="panel zoom">
        <button className="zoom-btn" onClick={() => zoomBy(1 / 1.2)} aria-label="Zoom out" title="Zoom out (-)">
          −
        </button>
        <button className="zoom-pct" onClick={() => setCam((c) => zoomAt(c, 1, size.w / 2, size.h / 2))} title="Reset to 100%">
          {Math.round(cam.z * 100)}%
        </button>
        <button className="zoom-btn" onClick={() => zoomBy(1.2)} aria-label="Zoom in" title="Zoom in (+)">
          +
        </button>
        <span className="divider" />
        <button className="zoom-btn" onClick={fit} aria-label="Fit to content" title="Fit to content (Shift+1)">
          <Icon d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
        </button>
      </div>

      <div className="hint muted small">
        {canWrite ? "Double-click to edit · Delete removes · " : "View only · "}Scroll to pan · Ctrl+scroll to zoom
      </div>
    </div>
  );
}

function BoardTitle({ canWrite }: { canWrite: boolean }) {
  const title = useStorage((root) => root.title);
  const setTitle = useMutation(({ storage }, value: string) => storage.set("title", value), []);
  return (
    <input
      className="board-title"
      value={title ?? ""}
      onChange={(e) => setTitle(e.target.value.slice(0, 80))}
      disabled={!canWrite}
      aria-label="Board title"
      size={Math.max(8, Math.min(32, (title ?? "").length + 1))}
    />
  );
}

function People() {
  const self = useSelf();
  const others = useOthers();
  return (
    <div className="avatars" aria-label="People on this board">
      {self && <Avatar name={self.info.name} color={self.info.color} you />}
      {others.map((o) => (
        <Avatar key={o.connectionId} name={o.info.name} color={o.info.color} />
      ))}
    </div>
  );
}

function SelectionBar({
  item,
  cam,
  onColor,
  onFront,
  onDelete,
}: {
  item: Entity;
  cam: Camera;
  onColor: (c: string) => void;
  onFront: () => void;
  onDelete: () => void;
}) {
  const b = bounds(item);
  const top = toScreen(cam, { x: b.x + b.w / 2, y: b.y });
  const colors =
    item.entityType === "PostIt"
      ? STICKY_COLORS
      : item.entityType === "Text" || item.entityType === "Stroke"
        ? INK_COLORS
        : SHAPE_COLORS;
  return (
    <div className="panel selection-bar" style={{ left: top.x, top: Math.max(8, top.y - 58) }}>
      {colors.map((c) => (
        <button
          key={c}
          className={c === item.color ? "swatch on" : "swatch"}
          style={{ background: c }}
          onClick={() => onColor(c)}
          aria-label={`Colour ${c}`}
        />
      ))}
      <span className="divider" />
      <button className="bar-btn" onClick={onFront} title="Bring to front">
        <Icon d="M8 8h12v12H8zM4 16V4h12" />
      </button>
      <button className="bar-btn danger" onClick={onDelete} title="Delete (Del)">
        <Icon d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13" />
      </button>
    </div>
  );
}

function Avatar({ name, color, you }: { name: string; color: string; you?: boolean }) {
  return (
    <span className={`avatar${you ? " you" : ""}`} style={{ background: color }} title={you ? `${name} (you)` : name}>
      {name.charAt(0).toUpperCase()}
    </span>
  );
}

function Icon({ d }: { d: string }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}
