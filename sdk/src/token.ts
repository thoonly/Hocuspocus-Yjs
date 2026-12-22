import type { TokenSession } from "./protocol.ts";

/**
 * Reads the user out of an access token so the client can show "who am I"
 * before the first round trip. This does NOT verify anything: the server
 * verifies the signature, and stamps the identity other users see. Treat
 * `roles` as a hint for the UI only; the server enforces them.
 */
export function decodeSession(token: string): TokenSession {
  const body = token.split(".")[1];
  if (!body) throw new Error("Malformed access token");

  const b64 = body.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  const claims = JSON.parse(new TextDecoder().decode(bytes)) as {
    sub?: string;
    info?: { name?: string; color?: string; avatar?: string };
    roles?: unknown;
  };

  if (!claims.sub || !claims.info?.name || !claims.info.color) {
    throw new Error("Access token is missing user info");
  }
  const roles = Array.isArray(claims.roles)
    ? claims.roles.filter((r): r is string => typeof r === "string")
    : [];
  const { name, color, avatar } = claims.info;
  return { id: claims.sub, name, color, ...(avatar ? { avatar } : {}), roles };
}
