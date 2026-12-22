import type { Extension } from "@hocuspocus/server";
import * as Y from "yjs";
import {
  LiveObject,
  type Lson,
  type PlainLson,
  _checkLson,
  _storageRoot,
  fromPlainLson,
  toPlainLson,
} from "../../sdk/src/live.ts";
import { STORAGE_ROOT } from "../../sdk/src/protocol.ts";

/** The room's Live storage in Liveblocks' typed JSON format. */
export function storageToPlainLson(doc: Y.Doc): PlainLson {
  return toPlainLson(_storageRoot(doc.getMap(STORAGE_ROOT)));
}

/**
 * Read Liveblocks' typed JSON (a LiveObject at the root) into the root keys to
 * store. Validates the whole tree first; throws a TypeError/Error naming the bad
 * path. Changes nothing.
 */
export function parseStorage(plain: unknown): [string, Lson][] {
  const next = fromPlainLson(plain);
  if (!(next instanceof LiveObject)) throw new TypeError("root: storage must be a LiveObject");
  const entries = Object.entries(next.toObject()) as [string, Lson][];
  for (const [key, value] of entries) _checkLson(value, key);
  return entries;
}

/**
 * Replace the room's whole Live storage, in one transaction: root keys missing
 * from `entries` are deleted. Pass the result of `parseStorage`.
 */
export function writeStorage(doc: Y.Doc, entries: [string, Lson][]): void {
  const root = _storageRoot(doc.getMap(STORAGE_ROOT));
  const keep = new Set(entries.map(([k]) => k));
  doc.transact(() => {
    for (const key of Object.keys(root.toObject())) if (!keep.has(key)) root.delete(key);
    for (const [key, value] of entries) root.set(key, value);
  });
}

/**
 * A Y.Doc as a plain object, for debugging. Live storage is shown in
 * Liveblocks' typed JSON format; other top-level types as raw Yjs JSON.
 *
 * After applyUpdate, top-level types are untyped placeholders until you call
 * getMap/getArray/getText, and doc.toJSON() skips them. Guess the right one
 * from their contents.
 */
export function docToJSON(doc: Y.Doc): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, type] of doc.share) {
    if (key === STORAGE_ROOT) {
      out[key] = storageToPlainLson(doc);
    } else if (type._map.size > 0) {
      out[key] = doc.getMap(key).toJSON();
    } else if (type._start?.content instanceof Y.ContentString) {
      out[key] = doc.getText(key).toString();
    } else if (type._start?.content instanceof Y.ContentType) {
      const inner = (type._start.content as Y.ContentType).type;
      out[key] =
        inner instanceof Y.XmlElement || inner instanceof Y.XmlText
          ? doc.getXmlFragment(key).toString()
          : doc.getArray(key).toJSON();
    } else {
      out[key] = doc.getArray(key).toJSON();
    }
  }
  return out;
}

/** Prints each room as JSON whenever it is stored (at most about once a second per room). */
export function logDocumentsExtension(): Extension {
  return {
    extensionName: "log-documents",
    async afterStoreDocument({ document, documentName, clientsCount }) {
      console.log(
        `[doc] ${documentName} stored (${clientsCount} client(s)):\n` +
          JSON.stringify(docToJSON(document), null, 2),
      );
    },
  };
}
