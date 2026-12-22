import type { User } from "./users-db.ts";

/**
 * DEMO ONLY. Seed data for an empty `users` table (see SEED_DEMO_USERS). There is no password
 * check anywhere: anyone who can reach POST /api/auth can claim to be any user in the table.
 *
 * In a real app, /api/auth is *your* backend endpoint: it checks the user's
 * real session (cookie / JWT / SSO) and only then calls `issueToken` with the
 * permissions and roles that user should have.
 */
export const DEMO_USERS: readonly User[] = [
  // Can edit, and is the only demo user allowed to approve items.
  {
    id: "alice",
    info: { name: "Alice", color: "#e5484d" },
    perms: { "demo-*": ["room:write"] },
    roles: ["approver"],
  },
  {
    id: "bob",
    info: { name: "Bob", color: "#3e63dd" },
    perms: { "demo-*": ["room:write"] },
    roles: [],
  },
  {
    id: "carol",
    info: { name: "Carol (viewer)", color: "#30a46c" },
    perms: { "demo-*": ["room:read"] },
    roles: [],
  },
  // Has no access to `demo-*` rooms: used to demonstrate a rejected connection.
  {
    id: "mallory",
    info: { name: "Mallory", color: "#f76b15" },
    perms: { "private-*": ["room:write"] },
    roles: [],
  },
];

export const MAX_TEST_USERS = 99;

/** DEMO ONLY. `user-01`, `user-02`, ...: up to 99 users who may write in `demo-*` rooms. */
export const testUsers = (count: number): User[] =>
  Array.from({ length: count }, (_, i) => {
    const number = String(i + 1).padStart(2, "0");
    return {
      id: `user-${number}`,
      // steps of the golden angle, so neighbours look different
      info: { name: `User ${number}`, color: hueToHex(((i + 1) * 137.5) % 360) },
      perms: { "demo-*": ["room:write"] },
      roles: [],
    };
  });

/** A readable mid-tone of the given hue. */
function hueToHex(hue: number): string {
  const channel = (n: number) => {
    const k = (n + hue / 30) % 12;
    const value = 0.45 - 0.3 * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(value * 255).toString(16).padStart(2, "0");
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}
