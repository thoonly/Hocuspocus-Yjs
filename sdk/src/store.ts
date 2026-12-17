import type * as Y from "yjs";

/** The shape React's `useSyncExternalStore` wants. */
export interface Store<T> {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => T;
}

export interface RebindableStore<T> extends Store<T> {
  /** Re-read the type from `getType()` (the room swapped its Y.Doc) and notify. */
  rebind(): void;
}

/**
 * Immutable JSON snapshot of a Yjs type that only changes identity when the
 * type (or anything nested inside it) changes.
 *
 * It observes for the lifetime of the type on purpose: observing only while
 * subscribed would let the cached snapshot go stale between subscriptions.
 */
export function createYStore<T>(getType: () => Y.AbstractType<any>): RebindableStore<T> {
  const listeners = new Set<() => void>();
  let type = getType();
  let snapshot = type.toJSON() as T;
  let dirty = false;

  const onChange = () => {
    dirty = true;
    listeners.forEach((l) => l());
  };
  type.observeDeep(onChange);

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getSnapshot() {
      if (dirty) {
        snapshot = type.toJSON() as T;
        dirty = false;
      }
      return snapshot;
    },
    rebind() {
      type.unobserveDeep(onChange);
      type = getType();
      type.observeDeep(onChange);
      onChange();
    },
  };
}
