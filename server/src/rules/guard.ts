import type { Document } from "@hocuspocus/server";
import * as Y from "yjs";
import type { SessionUser } from "../../../sdk/src/protocol.ts";
import type { Access } from "../auth.ts";

export interface RuleContext {
  room: string;
  user: SessionUser;
  roles: readonly string[];
  access: Access;
}

export type GovernedKind = "array" | "map";

/**
 * Rules for one kind of room.
 *
 * `validate` is state based, like Firestore security rules: it sees the governed
 * data as plain JSON before and after the incoming update and returns a reason
 * to reject it, or null to allow it. Because it compares states (not operations)
 * it cannot be bypassed by how a client encodes its update.
 *
 * Only the top-level types listed in `governs` are checked. Everything else in
 * the room (for example a rich-text editor's fragment) passes through untouched
 * and costs nothing.
 */
export interface Guard<S extends Record<string, unknown> = Record<string, unknown>> {
  governs: { [K in keyof S & string]: GovernedKind };
  validate(before: S, after: S, ctx: RuleContext): string | null;
}

/**
 * A private copy of a live document, kept identical by mirroring every update the
 * live document integrates (from clients, server commands, or anything else).
 * An incoming update is applied here first; the live document only gets it if the
 * rules pass. After a rejection the copy is polluted, so the caller discards it and
 * a fresh one is built from the live document on the next check.
 */
class Shadow {
  private readonly doc = new Y.Doc();
  private readonly types: Record<string, Y.AbstractType<any>> = {};
  private version = 0;
  private cached: { version: number; value: Record<string, unknown> } | null = null;

  constructor(
    private readonly live: Document,
    governs: Record<string, GovernedKind>,
  ) {
    // Define the governed types before loading state so they get the right class.
    for (const [name, kind] of Object.entries(governs)) {
      const type = kind === "array" ? this.doc.getArray(name) : this.doc.getMap(name);
      type.observeDeep(() => this.version++);
      this.types[name] = type;
    }
    Y.applyUpdate(this.doc, Y.encodeStateAsUpdate(live));
    live.on("update", this.mirror);
  }

  private mirror = (update: Uint8Array) => {
    Y.applyUpdate(this.doc, update);
  };

  private snapshot(): Record<string, unknown> {
    if (this.cached?.version !== this.version) {
      const value: Record<string, unknown> = {};
      for (const [name, type] of Object.entries(this.types)) value[name] = type.toJSON();
      this.cached = { version: this.version, value };
    }
    return this.cached.value;
  }

  /** Returns a rejection reason, or null. The update is left applied to this copy. */
  check(
    update: Uint8Array,
    validate: (before: any, after: any) => string | null,
  ): string | null {
    const before = this.snapshot();
    const versionBefore = this.version;
    Y.applyUpdate(this.doc, update);
    if (this.version === versionBefore) return null; // touches nothing governed
    return validate(before, this.snapshot());
  }

  destroy() {
    this.live.off("update", this.mirror);
    this.doc.destroy();
  }
}

/** Runs guards against incoming updates, keeping one shadow copy per live document. */
export class GuardRunner {
  private shadows = new WeakMap<Document, Shadow>();

  check(
    document: Document,
    guard: Guard,
    update: Uint8Array,
    ctx: RuleContext,
  ): string | null {
    let shadow = this.shadows.get(document);
    if (!shadow) {
      shadow = new Shadow(document, guard.governs);
      this.shadows.set(document, shadow);
    }

    let reason: string | null;
    try {
      reason = shadow.check(update, (before, after) => guard.validate(before, after, ctx));
    } catch (err) {
      this.dispose(document); // e.g. a malformed update: do not trust the copy
      throw err;
    }
    if (reason !== null) this.dispose(document);
    return reason;
  }

  dispose(document: Document) {
    this.shadows.get(document)?.destroy();
    this.shadows.delete(document);
  }
}
