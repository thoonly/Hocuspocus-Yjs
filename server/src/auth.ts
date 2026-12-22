import { SignJWT, errors, jwtVerify } from "jose";
import type {
  AuthFailureReason,
  Permission,
  RoomPermissions,
  SessionUser,
  UserInfo,
} from "../../sdk/src/protocol.ts";
import { config } from "./config.ts";

const key = new TextEncoder().encode(config.authSecret);

const VALID_PERMISSIONS = new Set<string>(["room:read", "room:write"]);
const COLOR_RE = /^#[0-9a-f]{6}$/i;

export type Access = "read" | "write";

export interface Session {
  user: SessionUser;
  /**
   * Room permissions written into the token (an *access token*: the token decides).
   * `null` for an *identity token*: the server decides from the room registry.
   */
  perms: RoomPermissions | null;
  /** Free-form role names from the auth endpoint (e.g. "approver"), used by room rules. */
  roles: string[];
}

const ROLE_RE = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_ROLES = 8;

/**
 * Thrown from `onAuthenticate`; `reason` is delivered to the client verbatim.
 * Deliberately not an `Error`: Hocuspocus logs every thrown Error with a stack
 * trace, and a rejected login is routine. (Same shape as its own `Forbidden`.)
 */
export class AuthError {
  constructor(public reason: AuthFailureReason) {}
}

/** `"demo-*"` matches `"demo-1"`; anything else must match exactly. */
export function matchesRoom(pattern: string, room: string): boolean {
  return pattern.endsWith("*")
    ? room.startsWith(pattern.slice(0, -1))
    : pattern === room;
}

/** Highest access the permissions grant for this room, or null for none. */
export function resolveAccess(
  perms: RoomPermissions,
  room: string,
): Access | null {
  let access: Access | null = null;
  for (const [pattern, granted] of Object.entries(perms)) {
    if (!matchesRoom(pattern, room)) continue;
    if (granted.includes("room:write")) return "write";
    if (granted.includes("room:read")) access = "read";
  }
  return access;
}

/**
 * Signs a token for `user`. With `perms` it is an access token: it grants exactly those rooms,
 * and the room registry is not consulted. With `perms: null` it is an identity token: it says
 * who the user is, and each room's registry entry decides what they may do.
 */
export async function issueToken(
  user: { id: string; info: UserInfo },
  perms: RoomPermissions | null,
  roles: string[] = [],
): Promise<string> {
  return new SignJWT(perms === null ? { info: user.info, roles } : { info: user.info, perms, roles })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(config.issuer)
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime(`${config.tokenTtlSeconds}s`)
    .sign(key);
}

const isAvatarUrl = (v: unknown) =>
  typeof v === "string" && v.length <= 2048 && /^https?:\/\//i.test(v);

export async function verifyToken(token: string): Promise<Session> {
  let payload;
  try {
    ({ payload } = await jwtVerify(token, key, {
      algorithms: ["HS256"],
      issuer: config.issuer,
    }));
  } catch (err) {
    throw new AuthError(
      err instanceof errors.JWTExpired ? "token-expired" : "token-invalid",
    );
  }

  const info = payload.info as Partial<UserInfo> | undefined;
  const perms = (payload.perms ?? null) as RoomPermissions | null;
  const roles = payload.roles ?? [];
  if (
    !Array.isArray(roles) ||
    roles.length > MAX_ROLES ||
    !roles.every((r) => typeof r === "string" && ROLE_RE.test(r))
  ) {
    throw new AuthError("token-invalid");
  }
  if (
    typeof payload.sub !== "string" ||
    typeof info?.name !== "string" ||
    typeof info.color !== "string" ||
    !COLOR_RE.test(info.color) ||
    (perms !== null && (typeof perms !== "object" || Array.isArray(perms)))
  ) {
    throw new AuthError("token-invalid");
  }
  for (const granted of Object.values(perms ?? {})) {
    if (!Array.isArray(granted) || !granted.every((p) => VALID_PERMISSIONS.has(p))) {
      throw new AuthError("token-invalid");
    }
  }

  const { avatar } = info;
  if (avatar !== undefined && !isAvatarUrl(avatar)) throw new AuthError("token-invalid");

  return {
    user: { id: payload.sub, name: info.name, color: info.color, ...(avatar ? { avatar } : {}) },
    perms,
    roles: roles as string[],
  };
}

export const toPermission = (access: Access): Permission =>
  access === "write" ? "room:write" : "room:read";
