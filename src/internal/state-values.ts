import { isBranch, ownValue } from './util';

// Plain array arguments retain native by-reference semantics. A live state view,
// however, must never be embedded as a moving pointer into the same or another store.
export const stateViews = new WeakMap<object, () => unknown>();

export function arrayValue<T>(value: T): T {
  if (!isBranch(value)) return value;
  const read = stateViews.get(value);
  return read ? ownValue(read()) as T : value;
}

/** State-view mutators also accept plain wrappers containing other state views. */
export function unwrapState(value: unknown, seen?: WeakSet<object>): unknown {
  if (!isBranch(value)) return value;
  if (stateViews.has(value)) return arrayValue(value);
  if (seen?.has(value)) return value;
  let out = value as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    const inner = (value as Record<string, unknown>)[key];
    if (!isBranch(inner)) continue;
    (seen ??= new WeakSet()).add(value);
    const next = unwrapState(inner, seen);
    seen.delete(value);
    if (next === inner) continue;
    if (out === value) out = Array.isArray(value) ? (value.slice() as unknown as Record<string, unknown>) : { ...out };
    out[key] = next;
  }
  return out;
}
