import { useHocuspocusSyncStatus } from "@collab-poc/sdk/react";
import { ROOM_ID, USER, useOthers, useSelf, useStatus } from "../collab.ts";
import { PageNav } from "./PageNav.tsx";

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
  // From @hocuspocus/provider-react: are our local edits acknowledged by the server yet?
  const saving = useHocuspocusSyncStatus() === "syncing";

  return (
    <header className="header" data-cursor-anchor="header">
      <div>
        <div className="title-row">
          <h1>Collab POC</h1>
          <PageNav current="sdk" user={USER} />
        </div>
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
        {self?.canWrite && (status === "synced" || status === "connected") && (
          <span className="muted small save-state">{saving ? "Saving…" : "All changes saved"}</span>
        )}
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
