import { useEffect } from "react";
import { useOthers, useUpdateMyPresence } from "../collab.ts";

/** Everyone else's pointer, drawn over the whole page. Presence = Yjs awareness. */
export function Cursors() {
  const others = useOthers();
  const updateMyPresence = useUpdateMyPresence();

  useEffect(() => {
    let frame = 0;
    let next: { x: number; y: number } | null = null;

    // At most one presence update per animation frame.
    const send = (cursor: { x: number; y: number } | null) => {
      next = cursor;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        updateMyPresence({ cursor: next });
      });
    };

    const onMove = (e: PointerEvent) =>
      send({ x: e.clientX / window.innerWidth, y: e.clientY / window.innerHeight });
    const onLeave = () => send(null);

    window.addEventListener("pointermove", onMove);
    document.documentElement.addEventListener("mouseleave", onLeave);
    return () => {
      window.removeEventListener("pointermove", onMove);
      document.documentElement.removeEventListener("mouseleave", onLeave);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [updateMyPresence]);

  return (
    <div className="cursor-layer" aria-hidden="true">
      {others.map((o) =>
        o.presence.cursor ? (
          <div
            key={o.connectionId}
            className="cursor"
            style={{
              left: `${o.presence.cursor.x * 100}%`,
              top: `${o.presence.cursor.y * 100}%`,
              color: o.info.color,
            }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
              <path d="M4 2l16 9-7 2-3 7z" />
            </svg>
            <span className="cursor-label" style={{ background: o.info.color }}>
              {o.info.name}
            </span>
          </div>
        ) : null,
      )}
    </div>
  );
}
