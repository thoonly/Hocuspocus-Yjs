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
