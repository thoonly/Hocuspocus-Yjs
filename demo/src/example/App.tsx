/**
 * The standard @hocuspocus/provider-react example, running against this repo's server.
 *
 * Unlike the main demo, it does NOT use @collab-poc/sdk: <HocuspocusRoom> creates and
 * owns its own provider. Changes from the upstream example are marked "CHANGED", and
 * are what this server requires:
 *   - a token: the server refuses connections without one (onAuthenticate);
 *   - a `demo-*` room name: the demo users are only allowed into rooms matching it;
 *   - read-only handling: viewers (carol) can't edit. The server ignores their edits
 *     anyway, but without this their own screen would silently diverge.
 */
import {
  HocuspocusProviderWebsocketComponent,
  HocuspocusRoom,
  useHocuspocusAwareness,
  useHocuspocusConnectionStatus,
  useHocuspocusEvent,
  useHocuspocusProvider,
} from "@hocuspocus/provider-react";
import Collaboration from "@tiptap/extension-collaboration";
import CollaborationCaret from "@tiptap/extension-collaboration-caret";
import { EditorContent, useEditor } from "@tiptap/react";
import { StarterKit } from "@tiptap/starter-kit";
import { useEffect, useState } from "react";
import { PageNav } from "../components/PageNav.tsx";

const HTTP_URL = import.meta.env.VITE_COLLAB_HTTP_URL ?? "http://localhost:1234";
const WS_URL = import.meta.env.VITE_COLLAB_WS_URL ?? "ws://127.0.0.1:1234";

// Demo-only "login", same as the main demo: ?user=alice|bob|carol|mallory.
const params = new URLSearchParams(location.search);
const USER = params.get("user") ?? "alice";
// CHANGED: was "example-document". The demo users only have access to `demo-*` rooms.
const ROOM = params.get("room") ?? "demo-example-document";

// CHANGED: added. Called on every (re)connect, so the token is always fresh.
async function fetchToken(): Promise<string> {
  const res = await fetch(`${HTTP_URL}/api/auth`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ room: ROOM, user: USER }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `Auth endpoint answered ${res.status}`);
  }
  return ((await res.json()) as { token: string }).token;
}

function Editor() {
  const provider = useHocuspocusProvider();
  const status = useHocuspocusConnectionStatus();
  const users = useHocuspocusAwareness();

  // CHANGED: added. Editable only once the server has granted write access.
  const [canWrite, setCanWrite] = useState(provider.authorizedScope === "read-write");
  useHocuspocusEvent("authenticated", ({ scope }) => setCanWrite(scope === "read-write"));

  const editor = useEditor({
    extensions: [
      StarterKit.configure({ undoRedo: false }),
      Collaboration.configure({ document: provider.document }),
      CollaborationCaret.configure({
        provider,
        // The server replaces the awareness `user` with the verified identity from
        // the token, so other people see this user's real name and colour, not these.
        user: { name: "John Doe", color: "#ffcc00" },
      }),
    ],
    // CHANGED: added. The caret extension writes to awareness when the editor is
    // created; doing that during render updates `users` mid-render (React warns).
    immediatelyRender: false,
    editable: false, // CHANGED: see canWrite
  });

  useEffect(() => {
    editor?.setEditable(canWrite);
  }, [editor, canWrite]);

  return (
    <>
      <header className="example-status">
        <span>
          Status: {status}
          {canWrite ? "" : " (read-only)"}
        </span>
        <span>{users.length} online</span>
      </header>
      <EditorContent editor={editor} className="editor" />
    </>
  );
}

export function App() {
  // CHANGED: added, so a refused user (e.g. ?user=mallory) sees why instead of a blank page.
  const [authError, setAuthError] = useState<string | null>(null);

  return (
    <main className="example">
      <div className="title-row">
        <h1>Collab POC</h1>
        <PageNav current="example" user={USER} />
      </div>
      <p className="muted small">
        <code>@hocuspocus/provider-react</code> example · room <code>{ROOM}</code> · you are{" "}
        <strong>{USER}</strong>
      </p>
      {authError && <div className="banner error">Access denied: {authError}</div>}

      <HocuspocusProviderWebsocketComponent url={WS_URL}>
        <HocuspocusRoom
          name={ROOM}
          token={fetchToken}
          onAuthenticated={() => setAuthError(null)}
          onAuthenticationFailed={({ reason }) => setAuthError(reason)}
        >
          <Editor />
        </HocuspocusRoom>
      </HocuspocusProviderWebsocketComponent>
    </main>
  );
}
