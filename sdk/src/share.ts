/**
 * `next`, but with every part that equals the matching part of `prev` replaced by the old
 * reference. Returns `prev` itself when nothing changed. For JSON-like values.
 */
export function share<T>(prev: unknown, next: T): T {
  if (Object.is(prev, next)) return next;
  if (typeof prev !== "object" || typeof next !== "object" || prev === null || next === null) {
    return next;
  }
  if (Array.isArray(prev) !== Array.isArray(next)) return next;
  const before = prev as Record<string, unknown>;
  const out = (Array.isArray(next) ? [...next] : { ...next }) as Record<string, unknown>;
  const keys = Object.keys(out);
  let same = keys.length === Object.keys(before).length;
  for (const key of keys) {
    out[key] = share(before[key], out[key]);
    if (!Object.hasOwn(before, key) || out[key] !== before[key]) same = false;
  }
  return (same ? prev : out) as T;
}
