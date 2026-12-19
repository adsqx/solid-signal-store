/**
 * SolidStore.ts — the store orchestrator (CreateStore + SignalStore parity).
 * Owns the raw data, the root commit and the dev lifecycle, and wires createSolidProxy over the
 * narrow StoreMutator contract. jsnq operations live in store-jsnq.ts, array dispatch in
 * array/array-ops.ts, the named registry in registry.ts and the dev bus in dev-service.ts.
 */
import { batch, createMemo, type Accessor } from 'solid-js';
import {
  cloneJsonData,
  deleteJsonPath,
  readJsonPath,
  writeJsonPath,
  writeJsonPathValue,
  type JsonMutationResult,
} from '@adsq/jsnq/data-engine';
import { createSolidProxy } from '../proxy/solid-proxy';
import { WAKE_MODE_BRANCH, isWakeMode, type SolidProxyOptions, type SolidWakeMode, type StoreMutator } from '../proxy/types';
import { arrayOp, isMutationMethod, queryArray, type ArrayOpHost } from '../array/array-ops';
import { createArrayChain } from '../array/array-chain';
import { deleteResult, ownValue } from '../internal/util';
import {
  EMPTY_DEV_STREAM,
  publishDev,
  type DevStream,
  type SolidDevtoolsAdapter,
  type StoreDevToolsAction,
} from './dev-service';
import { OwnedSolidState } from './owned-state';
import type { Draft, SolidLiveQuery, SolidStoreOptions, SolidStoreProxy, SolidStoreReactivity } from './types';
import { destroyRegistered, registerStore, unregisterStore } from './registry';
import { createProjectionObservable, type ProjectionObservableOptions } from './rx-interop';
import { commitRoot, createLiveQuery, mutate, pipe, runQuery, type JsnqHost } from './store-jsnq';

export class SolidStore<T extends object = Record<string, unknown>> {
  readonly store: SolidStoreProxy<T>; // the callable proxied reactive root (full surface via traps)
  private data: T;
  private readonly owned?: OwnedSolidState<T>;
  private name: string;
  readonly #registryName: string; // the name it was registered under, even after enableDevTools renames it
  private devActive = false;
  private readonly opts: SolidStoreOptions;
  private reactivity?: SolidStoreReactivity; // installed by createSolidProxy via bindReactivity
  _wakeParentsOnChange = false; // read live by the wake engine, so wakeUp(mode) can switch at runtime
  private devService?: SolidDevtoolsAdapter;
  private destroyed = false;
  // One host object shared with the jsnq / array modules (built once, no per-call closures).
  readonly #host: JsnqHost & ArrayOpHost;

  /** Plain-JSON write view of the whole store (same object as `store.$draft`): typed as `Draft<T>`, reads are untracked, writes go through the store. */
  get draft(): Draft<T> { return (this.store as unknown as { $draft: Draft<T> }).$draft; }

  /** Action stream (subscribe for SET_VALUE/MUTATE/DELETE/PROXY_METRICS events). */
  get devAction$(): DevStream { return this.devService?.action$ ?? EMPTY_DEV_STREAM; }
  /** Read/history stream (excludes PROXY_METRICS, parity with Angular readAction$). */
  get devReadAction$(): DevStream { return this.devService?.readAction$ ?? EMPTY_DEV_STREAM; }

  /** Called by createSolidProxy so the store can wake proxy-owned signals. */
  bindReactivity(api: SolidStoreReactivity): void { this.reactivity = api; }

  constructor(initial: T, name = 'default', opts: SolidStoreOptions = {}) {
    this.name = this.#registryName = name;
    this.opts = opts;
    this.devService = opts.devtools;
    this.data = cloneJsonData(initial ?? ({} as T));
    if (opts.mutationMode === 'copy-on-write') this.owned = new OwnedSolidState(this.data);
    this._wakeParentsOnChange = !!this.owned || (opts.wakeParentsOnChange ?? false);

    const pOpts: SolidProxyOptions = {
      strictInvalidPath: opts.strict?.invalidPath,
      strictDeleteUndefined: opts.strict?.deleteUndefined,
      ...(opts._onSignalUpdate ? { _onSignalUpdate: opts._onSignalUpdate } : {}),
    };
    this.store = createSolidProxy<SolidStoreProxy<T>>(this as unknown as StoreMutator, pOpts);

    const self = this;
    this.#host = {
      opts,
      store: this.store,
      preciseSplice: !!opts.preciseMutationWake,
      get tracking() { return self.devActive; },
      get reactivity() { return self.reactivity; },
      get wakeParents() { return self._wakeParentsOnChange; },
      read: (path) => self.read(path),
      batch,
      emitDevAction: (action) => self.emitDevAction(action),
      get data() { return self.data; },
      ...(this.owned ? {
        replaceRoot: (value: unknown) => this.setValueOnly('', value),
        ownArray: (array: unknown[]) => this.owned!.ownArray(array),
      } : {}),
      wake: (results) => self.reactivity?.wakeMutations(results),
      commit: (path, value) => self.#assign(path, value),
      commitBranch: (path, value) => self.#commit(path, value),
      setValueOnly: (path, value) => this.setValueOnly(path, value),
    };

    // Replace only after cloning and proxy initialization have succeeded.
    destroyRegistered(name);
    registerStore(name, this);
  }

  // Raw-data write + signal wake + devtools emit (what the proxy set trap does). Ignores the root path.
  #assign(p: string, v: unknown): void {
    if (!p) {
      // Only a root-array method uses the array commit host without a path.
      if (this.owned && Array.isArray(this.data) && Array.isArray(v)) this.#commit('', v);
      return;
    }
    if (this.owned) batch(() => this.reactivity?.wakeMutation(this.write(p, v)));
    else this.reactivity?.wakeMutation(writeJsonPath(this.data, p, v));
    this.emitDevAction({ type: 'SET_VALUE', payload: { path: p, value: v } });
  }

  #commit(p: string, v: unknown): void {
    if (p) this.#assign(p, v);
    else commitRoot(this.#host, v);
  }

  private setValueOnly(path: string, value: unknown): void {
    if (!this.owned) {
      writeJsonPathValue(this.data, path, value);
      return;
    }
    this.owned.setValueOnly(path, value);
    this.data = this.owned.data;
  }

  // StoreMutator contract (wired to the proxy) + the public surface the proxy traps call.
  peek(path: string): unknown { return readJsonPath(this.data, path ?? ''); }
  observe(value: unknown): void { this.owned?.observe(value); }
  get ownsSnapshots(): boolean { return this.owned !== undefined; }
  read(path: string): unknown {
    const value = readJsonPath(this.data, path ?? '');
    this.owned?.observe(value);
    return value;
  }
  write(path: string, value: unknown): JsonMutationResult {
    if (!this.owned) return writeJsonPath(this.data, path ?? '', value);
    const result = this.owned.write(path ?? '', value);
    this.data = this.owned.data;
    return result;
  }
  batch<T>(fn: () => T): T { return batch(fn); }
  delete(path: string): JsonMutationResult {
    if (!path) return deleteResult('', this.data, true, true);
    if (!this.owned) return deleteJsonPath(this.data, path);
    const result = this.owned.delete(path);
    this.data = this.owned.data;
    return result;
  }
  prefetch(pathPrefix: string): void { this.peek(pathPrefix); }
  emitDevAction(action: StoreDevToolsAction): void {
    if (this.devActive) publishDev(this.devService, this.name, action);
  }
  cleanupPath(path: string): void {
    this.emitDevAction({ type: 'CLEANUP', payload: { path, cleanedPaths: [path], cleanedCount: 1 } });
  }
  readStore(path = ''): unknown { return this.read(path); }
  setValue(path: string, value: unknown): void { this.#assign(path ?? '', ownValue(value)); }
  deleteValue(path: string): void {
    if (!path) return;
    if (this.owned) batch(() => this.reactivity?.wakeMutation(this.delete(path)));
    else this.reactivity?.wakeMutation(this.delete(path));
    this.emitDevAction({ type: 'DELETE', payload: { path } });
  }

  // Array dispatch from the proxy (store.users.push etc.) and its query surface.
  arrayOp(path: string, method: string, args: unknown[] = [], current?: unknown): unknown {
    if (!this.owned) return arrayOp(this.#host, path, method, args, current);
    const result = arrayOp(this.#host, path, method, args, isMutationMethod(method) ? this.peek(path) : current);
    this.owned.observe(result);
    return result;
  }
  query(path: string, val: unknown, method: string, ...args: unknown[]): unknown {
    return queryArray(this.read(path), val, method, args);
  }

  // jsnq: mutate / pipe / one-shot and reactive queries (same where(...) DSL)
  mutate(path: string, ...ops: any[]): unknown {
    const result = mutate(this.#host, path ?? '', ops);
    this.observe(result);
    return result;
  }
  pipe(path: string, ...ops: any[]): any { return pipe(this.#host, path ?? '', ops); }

  /** One-shot snapshot query: matched values. */
  $query(path: string, ...ops: any[]): unknown[] { return runQuery(this.#host, path ?? '', ops, 'all') as unknown[]; }
  /** One-shot snapshot query returning the first match (or null). */
  $queryOne(path: string, ...ops: any[]): unknown { return runQuery(this.#host, path ?? '', ops, 'first'); }
  /** Reactive query: recomputes when the queried branch changes. Callable + subscribable. */
  $liveQuery(path: string, ...ops: any[]): SolidLiveQuery<unknown[]> {
    return createLiveQuery<unknown[]>(this.#host, path ?? '', ops, 'all');
  }
  /** Reactive single-match query (first match, reactive). */
  $liveQueryOne(path: string, ...ops: any[]): SolidLiveQuery<unknown> {
    return createLiveQuery<unknown>(this.#host, path ?? '', ops, 'first');
  }

  array(path: string, ...args: any[]): any { return createArrayChain(path || (args[0] ?? ''), this.#host); }

  select<TOut>(project: (state: SolidStoreProxy<T>) => TOut, options?: ProjectionObservableOptions<TOut>) {
    return createProjectionObservable(() => project(this.store), options);
  }
  computedOf<TOut>(project: (state: SolidStoreProxy<T>) => TOut): Accessor<TOut> {
    return createMemo(() => project(this.store));
  }

  // Devtools + lifecycle (parity)
  enableDevTools(storeName?: string, _showVisualizer = true): void {
    this.devActive = true;
    if (storeName) this.name = storeName;
    this.emitDevAction({ type: 'DEVTOOLS_ENABLED', payload: { storeName: this.name } });
  }

  attachDevtools(devtools: SolidDevtoolsAdapter): void {
    if (this.devService === devtools) return;
    this.devService?.destroy();
    this.devService = devtools;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    batch(() => Object.keys(this.data ?? {}).forEach((k) => this.cleanupPath(k)));
    unregisterStore(this.#registryName, this);
    this.emitDevAction({ type: 'STORE_DESTROYED', payload: { storeName: this.name } });
    this.devActive = false;
    this.reactivity?.destroy();
    this.reactivity = undefined;
    this.devService?.destroy();
    this.devService = undefined;
  }

  /** Emits a PROXY_METRICS snapshot (parity with Angular's emitProxyMetrics) when devtools are active; throttling is the caller's. */
  emitProxyMetrics(): void {
    if (!this.devActive) return;
    const metrics = this.reactivity?.getProxyMetrics?.();
    if (metrics) this.devService?.emitProxyMetrics(this.name, metrics);
  }

  returnStore(): SolidStoreProxy<T> { return this.store; }

  get _internalData() { this.observe(this.data); return this.data; }

  /** Wake granularity: wakeUp('grained') dirties only the exact path (default), wakeUp('container') also its parents, wakeUp('a.b.c', 'leaf') wakes one branch. */
  setWakeMode(mode: SolidWakeMode): void { this.wakeUp(mode); }

  wakePath(path: string, mode: SolidWakeMode = 'grained'): void { this.wakeUp(path, mode); }

  wakeUp(mode: SolidWakeMode): void;
  wakeUp(path: string, mode?: SolidWakeMode): void;
  wakeUp(pathOrMode: string, mode?: SolidWakeMode): void {
    if (mode === undefined && isWakeMode(pathOrMode)) {
      this._wakeParentsOnChange = !!this.owned || WAKE_MODE_BRANCH[pathOrMode];
      return;
    }
    this.reactivity?.wakeSignalPath(pathOrMode, mode ?? 'grained');
  }
}

export function createSolidStore<T extends object>(
  initial: T,
  name = 'default',
  options?: SolidStoreOptions
): SolidStore<T> {
  return new SolidStore<T>(initial, name, options);
}
