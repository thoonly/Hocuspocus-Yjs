import Collaboration from "@tiptap/extension-collaboration";
import CollaborationCaret from "@tiptap/extension-collaboration-caret";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useEffect } from "react";
import { useRoom, useSelf } from "../collab.ts";

/** Waits for our identity (from the access token) so the caret gets the right name/color. */
export function NotesEditor() {
  const self = useSelf();
  if (!self) return <p className="muted">Loading…</p>;
  return <Editor name={self.info.name} color={self.info.color} canWrite={self.canWrite} />;
}

function Editor({ name, color, canWrite }: { name: string; color: string; canWrite: boolean }) {
  const room = useRoom();

  const editor = useEditor(
    {
      extensions: [
        // Yjs provides undo/redo for collaborative editing; disable the built-in one.
        StarterKit.configure({ undoRedo: false }),
        // `room.doc` / `room.provider` are the escape hatch to the raw Yjs + Hocuspocus objects.
        Collaboration.configure({ document: room.doc, field: "notes" }),
        CollaborationCaret.configure({ provider: room.provider, user: { name, color } }),
      ],
      editable: canWrite,
      // CollaborationCaret writes to Yjs awareness when the editor is created. Doing that
      // during render would update other components (e.g. the avatar list) mid-render.
      immediatelyRender: false,
    },
    [room, name, color],
  );

  // Viewers (room:read) get a read-only editor. The server enforces it as well.
  useEffect(() => {
    editor?.setEditable(canWrite);
  }, [editor, canWrite]);

  return <EditorContent editor={editor} className="editor" />;
}
