/**
 * SolidStore.ts — the store orchestrator (CreateStore + SignalStore parity).
 * Owns the raw data, the root commit and the dev lifecycle, and wires createSolidProxy over the
 * narrow StoreMutator contract. jsnq operations live in store-jsnq.ts, array dispatch in
 * array/array-ops.ts, the named registry in registry.ts and the dev bus in dev-service.ts.
 */
import { createMemo, type Accessor } from 'solid-js';
import { createJsonPathPlan, type JsonMutationResult } from '@adsq/jsnq/data-engine';
import { createSolidProxy } from '../proxy/solid-proxy';
import { WAKE_MODE_BRANCH, isWakeMode, type SolidProxyOptions, type SolidWakeMode, type StoreMutator } from '../proxy/types';
import { arrayOp, isMutationMethod, queryArray, type ArrayOpHost } from '../array/array-ops';
import { createArrayChain } from '../array/array-chain';
import { batch } from '../internal/solid';
import { ownValue } from '../internal/util';
import {
  EMPTY_DEV_STREAM,
  hasDevListeners,
  publishDev,
  publishMetrics,
  releaseDevtools,
  type DevStream,
  type SolidDevtoolsAdapter,
  type StoreDevToolsAction,
} from './dev-service';
import { StoreData } from './store-data';
import type { ArrayItem, Draft, SolidLiveQuery, SolidStoreOptions, SolidStoreProxy, SolidStoreReactivity } from './types';
import { destroyRegistered, registerStore, unregisterStore } from './registry';
import { createProjectionObservable, type ProjectionObservableOptions } from './rx-interop';
import { commitRoot, createLiveQuery, mutate, pipe, runQuery, type JsnqHost } from './store-jsnq';

export class SolidStore<T extends object = Record<string, unknown>> {
  readonly store: SolidStoreProxy<T>; // the callable proxied reactive root (full surface via traps)
  private readonly data: StoreData<T>;
  private name: string;
  readonly #registryName: string | null; // the name it was registered under, even after enableDevTools renames it
  private devActive = false;
  private reactivity?: SolidStoreReactivity; // installed by createSolidProxy via bindReactivity
  _wakeParentsOnChange = false; // read live by the wake engine, so wakeUp(mode) can switch at runtime
  private devService?: SolidDevtoolsAdapter;
  private destroyed = false;
  // One host object shared with the jsnq / array modules (built once, no per-call closures).
  readonly #host: JsnqHost & ArrayOpHost;

  /** Live, untracked JSON view. Writes use the same path and wake rules as the callable proxy. */
  get state(): Draft<T> { return this.store.$draft as Draft<T>; }
  /** Backwards-compatible alias for `state`. */
  get draft(): Draft<T> { return this.state; }

  /** Action stream (subscribe for SET_VALUE/MUTATE/DELETE/PROXY_METRICS events). */
  get devAction$(): DevStream { return this.devService?.action$ ?? EMPTY_DEV_STREAM; }
  /** Read/history stream (excludes PROXY_METRICS, parity with Angular readAction$). */
  get devReadAction$(): DevStream { return this.devService?.readAction$ ?? EMPTY_DEV_STREAM; }

  /** Called by createSolidProxy so the store can wake proxy-owned signals. */
  bindReactivity(api: SolidStoreReactivity): void { this.reactivity = api; }

  constructor(initial: T, name: string | null = 'default', opts: SolidStoreOptions = {}) {
    this.#registryName = name;
    this.name = name ?? 'local';
    this.devService = opts.devtools;
    this.data = new StoreData(initial ?? ({} as T), opts.mutationMode === 'copy-on-write');
    this._wakeParentsOnChange = this.ownsSnapshots || (opts.wakeParentsOnChange ?? false);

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
      get data() { return self.data.root; },
      ...(this.ownsSnapshots ? {
        replaceRoot: (value: unknown) => this.data.setValueOnly('', value),
        ownArray: (array: unknown[]) => this.data.ownArray(array),
      } : {}),
      wake: (results) => self.reactivity?.wakeMutations(results),
      commit: (path, value) => self.#commit(path, value),
      setValueOnly: (path, value) => this.data.setValueOnly(path, value),
    };

    // Replace only after cloning and proxy initialization have succeeded.
    if (name !== null) {
      destroyRegistered(name);
      registerStore(name, this);
    }
  }

  // Array methods and JSNQ already own their values. Public setValue copies external input.
  #commit(path: string, value: unknown): void {
    if (!path) return commitRoot(this.#host, value);
    this.reactivity?.wakeMutation(this.write(path, value));
    this.emitDevAction({ type: 'SET_VALUE', payload: { path, value } });
  }

  // StoreMutator contract plus the public operations the proxy traps call.
  peek(path: string): unknown { return this.data.peek(path ?? ''); }
  observe(value: unknown): void { this.data.observe(value); }
  get ownsSnapshots(): boolean { return this.data.ownsSnapshots; }
  read(path: string): unknown {
    const value = this.peek(path);
    this.observe(value);
    return value;
  }
  write(path: string, value: unknown): JsonMutationResult { return this.data.write(path ?? '', value); }
  delete(path: string): JsonMutationResult { return this.data.delete(path); }
  /** The callback may ignore the argument. Writes are synchronous and nested batches flush together. */
  batch<R>(fn: (state: Draft<T>) => R): R { return batch(() => fn(this.state)); }
  prefetch(pathPrefix: string): void { createJsonPathPlan(pathPrefix); }
  emitDevAction(action: StoreDevToolsAction): void {
    if (this.devActive) publishDev(this.devService, this.name, action);
  }
  cleanupPath(path: string): void {
    this.emitDevAction({ type: 'CLEANUP', payload: { path, cleanedPaths: [path], cleanedCount: 1 } });
  }
  readStore(path = ''): unknown { return this.read(path); }
  setValue(path: string, value: unknown): void { if (path) this.#commit(path, ownValue(value)); }
  deleteValue(path: string): void {
    if (!path) return;
    this.reactivity?.wakeMutation(this.delete(path));
    this.emitDevAction({ type: 'DELETE', payload: { path } });
  }

  // Array dispatch from the proxy (store.users.push etc.) and its query surface.
  arrayOp(path: string, method: string, args: unknown[] = [], current?: unknown): unknown {
    if (!this.ownsSnapshots) return arrayOp(this.#host, path, method, args, current);
    const result = arrayOp(this.#host, path, method, args, isMutationMethod(method) ? this.peek(path) : current);
    this.observe(result);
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

  array<P extends string>(path: P, ...args: string[]) {
    return createArrayChain<ArrayItem<T, P>>(path || (args[0] ?? ''), this.#host);
  }

  select<TOut>(project: (state: SolidStoreProxy<T>) => TOut, options?: ProjectionObservableOptions<TOut>) {
    return createProjectionObservable(() => project(this.store), options);
  }
  computedOf<TOut>(project: (state: SolidStoreProxy<T>) => TOut): Accessor<TOut> {
    return createMemo(() => project(this.store));
  }

  // Devtools + lifecycle (parity)
  enableDevTools(storeName?: string, _showVisualizer = true): void {
    if (this.destroyed) return;
    this.devActive = true;
    if (storeName) this.name = storeName;
    this.emitDevAction({ type: 'DEVTOOLS_ENABLED', payload: { storeName: this.name } });
  }

  attachDevtools(devtools: SolidDevtoolsAdapter): void {
    if (this.destroyed || this.devService === devtools) return;
    const previous = this.devService;
    this.devService = devtools;
    releaseDevtools(previous);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.devActive && (this.devService || hasDevListeners())) {
      batch(() => Object.keys(this.data.root).forEach((k) => this.cleanupPath(k)));
    }
    if (this.#registryName !== null) unregisterStore(this.#registryName, this);
    this.emitDevAction({ type: 'STORE_DESTROYED', payload: { storeName: this.name } });
    this.devActive = false;
    this.reactivity?.destroy();
    this.reactivity = undefined;
    const previous = this.devService;
    this.devService = undefined;
    releaseDevtools(previous);
  }

  /** Emits a PROXY_METRICS snapshot (parity with Angular's emitProxyMetrics) when devtools are active; throttling is the caller's. */
  emitProxyMetrics(): void {
    if (!this.devActive || (!this.devService && !hasDevListeners())) return;
    const metrics = this.reactivity?.getProxyMetrics?.();
    if (metrics) publishMetrics(this.devService, this.name, metrics);
  }

  returnStore(): SolidStoreProxy<T> { return this.store; }

  get _internalData() { this.observe(this.data.root); return this.data.root; }

  /** Wake granularity: wakeUp('grained') dirties only the exact path (default), wakeUp('container') also its parents, wakeUp('a.b.c', 'leaf') wakes one branch. */
  setWakeMode(mode: SolidWakeMode): void { this.wakeUp(mode); }

  wakePath(path: string, mode: SolidWakeMode = 'grained'): void { this.wakeUp(path, mode); }

  wakeUp(mode: SolidWakeMode): void;
  wakeUp(path: string, mode?: SolidWakeMode): void;
  wakeUp(pathOrMode: string, mode?: SolidWakeMode): void {
    if (mode === undefined && isWakeMode(pathOrMode)) {
      this._wakeParentsOnChange = this.ownsSnapshots || WAKE_MODE_BRANCH[pathOrMode];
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

/** Isolated per component or request. Does not replace a named store in the global registry. */
export function createStore<T extends object>(initial: T, options?: SolidStoreOptions): SolidStore<T> {
  return new SolidStore(initial, null, options);
}
