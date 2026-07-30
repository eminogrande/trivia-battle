/**
 * Serialization boundary.
 *
 * Payment arrival times are `bigint` nanoseconds, because that is the only type
 * that can order two arrivals 40µs apart without lying about it. But `bigint` has
 * no JSON representation and `JSON.stringify` throws on it outright, so every place
 * the arena writes state to disk or sends it over MCP has to go through here.
 *
 * BigInts become decimal *strings* rather than numbers: an arrival timestamp can
 * exceed 2^53 and silently losing precision on the value that decides who gets paid
 * would be much worse than a slightly awkward type on the wire.
 */

export function jsonSafe<T>(value: T): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [String(k), jsonSafe(v)]));
  if (value instanceof Set) return [...value].map(jsonSafe);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined) continue;
    out[k] = jsonSafe(v);
  }
  return out;
}

/** `JSON.stringify` that cannot throw on a bigint. */
export function stringify(value: unknown, indent?: number): string {
  return JSON.stringify(jsonSafe(value), null, indent);
}
