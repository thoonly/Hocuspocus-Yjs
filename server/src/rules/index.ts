import { matchesRoom } from "../auth.ts";
import type { Commands } from "./commands.ts";
import type { Guard } from "./guard.ts";
import { todoCommands, todoGuard } from "./todos.ts";

export interface RuleSet {
  /** Room id pattern; a trailing `*` is a prefix wildcard (same syntax as permissions). */
  pattern: string;
  guard: Guard<any>;
  commands: Commands;
}

/**
 * Which rules apply to which rooms. Rooms that match nothing are unrestricted
 * (any `room:write` user may write anything), exactly as before.
 */
export const ruleSets: RuleSet[] = [
  { pattern: "demo-*", guard: todoGuard, commands: todoCommands },
];

export const rulesFor = (room: string): RuleSet | undefined =>
  ruleSets.find((r) => matchesRoom(r.pattern, room));
