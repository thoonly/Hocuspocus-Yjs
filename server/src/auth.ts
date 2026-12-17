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
  perms: RoomPermissions;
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

export async function issueToken(
  user: { id: string; info: UserInfo },
  perms: RoomPermissions,
  roles: string[] = [],
): Promise<string> {
  return new SignJWT({ info: user.info, perms, roles })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(config.issuer)
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime(`${config.tokenTtlSeconds}s`)
    .sign(key);
}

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
  const perms = payload.perms as RoomPermissions | undefined;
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
    typeof perms !== "object" ||
    perms === null
  ) {
    throw new AuthError("token-invalid");
  }
  for (const granted of Object.values(perms)) {
    if (!Array.isArray(granted) || !granted.every((p) => VALID_PERMISSIONS.has(p))) {
      throw new AuthError("token-invalid");
    }
  }

  return {
    user: { id: payload.sub, name: info.name, color: info.color },
    perms,
    roles: roles as string[],
  };
}

export const toPermission = (access: Access): Permission =>
  access === "write" ? "room:write" : "room:read";
