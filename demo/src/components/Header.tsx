import { ROOM_ID, USER, useOthers, useSelf, useStatus } from "../collab.ts";

const USERS = [
  { id: "alice", label: "Alice" },
  { id: "bob", label: "Bob" },
  { id: "carol", label: "Carol (viewer)" },
  { id: "mallory", label: "Mallory (no access)" },
];

export function Header() {
  const status = useStatus();
  const self = useSelf();
  const others = useOthers();

  return (
    <header className="header" data-cursor-anchor="header">
      <div>
        <h1>Collab POC</h1>
        <p className="muted small">
          room <code>{ROOM_ID}</code> · you are <strong>{USER}</strong>
          {self && !self.canWrite ? " (read-only)" : ""}
          {self?.roles.length ? ` · roles: ${self.roles.join(", ")}` : ""}
        </p>
      </div>

      <nav className="switcher" aria-label="Switch demo user">
        {USERS.map((u) => (
          <a
            key={u.id}
            href={`?user=${u.id}&room=${ROOM_ID}`}
            className={u.id === USER ? "active" : undefined}
          >
            {u.label}
          </a>
        ))}
      </nav>

      <div className="right">
        <div className="avatars" aria-label="People in this room">
          {self && <Avatar name={self.info.name} color={self.info.color} you />}
          {others.map((o) => (
            <Avatar key={o.connectionId} name={o.info.name} color={o.info.color} />
          ))}
        </div>
        <span className={`pill ${status}`}>{status}</span>
      </div>
    </header>
  );
}

function Avatar({ name, color, you }: { name: string; color: string; you?: boolean }) {
  return (
    <span
      className={`avatar${you ? " you" : ""}`}
      style={{ background: color }}
      title={you ? `${name} (you)` : name}
    >
      {name.charAt(0).toUpperCase()}
    </span>
  );
}
