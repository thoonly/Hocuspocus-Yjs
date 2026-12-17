import { useCallback, useState } from "react";
import { useBroadcastEvent, useEventListener } from "../collab.ts";

const EMOJIS = ["👍", "❤️", "🎉", "🚀"];

interface Floating {
  key: number;
  emoji: string;
  from: string;
  left: number;
}

let nextKey = 0;

export function Reactions() {
  const broadcast = useBroadcastEvent();
  const [floating, setFloating] = useState<Floating[]>([]);

  const show = useCallback((emoji: string, from: string) => {
    const item: Floating = { key: nextKey++, emoji, from, left: 8 + Math.random() * 80 };
    setFloating((f) => [...f, item]);
    setTimeout(() => setFloating((f) => f.filter((x) => x.key !== item.key)), 2400);
  }, []);

  // Events from other people. Your own are not echoed back by the server...
  useEventListener(({ user, event }) => {
    if (event.type === "reaction") show(event.emoji, user.name);
  });

  return (
    <div className="reactions">
      <div className="row">
        {EMOJIS.map((emoji) => (
          <button
            key={emoji}
            className="emoji"
            onClick={() => {
              broadcast({ type: "reaction", emoji });
              show(emoji, "You"); // ...so show your own locally.
            }}
          >
            {emoji}
          </button>
        ))}
      </div>
      <div className="float-area" aria-live="polite">
        {floating.map((f) => (
          <span key={f.key} className="float" style={{ left: `${f.left}%` }}>
            {f.emoji}
            <small>{f.from}</small>
          </span>
        ))}
      </div>
    </div>
  );
}
