/**
 * Devtools event layer: the event/adapter contracts, the per-store streams (SolidDevService, parity with
 * Angular's DevService) and the legacy global bus behind `onSolidDevAction`. The streams are minimal
 * subjects that replay the last value on subscribe (BehaviorSubject's "current value").
 */

export type StoreDevToolsAction = {
  type: string;
  payload?: Record<string, unknown>;
  storeName?: string;
};

export type DevToolsEvent = StoreDevToolsAction;

export interface ProxyMetrics {
  signals: number;
  proxies: number;
  branchSubs: number;
}

export interface DevStream<T = DevToolsEvent> {
  subscribe(cb: (value: T) => void): { unsubscribe(): void };
  get(): T | null;
}

export interface SolidDevtoolsAdapter {
  readonly action$: DevStream;
  readonly readAction$: DevStream;
  emitAction(event: DevToolsEvent): void;
  emitRead(event: DevToolsEvent): void;
  emitProxyMetrics(storeName: string, metrics: ProxyMetrics): void;
  destroy(): void;
}

export const EMPTY_DEV_STREAM: DevStream = Object.freeze({
  subscribe: () => ({ unsubscribe() {} }),
  get: () => null,
});

// Copy on subscription changes only. A dispatch holds its original list,
// while cancellation still takes effect before a pending callback runs.
// Each subscription owns one slot, including repeated uses of the same fn.
type Listener<T> = { fn: ((value: T) => void) | null };

class Listeners<T> {
  current: readonly Listener<T>[] = [];

  add(fn: (value: T) => void): () => void {
    const entry: Listener<T> = { fn };
    this.current = [...this.current, entry];
    return () => {
      if (!entry.fn) return;
      entry.fn = null;
      this.current = this.current.filter(item => item !== entry);
    };
  }

  clear(): void {
    for (const entry of this.current) entry.fn = null;
    this.current = [];
  }
}

function notify<T>(fn: ((value: T) => void) | null, value: T): void {
  try { fn?.(value); } catch { /* one observer cannot interrupt the rest */ }
}

function deliver<T>(snapshot: readonly Listener<T>[], value: T): void {
  for (const item of snapshot) notify(item.fn, value);
}

class ListenerStream implements DevStream {
  private readonly listeners = new Listeners<DevToolsEvent>();
  private lastValue: DevToolsEvent | null = null;
  private closed = false;

  subscribe(cb: (value: DevToolsEvent) => void): { unsubscribe(): void } {
    if (this.closed) return EMPTY_DEV_STREAM.subscribe(cb);
    const unsubscribe = this.listeners.add(cb);
    if (this.lastValue) notify(cb, this.lastValue);
    return { unsubscribe };
  }

  emit(value: DevToolsEvent): void {
    if (this.closed) return;
    this.lastValue = value;
    deliver(this.listeners.current, value);
  }

  get(): DevToolsEvent | null { return this.lastValue; }

  clear(): void {
    this.closed = true;
    this.listeners.clear();
    this.lastValue = null;
  }
}

function metricEvent(storeName: string, metrics: ProxyMetrics): DevToolsEvent {
  const { signals, proxies, branchSubs } = metrics;
  return {
    type: 'PROXY_METRICS',
    payload: { path: 'proxy-cache', signals, proxies, branchSubs, cacheSize: proxies, cacheKeys: [] },
    storeName,
  };
}

export class SolidDevService implements SolidDevtoolsAdapter {
  private readonly actions = new ListenerStream();
  private readonly reads = new ListenerStream();
  readonly action$: DevStream = this.actions;
  readonly readAction$: DevStream = this.reads;

  emitAction(event: DevToolsEvent): void { this.actions.emit(event); }

  emitRead(event: DevToolsEvent): void { this.reads.emit(event); }

  /** Emit a PROXY_METRICS action (parity with Angular DevService.logProxyMetrics) on the action stream only. */
  emitProxyMetrics(storeName: string, metrics: ProxyMetrics): void {
    this.emitAction(metricEvent(storeName, metrics));
  }

  destroy(): void {
    this.actions.clear();
    this.reads.clear();
  }
}

export function createSolidDevtools(): SolidDevService {
  return new SolidDevService();
}

/** Event delivered on the legacy global dev bus (`storeName` is added by the emitting store). */
export type DevBusEvent = StoreDevToolsAction & { storeName?: string };
export type DevListener = (e: DevBusEvent) => void;

const bus = new Listeners<DevBusEvent>();

export function onSolidDevAction(fn: DevListener): () => void {
  return bus.add(fn);
}

export function hasDevListeners(): boolean { return bus.current.length > 0; }

function publishGlobal(event: DevBusEvent): void {
  const snapshot = bus.current;
  if (snapshot.length) queueMicrotask(() => deliver(snapshot, event));
}

/** Capture the global audience before a local listener can subscribe or write again. */
export function publishDev(service: SolidDevtoolsAdapter | undefined, storeName: string, action: StoreDevToolsAction): void {
  if (!service && !hasDevListeners()) return;
  const event = { ...action, storeName };
  publishGlobal(event);
  if (!service) return;
  try { service.emitAction(event); } catch { /* optional instrumentation */ }
  if (action.type !== 'PROXY_METRICS') {
    try { service.emitRead(event); } catch { /* optional instrumentation */ }
  }
}

/** Custom adapters retain their own metrics hook. The bus works without one. */
export function publishMetrics(service: SolidDevtoolsAdapter | undefined, storeName: string, metrics: ProxyMetrics): void {
  if (hasDevListeners()) publishGlobal(metricEvent(storeName, metrics));
  try { service?.emitProxyMetrics(storeName, metrics); } catch { /* optional instrumentation */ }
}

export function releaseDevtools(service: SolidDevtoolsAdapter | undefined): void {
  try { service?.destroy(); } catch { /* teardown must continue */ }
}
