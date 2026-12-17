import * as Y from "yjs";
import { type CommandContext, CommandError, type Commands, requireRole } from "./commands.ts";
import type { Guard, RuleContext } from "./guard.ts";

/**
 * Demo rules: an approval workflow on the "todos" array.
 *
 *   draft --submit--> pending --approve--> approved
 *     ^                  |                    |
 *     +------ reopen ----+--------------------+      (approvers only)
 *
 * Direct document writes (what any client can do) may only create draft items and
 * edit draft items. `status`, `approvedBy` and `approvedAt` belong to the server:
 * they change only through the commands below. Pending and approved items are
 * locked, so what an approver approves is exactly what they reviewed.
 */

const FIELDS = new Set(["id", "text", "done", "status", "approvedBy", "approvedAt"]);
const STATUSES = new Set(["draft", "pending", "approved"]);
const MAX_ITEMS = 100;
const MAX_TEXT = 200;
const APPROVER = "approver";

type Item = Record<string, unknown>;
const isItem = (v: unknown): v is Item => typeof v === "object" && v !== null && !Array.isArray(v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function checkShape(item: Item): string | null {
  for (const key of Object.keys(item)) {
    if (!FIELDS.has(key)) return `unknown field "${key}"`;
  }
  if (typeof item.id !== "string" || item.id.length < 1 || item.id.length > 64) return "invalid id";
  if (typeof item.text !== "string" || item.text.trim().length < 1 || item.text.length > MAX_TEXT) {
    return `text must be 1-${MAX_TEXT} characters`;
  }
  if (typeof item.done !== "boolean") return "done must be true or false";
  if (typeof item.status !== "string" || !STATUSES.has(item.status)) return "invalid status";
  return null;
}

function checkNew(item: Item): string | null {
  const shape = checkShape(item);
  if (shape) return shape;
  if (item.status !== "draft" || "approvedBy" in item || "approvedAt" in item) {
    return "new items must start as drafts";
  }
  return null;
}

function checkChanged(old: Item, item: Item): string | null {
  const shape = checkShape(item);
  if (shape) return shape;
  for (const field of ["status", "approvedBy", "approvedAt"]) {
    if (!same(old[field], item[field])) {
      return `${field} is controlled by the server; use the submit/approve/reopen commands`;
    }
  }
  if (old.status !== "draft") return `${String(old.status)} items are locked`;
  return null;
}

export const todoGuard: Guard<{ todos: unknown[] }> = {
  governs: { todos: "array" },

  validate({ todos: before }, { todos: after }, ctx: RuleContext) {
    const old = new Map<string, Item>();
    for (const t of before) if (isItem(t) && typeof t.id === "string") old.set(t.id, t);

    const seen = new Set<string>();
    for (const item of after) {
      if (!isItem(item)) return "items must be objects";
      if (typeof item.id !== "string") return "invalid id";
      if (seen.has(item.id)) return "duplicate id";
      seen.add(item.id);

      const prev = old.get(item.id);
      if (prev && same(prev, item)) continue; // untouched: not re-judged (old data stays readable)
      const problem = prev ? checkChanged(prev, item) : checkNew(item);
      if (problem) return problem;
    }

    for (const [id, prev] of old) {
      if (seen.has(id)) continue;
      // Deleting a draft is fine; removing reviewed work needs the approver role.
      if (prev.status !== "draft" && !ctx.roles.includes(APPROVER)) {
        return `only approvers can delete ${String(prev.status)} items`;
      }
    }

    if (after.length > before.length && after.length > MAX_ITEMS) return `at most ${MAX_ITEMS} items`;
    return null;
  },
};

function findTodo(ctx: CommandContext, args: unknown): Y.Map<unknown> {
  const id = isItem(args) ? args.id : undefined;
  if (typeof id !== "string") throw new CommandError("Missing item id");
  const todos = ctx.document.getArray<unknown>("todos");
  const todo = todos.toArray().find((t) => t instanceof Y.Map && t.get("id") === id);
  if (!(todo instanceof Y.Map)) throw new CommandError("Item not found");
  return todo;
}

function transition(
  ctx: CommandContext,
  args: unknown,
  from: string[],
  apply: (todo: Y.Map<unknown>) => void,
) {
  const todo = findTodo(ctx, args);
  const status = todo.get("status");
  if (typeof status !== "string" || !from.includes(status)) {
    throw new CommandError(`Not possible while the item is ${String(status)}`);
  }
  // Runs on the live document as a server-originated change: it reaches every
  // client and is persisted, and does not go through the guard.
  ctx.document.transact(() => apply(todo), { source: "local", context: { user: ctx.user } });
}

export const todoCommands: Commands = {
  submit: (args, ctx) =>
    transition(ctx, args, ["draft"], (todo) => todo.set("status", "pending")),

  approve: (args, ctx) => {
    requireRole(ctx, APPROVER);
    transition(ctx, args, ["pending"], (todo) => {
      todo.set("status", "approved");
      // Trusted values: taken from the verified token, never from the client.
      todo.set("approvedBy", ctx.user.id);
      todo.set("approvedAt", Date.now());
    });
  },

  reopen: (args, ctx) => {
    requireRole(ctx, APPROVER);
    transition(ctx, args, ["pending", "approved"], (todo) => {
      todo.set("status", "draft");
      todo.delete("approvedBy");
      todo.delete("approvedAt");
    });
  },
};
