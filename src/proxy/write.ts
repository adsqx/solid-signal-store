// Both proxy views enter here. A JSON write must not materialize a callable node,
// allocate a Solid signal, or expose a raw container to the snapshot planner.
import { isValidPath } from '../internal/path';
import { ownValue } from '../internal/util';
import type { ProxyContext, StoreMutator } from './types';

export const childPath = (parent: string, key: string): string => parent ? `${parent}.${key}` : key;

export function peek(mutator: StoreMutator, path: string): unknown {
  return mutator.peek ? mutator.peek(path) : mutator.read(path);
}

/** Keep the two delete spellings distinguishable to devtools and strict mode. */
export function writeNode(ctx: ProxyContext, parent: string, key: string | symbol, value: unknown, remove = false): boolean {
  if (typeof key === 'symbol') return false;
  const { mutator, engine, opts } = ctx;
  const path = childPath(parent, key);
  if (value === undefined && opts.strictDeleteUndefined) {
    throw new Error(`strict: ${remove ? 'delete' : 'set undefined'} ${path}`);
  }
  if (opts.strictInvalidPath && !isValidPath(path)) throw new Error(`strict: invalid path ${path}`);

  engine.wakeMutation(value === undefined ? mutator.delete(path) : mutator.write(path, ownValue(value)));
  if (remove) mutator.emitDevAction({ type: 'DELETE', payload: { path } });
  else mutator.emitDevAction({ type: 'SET_VALUE', payload: { path, value } });
  return true;
}

/** Keep native mutation results and devtools events identical on both surfaces. */
export function dispatchArray(ctx: ProxyContext, path: string, method: string, args: unknown[], current?: unknown): unknown {
  const { mutator, surface } = ctx;
  mutator.emitDevAction({ type: 'ARRAY_DISPATCH', payload: { path, method, args } });
  return surface.arrayOp?.call(mutator, path, method, args, current);
}
