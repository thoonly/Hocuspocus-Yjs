import type { RoomPermissions, UserInfo } from "../../sdk/src/protocol.ts";

/**
 * DEMO ONLY. There is no password check anywhere: anyone who can reach
 * POST /api/auth can claim to be any of these users.
 *
 * In a real app, /api/auth is *your* backend endpoint: it checks the user's
 * real session (cookie / JWT / SSO) and only then calls `issueToken` with the
 * permissions and roles that user should have. Replace `DEMO_USERS` with that lookup.
 */
export interface DemoUser {
  id: string;
  info: UserInfo;
  perms: RoomPermissions;
  /** Free-form roles. The demo room rules use "approver". */
  roles: string[];
}

export const DEMO_USERS = new Map<string, DemoUser>([
  [
    // Can edit, and is the only demo user allowed to approve items.
    "alice",
    {
      id: "alice",
      info: { name: "Alice", color: "#e5484d" },
      perms: { "demo-*": ["room:write"] },
      roles: ["approver"],
    },
  ],
  [
    "bob",
    {
      id: "bob",
      info: { name: "Bob", color: "#3e63dd" },
      perms: { "demo-*": ["room:write"] },
      roles: [],
    },
  ],
  [
    "carol",
    {
      id: "carol",
      info: { name: "Carol (viewer)", color: "#30a46c" },
      perms: { "demo-*": ["room:read"] },
      roles: [],
    },
  ],
  [
    // Has no access to `demo-*` rooms: used to demonstrate a rejected connection.
    "mallory",
    {
      id: "mallory",
      info: { name: "Mallory", color: "#f76b15" },
      perms: { "private-*": ["room:write"] },
      roles: [],
    },
  ],
]);
