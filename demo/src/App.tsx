import { Cursors } from "./components/Cursors.tsx";
import { Header } from "./components/Header.tsx";
import { NotesEditor } from "./components/NotesEditor.tsx";
import { ProjectCard } from "./components/ProjectCard.tsx";
import { Reactions } from "./components/Reactions.tsx";
import { Todos } from "./components/Todos.tsx";
import { ToastProvider, useToast } from "./components/Toasts.tsx";
import { ROOM_ID, RoomProvider, initialStorage, useRejectionListener, useRoom, useStatus } from "./collab.ts";

export function App() {
  return (
    // Outside RoomProvider on purpose: the room's subtree remounts after a reset.
    <ToastProvider>
      <RoomProvider
        id={ROOM_ID}
        initialPresence={{ cursor: null }}
        initialStorage={initialStorage}
        fallback={<p className="center muted">Entering room…</p>}
      >
        <Room />
      </RoomProvider>
    </ToastProvider>
  );
}

function Room() {
  const status = useStatus();
  const room = useRoom();
  const toast = useToast();

  // The server rejected a change for breaking the room's rules; the room has
  // already reset to the server's state.
  useRejectionListener(({ reason }) =>
    toast(`Rejected by the server: ${reason}. Your copy was reset to the server's state.`, "error"),
  );

  return (
    <>
      <Header />
      {status === "forbidden" ? (
        <div className="banner error">
          Access denied{room.getAuthError() ? ` (${room.getAuthError()})` : ""}. This user has no
          permission for room <code>{room.id}</code>.
        </div>
      ) : (
        <main className="grid">
          <section className="card wide" data-cursor-anchor="project">
            <h2>Project (LiveObject)</h2>
            <p className="muted small">
              Storage: a <code>LiveObject</code> with a <code>LiveList</code> of tags and a{" "}
              <code>LiveMap</code> of stars. Each field merges on its own; read with{" "}
              <code>useStorage(selector)</code>.
            </p>
            <ProjectCard />
          </section>
          <section className="card" data-cursor-anchor="todos">
            <h2>Shared to-do list</h2>
            <p className="muted small">
              Storage: a <code>Y.Array</code> of <code>Y.Map</code>s. Viewers can read but not edit.
            </p>
            <Todos />
          </section>
          <section className="card" data-cursor-anchor="reactions">
            <h2>Reactions</h2>
            <p className="muted small">
              Broadcast events: sent to everyone <em>else</em>, with a server-verified sender.
            </p>
            <Reactions />
          </section>
          <section className="card wide" data-cursor-anchor="notes">
            <h2>Shared notes</h2>
            <p className="muted small">
              Rich text via Tiptap on the same Yjs document, with remote carets.
            </p>
            <NotesEditor />
          </section>
        </main>
      )}
      <Cursors />
    </>
  );
}
