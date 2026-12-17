import Collaboration from "@tiptap/extension-collaboration";
import CollaborationCaret from "@tiptap/extension-collaboration-caret";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useHocuspocusProvider } from "@collab-poc/sdk/react";
import { useEffect } from "react";
import { useSelf } from "../collab.ts";

/** Waits for our identity (from the access token) so the caret gets the right name/color. */
export function NotesEditor() {
  const self = useSelf();
  if (!self) return <p className="muted">Loading…</p>;
  return <Editor name={self.info.name} color={self.info.color} canWrite={self.canWrite} />;
}

function Editor({ name, color, canWrite }: { name: string; color: string; canWrite: boolean }) {
  // The official @hocuspocus/provider-react hook: <RoomProvider> fills its context
  // with the room's provider, so Tiptap code written for provider-react works as-is.
  const provider = useHocuspocusProvider();

  const editor = useEditor(
    {
      extensions: [
        // Yjs provides undo/redo for collaborative editing; disable the built-in one.
        StarterKit.configure({ undoRedo: false }),
        Collaboration.configure({ document: provider.document, field: "notes" }),
        CollaborationCaret.configure({ provider, user: { name, color } }),
      ],
      editable: canWrite,
      // CollaborationCaret writes to Yjs awareness when the editor is created. Doing that
      // during render would update other components (e.g. the avatar list) mid-render.
      immediatelyRender: false,
    },
    [provider, name, color],
  );

  // Viewers (room:read) get a read-only editor. The server enforces it as well.
  useEffect(() => {
    editor?.setEditable(canWrite);
  }, [editor, canWrite]);

  return <EditorContent editor={editor} className="editor" />;
}
