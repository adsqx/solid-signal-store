// `api.state` and `$draft`: a plain-JSON write view over the store. Reads peek at the raw data (never subscribe) and
// hand out draft proxies for objects/arrays; writes, deletes and array mutators route through the
// same write path as the callable proxy, so wakes and devtools events
// are exactly those of `store.a.b = v`. Each proxy reads its path's CURRENT value on every access.

import { GenerationalCache, isForbiddenSegment } from '@adsq/jsnq/data-engine';
import { isMutationMethod, RETURNS_SELF } from '../array/array-ops';
import { isBranch } from '../internal/util';
import { stateViews, unwrapState } from '../internal/state-values';
import { childPath, dispatchArray, peek, writeNode } from './write';
import type { ProxyContext } from './types';

// A property is one segment. Never reinterpret a literal key as a path into another branch.
function assertStateKey(key: string): void {
  if (!key || /[.\\\[]/.test(key)) throw new TypeError('Ambiguous state key: ' + JSON.stringify(key));
}

const HAS_OWN = Object.prototype.hasOwnProperty;

interface View { readonly proxy: object; readonly array: boolean }
// Keep the root identity stable even after the bounded path cache rolls over.
interface ViewCache { root?: View; paths?: GenerationalCache<View> }
const CACHES = new WeakMap<ProxyContext, ViewCache>();

function viewOf(ctx: ProxyContext, path: string, value: unknown): unknown {
  if (!isBranch(value)) return value;
  const array = Array.isArray(value);
  let cache = CACHES.get(ctx);
  if (!cache) CACHES.set(ctx, cache = {});
  const hit = path ? cache.paths?.get(path) : cache.root;
  if (hit && hit.array === array) return hit.proxy;
  const proxy = new Proxy(array ? [] : {}, new DraftHandler(ctx, path));
  stateViews.set(proxy, () => peek(ctx.mutator, path));
  if (path) (cache.paths ??= new GenerationalCache<View>(1024)).set(path, { proxy, array });
  else cache.root = { proxy, array };
  return proxy;
}

/** The draft view rooted at `path` (a primitive value is returned as is). */
export const draftView = (ctx: ProxyContext, path: string): unknown => viewOf(ctx, path, peek(ctx.mutator, path));

class DraftHandler implements ProxyHandler<object> {
  constructor(private readonly ctx: ProxyContext, private readonly path: string) {}

  // The current value at this path; a proxy whose path changed kind (object <-> array) views as empty.
  private cur(target: object): object {
    const value = peek(this.ctx.mutator, this.path);
    return isBranch(value) && Array.isArray(value) === Array.isArray(target) ? value : target;
  }

  private mutate(method: string) {
    return (...args: unknown[]): unknown => {
      for (let i = 0; i < args.length; i++) args[i] = unwrapState(args[i]);
      const result = dispatchArray(this.ctx, this.path, method, args);
      return RETURNS_SELF.has(method) ? draftView(this.ctx, this.path) : result;
    };
  }

  get(target: object, key: string | symbol): unknown {
    const cur = this.cur(target);
    if (typeof key === 'symbol') return Reflect.get(cur, key);
    if (isForbiddenSegment(key)) return undefined;
    if (Array.isArray(cur) && isMutationMethod(key)) return this.mutate(key);
    const value = (cur as Record<string, unknown>)[key];
    // Inherited members (Array.prototype.find, ...) are returned as is and run over this proxy.
    if (!isBranch(value) || !HAS_OWN.call(cur, key)) return value;
    assertStateKey(key);
    return viewOf(this.ctx, childPath(this.path, key), value);
  }

  set(_: object, key: string | symbol, value: unknown): boolean {
    if (typeof key === 'string') assertStateKey(key);
    // ownValue in writeNode copies nested plain data once. For a live view copy from
    // its source directly, without walking a proxy for every field in the subtree.
    const view = isBranch(value) && stateViews.get(value);
    return writeNode(this.ctx, this.path, key, view ? view() : value);
  }

  deleteProperty(_: object, key: string | symbol): boolean {
    if (typeof key === 'string') assertStateKey(key);
    return writeNode(this.ctx, this.path, key, undefined, true);
  }

  defineProperty(target: object, key: string | symbol, desc: PropertyDescriptor): boolean {
    return 'value' in desc ? this.set(target, key, desc.value) : false;
  }

  has(target: object, key: string | symbol): boolean { return Reflect.has(this.cur(target), key); }
  ownKeys(target: object): (string | symbol)[] { return Reflect.ownKeys(this.cur(target)); }
  preventExtensions(): boolean { return false; }

  getOwnPropertyDescriptor(target: object, key: string | symbol): PropertyDescriptor | undefined {
    const desc = Reflect.getOwnPropertyDescriptor(this.cur(target), key);
    // Non-configurable (array length) is reported as is; the rest as plain writable data properties.
    return !desc || desc.configurable === false ? desc : { ...desc, value: this.get(target, key), configurable: true };
  }
}
