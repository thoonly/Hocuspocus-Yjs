import { type FormEvent, useState } from "react";
import * as Y from "yjs";
import { USER, type Todo, useCommand, useMutation, useRoom, useSelf, useStorageArray } from "../collab.ts";
import { useToast } from "./Toasts.tsx";

const findIndex = (todos: Y.Array<Y.Map<unknown>>, id: string) =>
  todos.toArray().findIndex((t) => t.get("id") === id);

export function Todos() {
  const todos = useStorageArray<Todo>("todos");
  const self = useSelf();
  const canWrite = self?.canWrite ?? false;
  const isApprover = self?.roles.includes("approver") ?? false;
  const command = useCommand();
  const toast = useToast();
  const [text, setText] = useState("");

  // Direct writes: allowed by the server's rules only for *draft* items.
  // Each todo is its own Y.Map, so changes to different items never clobber each other.
  const add = useMutation(({ getArray }, value: string) => {
    const todo = new Y.Map<unknown>();
    todo.set("id", crypto.randomUUID());
    todo.set("text", value);
    todo.set("done", false);
    todo.set("status", "draft"); // the server rejects any other starting status
    getArray("todos").push([todo]);
  }, []);

  const toggle = useMutation(({ getArray }, id: string) => {
    const list = getArray<Y.Map<unknown>>("todos");
    const todo = list.get(findIndex(list, id));
    todo?.set("done", !todo.get("done"));
  }, []);

  const remove = useMutation(({ getArray }, id: string) => {
    const list = getArray<Y.Map<unknown>>("todos");
    const i = findIndex(list, id);
    if (i >= 0) list.delete(i, 1);
  }, []);

  // Workflow transitions are NOT document writes: the server checks who is asking
  // and what state the item is in, makes the change itself, and stamps "approved by".
  const run = (name: "submit" | "approve" | "reopen", id: string) =>
    command(name, { id }).catch((err: Error) => toast(err.message, "error"));

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const value = text.trim();
    if (!value) return;
    add(value);
    setText("");
  };

  if (!todos) return <p className="muted">Loading…</p>;

  return (
    <>
      <form onSubmit={onSubmit} className="row">
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={canWrite ? "Add a to-do…" : "Read-only: you can't add items"}
          disabled={!canWrite}
          maxLength={200}
        />
        <button type="submit" disabled={!canWrite || !text.trim()}>
          Add
        </button>
      </form>

      {todos.length === 0 ? (
        <p className="muted">Nothing yet.</p>
      ) : (
        <ul className="todos">
          {todos.map((t) => {
            const draft = t.status === "draft";
            return (
              <li key={t.id} className={t.done ? "done" : undefined}>
                <label>
                  <input
                    type="checkbox"
                    checked={t.done}
                    disabled={!canWrite || !draft}
                    onChange={() => toggle(t.id)}
                  />
                  <span>{t.text}</span>
                </label>
                <div className="actions">
                  <span className={`badge ${t.status}`}>
                    {t.status}
                    {t.approvedBy ? ` · ${t.approvedBy}` : ""}
                  </span>
                  {draft && canWrite && (
                    <button className="small-btn" onClick={() => run("submit", t.id)}>
                      Submit
                    </button>
                  )}
                  {t.status === "pending" && isApprover && (
                    <button className="small-btn" onClick={() => run("approve", t.id)}>
                      Approve
                    </button>
                  )}
                  {!draft && isApprover && (
                    <button className="small-btn secondary" onClick={() => run("reopen", t.id)}>
                      Reopen
                    </button>
                  )}
                  <button
                    className="ghost"
                    onClick={() => remove(t.id)}
                    disabled={!canWrite || (!draft && !isApprover)}
                    aria-label={`Delete ${t.text}`}
                  >
                    ✕
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <p className="muted small rules">
        {isApprover
          ? "You are an approver: you can approve or reopen submitted items."
          : "Only approvers can approve. Submitted items are locked until reviewed."}
      </p>
      {canWrite && <CheatButton />}
    </>
  );
}

/**
 * Deliberately breaks the rules: approves an item by writing straight into the Yjs
 * document, skipping the SDK and the UI. The server rejects it, nobody else ever
 * sees it, and this client resets to the server's state.
 */
function CheatButton() {
  const room = useRoom();
  const toast = useToast();

  return (
    <button
      className="danger"
      onClick={() => {
        const todos = room.doc.getArray<Y.Map<unknown>>("todos");
        const target = todos.toArray().find((t) => t.get("status") !== "approved");
        if (!target) return toast("Add an item first, then try to cheat on it.");
        target.set("status", "approved");
        target.set("approvedBy", USER);
      }}
    >
      Try to cheat: approve an item by editing the document directly
    </button>
  );
}
