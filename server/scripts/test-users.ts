// Create (or remove) test users who may write in demo-* rooms: user-01, user-02, ...
//
//   npm run test-users                 add 20
//   npm run test-users -- --count 50   add 50
//   npm run test-users -- --remove     remove every user this script can create
//
// Works on the server's own database (DB_PATH), also while the server is running.
// Like the demo users, they have no password: local testing only.
import { parseArgs } from "node:util";
import Database from "better-sqlite3";
import { config } from "../src/config.ts";
import { DEMO_USERS, MAX_TEST_USERS, testUsers } from "../src/demo-users.ts";
import { openUsersDb } from "../src/users-db.ts";

if (process.env.NODE_ENV === "production") throw new Error("test users are for local testing only");

const { values: args } = parseArgs({
  options: {
    count: { type: "string", default: "20" },
    remove: { type: "boolean", default: false },
  },
});
const count = Number(args.count);
if (!Number.isInteger(count) || count < 1 || count > MAX_TEST_USERS) {
  throw new Error(`--count must be a whole number from 1 to ${MAX_TEST_USERS}`);
}

const db = new Database(config.dbPath);
db.pragma("busy_timeout = 5000");
// Same seed as the server: it only seeds an empty table, so running this first must not skip it.
const users = openUsersDb(db, config.seedDemoUsers ? DEMO_USERS : []);

if (args.remove) {
  const { changes } = db.prepare("DELETE FROM users WHERE id GLOB 'user-[0-9][0-9]'").run();
  console.log(`removed ${changes} test users`);
} else {
  const added = users.addAll(testUsers(count));
  console.log(`added ${added} test users, ${count - added} already there (${config.dbPath})`);
}
db.close();
