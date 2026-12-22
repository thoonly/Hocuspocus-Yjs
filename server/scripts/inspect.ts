/**
 * Decode the Yjs binary state stored in SQLite and print it as JSON.
 *
 *   npm run inspect -w server                 # list rooms
 *   npm run inspect -w server -- <room>       # dump one room
 *   npm run inspect -w server -- --all        # dump every room
 *
 * Opens the database read-only, so it is safe to run while the server is up
 * (it sees what has been persisted, i.e. up to ~1s behind live edits).
 */
import { DatabaseSync } from "node:sqlite";
import * as Y from "yjs";
import { config } from "../src/config.ts";
import { docToJSON } from "../src/doc-json.ts";

const db = new DatabaseSync(process.env.DB_PATH ?? config.dbPath, { readOnly: true });

/** Latest row per room (the extension appends; the newest rowid wins). */
function load(name: string): Uint8Array | undefined {
  const row = db
    .prepare(`SELECT data FROM documents WHERE name = ? ORDER BY rowid DESC LIMIT 1`)
    .get(name) as { data: Uint8Array } | undefined;
  return row?.data;
}

function dump(name: string) {
  const data = load(name);
  if (!data) {
    console.error(`No room named "${name}"`);
    process.exitCode = 1;
    return;
  }
  const doc = new Y.Doc();
  Y.applyUpdate(doc, data);
  console.log(`# ${name}  (${data.byteLength} bytes)`);
  console.log(JSON.stringify(docToJSON(doc), null, 2));
}

const arg = process.argv[2];
const rooms = (
  db.prepare(`SELECT name, MAX(length(data)) AS bytes FROM documents GROUP BY name`).all() as {
    name: string;
    bytes: number;
  }[]
);

if (!arg) {
  console.log("Rooms (pass a name, or --all):");
  for (const r of rooms) console.log(`  ${r.name}  (${r.bytes} bytes)`);
} else if (arg === "--all") {
  for (const r of rooms) dump(r.name);
} else {
  dump(arg);
}
db.close();
