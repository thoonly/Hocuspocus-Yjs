import type { Document } from "@hocuspocus/server";
import type { Json } from "../../../sdk/src/protocol.ts";
import type { RuleContext } from "./guard.ts";

/** Throw this from a command to refuse it; the message is sent back to the caller. */
export class CommandError extends Error {}

export interface CommandContext extends RuleContext {
  document: Document;
}

/**
 * A server-authoritative action. Clients never write the fields a command owns;
 * they ask, the server checks who is asking and what state the room is in, and
 * the server itself makes the change (so it can also stamp trusted values such as
 * "approved by").
 */
export type CommandHandler = (args: Json, ctx: CommandContext) => void | Promise<void>;

export type Commands = Record<string, CommandHandler>;

export const requireRole = (ctx: RuleContext, role: string) => {
  if (!ctx.roles.includes(role)) {
    throw new CommandError(`Only users with the "${role}" role can do this`);
  }
};
