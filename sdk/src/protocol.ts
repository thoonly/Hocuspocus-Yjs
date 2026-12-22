/**
 * Wire protocol shared by the server and the client SDK.
 * Keep this file dependency-free: the server imports it directly.
 */

export type Json =
  | string
  | number
  | boolean
  | null
  | Json[]
  | { [key: string]: Json | undefined };

export type JsonObject = { [key: string]: Json | undefined };

/** Name of the top-level Y.Map that holds the LiveObject storage root. */
export const STORAGE_ROOT = "storage";

/** Same idea as Liveblocks' `room:read` / `room:write`. */
export type Permission = "room:read" | "room:write";

/**
 * Room-id pattern -> permissions. A trailing `*` is a prefix wildcard,
 * e.g. `"demo-*": ["room:write"]`.
 */
export type RoomPermissions = Record<string, Permission[]>;

export type UserInfo = {
  name: string;
  color: string;
  /** http(s) URL of a picture. */
  avatar?: string;
};

export interface SessionUser extends UserInfo {
  id: string;
}

/** What the client reads out of its own access token. */
export interface TokenSession extends SessionUser {
  /** Free-form role names granted by your auth endpoint, e.g. "approver". */
  roles: string[];
}

/** What the server stamps on every awareness state, so clients cannot spoof identity. */
export interface StampedUser extends SessionUser {
  canWrite: boolean;
}

/** Client -> server stateless frame (broadcast event). */
export interface EventFrameIn {
  t: "event";
  event: Json;
}

/** Server -> clients stateless frame; `from` is filled in by the server. */
export interface EventFrameOut {
  t: "event";
  from: SessionUser;
  /** The sender's connection, as in `others`; -1 if it never published presence. */
  connectionId: number;
  event: Json;
}

/** Client -> server: ask the server to run a named, server-side action. */
export interface CommandFrameIn {
  t: "command";
  id: string;
  name: string;
  args: Json;
}

/** Server -> the caller only. */
export interface CommandFrameOut {
  t: "command-result";
  id: string;
  ok: boolean;
  error?: string;
}

/**
 * The server rejects a client update that breaks the room's rules by closing that
 * client's connection to the room. Hocuspocus delivers only the close *reason* text
 * to the client (not a numeric code), so violations are recognised by this prefix
 * on the reason; the rest of the reason says what rule was broken. The SDK reacts
 * by resetting its local copy.
 */
export const RULE_VIOLATION_PREFIX = "rule-violation: ";

/** Numeric code attached on the server side (visible in server hooks/logs only). */
export const CLOSE_RULE_VIOLATION = 4422;

/** Reasons the server can give when it refuses a connection. */
export type AuthFailureReason = "token-invalid" | "token-expired" | "forbidden" | "room-full";

export const LIMITS = {
  /** Max size of a broadcast event payload, in bytes. */
  maxEventBytes: 16 * 1024,
} as const;
