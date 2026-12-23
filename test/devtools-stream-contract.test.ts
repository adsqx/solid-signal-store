import assert from 'node:assert/strict';
import { createStore, onSolidDevAction, type DevToolsEvent, type SolidDevtoolsAdapter } from '../src';
import { createSolidDevtools } from '../src/devtools';

const flush = () => Promise.resolve();
const fail = () => { throw new Error('test observer failure'); };

// Late local subscribers replay the latest event once. A replay exception must not
// prevent the caller from receiving a usable unsubscribe handle.
{
  const service = createSolidDevtools();
  service.emitAction({ type: 'FIRST' });
  let throws = 0;
  const throwing = service.action$.subscribe(() => { throws++; fail(); });
  const seen: string[] = [];
  const listener = (event: DevToolsEvent) => { seen.push(event.type); };
  const a = service.action$.subscribe(listener), b = service.action$.subscribe(listener);
  service.emitAction({ type: 'SECOND' });
  a.unsubscribe();
  a.unsubscribe();
  throwing.unsubscribe();
  service.emitAction({ type: 'THIRD' });
  b.unsubscribe();
  service.emitAction({ type: 'FOURTH' });
  assert.equal(throws, 2);
  assert.deepEqual(seen, ['FIRST', 'FIRST', 'SECOND', 'SECOND', 'THIRD']);
  assert.equal(service.action$.get()?.type, 'FOURTH');
  service.destroy();
  assert.equal(service.action$.get(), null);
  service.emitAction({ type: 'AFTER_DESTROY' });
  service.action$.subscribe(listener);
  assert.equal(service.action$.get(), null);
  assert.equal(seen.length, 5);
}

// During dispatch, a new subscriber receives the current event by replay only.
// A pending registration can be cancelled even if the same function is added again.
{
  const service = createSolidDevtools(), seen: string[] = [];
  const observe = (e: DevToolsEvent) => { seen.push(e.type); };
  service.readAction$.subscribe(e => {
    if (e.type !== 'ONE') return;
    remove.unsubscribe();
    service.readAction$.subscribe(observe);
  });
  const remove = service.readAction$.subscribe(observe);
  service.emitRead({ type: 'ONE' });
  service.emitRead({ type: 'TWO' });
  assert.deepEqual(seen, ['ONE', 'TWO']);
  service.destroy();
  assert.equal(service.readAction$.get(), null);
}

// Destroying a stream mid-dispatch skips pending callbacks and drops replay.
{
  const service = createSolidDevtools();
  service.action$.subscribe(() => service.destroy());
  let pending = 0;
  const sub = service.action$.subscribe(() => pending++);
  service.emitAction({ type: 'CLOSE' });
  sub.unsubscribe();
  assert.equal(pending, 0);
  assert.equal(service.action$.get(), null);
}

// Nested writes from local observers keep their publication order globally.
{
  const api = createStore({ n: 0 }, { devtools: createSolidDevtools() });
  api.enableDevTools();
  const seen: unknown[] = [];
  const off = onSolidDevAction(event => seen.push(event.payload?.value));
  api.devAction$.subscribe(event => {
    if (event.payload?.value === 1) api.state.n = 2;
  });
  api.state.n = 1;
  assert.equal(api.state.n, 2);
  await flush();
  assert.deepEqual(seen, [1, 2]);
  off();
  api.destroy();
}

// No retroactive global delivery. Capture subscriptions when an event is
// published, before local listeners can add a global subscription.
{
  const service = createSolidDevtools(), api = createStore({ n: 0 }, { devtools: service });
  const seen: string[] = [], late: string[] = [];
  const callback = (e: DevToolsEvent) => { seen.push(e.type); };
  let offInside: (() => void) | undefined;
  service.action$.subscribe(e => {
    if (e.type === 'SET_VALUE') offInside = onSolidDevAction(event => late.push(event.type));
  });
  api.enableDevTools('A');
  const stopThrow = onSolidDevAction(fail);
  const a = onSolidDevAction(callback), b = onSolidDevAction(callback);
  api.state.n = 1;
  assert.deepEqual(seen, []);
  a();
  a();
  const offLate = onSolidDevAction(e => late.push('late ' + e.type));
  await flush();
  assert.deepEqual(seen, ['SET_VALUE']);
  assert.deepEqual(late, []);
  api.emitProxyMetrics();
  await flush();
  assert.deepEqual(seen, ['SET_VALUE', 'PROXY_METRICS']);
  assert.deepEqual(late, ['PROXY_METRICS', 'late PROXY_METRICS']);
  offInside?.(); offLate(); stopThrow(); b();
  api.destroy();
}

// Re-entrant subscribe/unsubscribe during a global dispatch never picks up
// other work queued before subscription, even if the callback is identical.
{
  const api = createStore({ n: 0 }), seen: number[] = [];
  const record = (e: DevToolsEvent) => { seen.push(Number(e.payload?.value)); };
  api.enableDevTools();
  const off = onSolidDevAction(e => {
    if (e.payload?.value === 1) { stop(); stop = onSolidDevAction(record); }
  });
  let stop = onSolidDevAction(record);
  api.state.n = 1;
  api.state.n = 2;
  await flush();
  assert.deepEqual(seen, []);
  api.state.n = 3;
  await flush();
  assert.deepEqual(seen, [3]);
  off(); stop(); api.destroy();
}

// Metrics use the same schema with and without a local adapter. Only the
// action stream changes. Shutdown publishes cleanup and destruction once.
for (const devtools of [undefined, createSolidDevtools()]) {
  const api = createStore({ n: 0 }, { devtools });
  const events: DevToolsEvent[] = [];
  const off = onSolidDevAction(e => events.push(e));
  api.emitProxyMetrics();
  api.state.n = 1;
  api.enableDevTools('metrics');
  api.state.n = 2;
  api.store.n();
  api.emitProxyMetrics();
  const snapshot = api.devAction$.get();
  assert.equal(api.devReadAction$.get()?.type, devtools ? 'SET_VALUE' : undefined);
  api.destroy();
  api.destroy();
  api.enableDevTools('after');
  api.emitProxyMetrics();
  await flush();
  off();
  assert.deepEqual(events.map(e => e.type), ['DEVTOOLS_ENABLED', 'SET_VALUE', 'PROXY_METRICS', 'CLEANUP', 'STORE_DESTROYED']);
  assert.ok(events.every(e => e.storeName === 'metrics'));
  assert.deepEqual(events[2].payload, {
    path: 'proxy-cache', signals: 1, proxies: 2, branchSubs: 0, cacheSize: 2, cacheKeys: []
  });
  if (devtools) {
    assert.deepEqual(events[2], snapshot);
    assert.equal(devtools.action$.get(), null);
    assert.equal(devtools.readAction$.get(), null);
  }
}

// A failing external adapter must not abort a write, suppress the other
// channel, prevent replacement or strand the store during cleanup.
{
  let metricCalls = 0;
  const reads: string[] = [], global: string[] = [];
  const broken: SolidDevtoolsAdapter = {
    ...createSolidDevtools(), emitAction: fail, emitRead(e) { reads.push(e.type); },
    emitProxyMetrics() { metricCalls++; fail(); }, destroy: fail,
  };
  const api = createStore({ n: 0 }, { devtools: broken });
  const off = onSolidDevAction(e => global.push(e.type));
  api.enableDevTools();
  api.state.n = 3;
  api.emitProxyMetrics();
  assert.equal(metricCalls, 1);
  assert.equal(api.store.n(), 3);
  assert.deepEqual(reads, ['DEVTOOLS_ENABLED', 'SET_VALUE']);
  const replacement = createSolidDevtools();
  api.attachDevtools(replacement);
  api.state.n = 4;
  assert.equal(replacement.action$.get()?.payload?.value, 4);
  api.attachDevtools(broken);
  assert.equal(replacement.action$.get(), null);
  api.destroy();
  await flush();
  off();
  assert.deepEqual(global, ['DEVTOOLS_ENABLED', 'SET_VALUE', 'PROXY_METRICS', 'SET_VALUE', 'CLEANUP', 'STORE_DESTROYED']);
}

// Disabled and local-only stores must not schedule an empty global task.
{
  const original = globalThis.queueMicrotask;
  let queued = 0;
  globalThis.queueMicrotask = fn => { queued++; original(fn); };
  try {
    for (const devtools of [undefined, createSolidDevtools()]) {
      const api = createStore({ n: 0 }, { devtools });
      api.state.n++;
      api.enableDevTools();
      api.state.n++;
      api.emitProxyMetrics();
      api.destroy();
    }
    assert.equal(queued, 0);
  } finally { globalThis.queueMicrotask = original; }
}
console.log('Solid devtools stream contract passed.');
