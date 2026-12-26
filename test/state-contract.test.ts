import { expect, test } from 'bun:test';
import { createRoot } from 'solid-js';
import { createSolidStore, createStore, useSolidStore } from '../src';
import { createSolidDevtools } from '../src/devtools';
import { solidJsnqBridge } from '../src/jsnq';
import { createEffect, settle } from './support/solid';

test('plain writes and navigation leave the callable signal graph cold', async () => {
  const devtools = createSolidDevtools();
  const api = createSolidStore({ state: { n: 0 }, batch: true }, 'state-metrics', { devtools });
  api.enableDevTools();
  const metrics = () => {
    api.emitProxyMetrics();
    return devtools.action$.get()!.payload!;
  };
  const { state, store } = api;
  expect(state).toBe(api.draft);
  expect(state).toBe(store.$draft);
  state.state.n++;
  state.batch = false;
  expect(metrics()).toMatchObject({ signals: 0, proxies: 1 });
  const held = store.state.n;
  expect(metrics()).toMatchObject({ signals: 0, proxies: 3 });
  expect('$signal' in held).toBe(true);
  expect(Object.getOwnPropertyDescriptor(held, '$val')!.get!()).toBe(1);
  expect(held.$signal()).toBe(1);
  expect(metrics().signals).toBe(1);
  expect(store.batch()).toBe(false);
  expect(await Promise.resolve(held)).toBe(held);
  api.destroy();
});

test('state view identity survives path cache rollover and assignments detach nested data', () => {
  const api = createSolidStore({ rows: Array.from({ length: 2400 }, (_, n) => ({ n })) }, 'state-cache');
  const { state, store } = api;
  for (const row of state.rows) void row.n;
  expect(api.state).toBe(state);
  store.rows.push(state.rows[0]!);
  store.rows.array().push(state.rows[0]!);
  state.rows[0]!.n = 9;
  expect(store.rows().slice(-2)).toEqual([{ n: 0 }, { n: 0 }]);
  api.destroy();
});

test('strict mode is shared by the callable proxy and the JSON view', () => {
  const api = createSolidStore<{ tag?: string }>({ tag: 'x' }, 'state-strict', {
    strict: { invalidPath: true, deleteUndefined: true },
  });
  expect(() => { delete api.state.tag; }).toThrow('strict: delete tag');
  expect(() => { api.state.tag = undefined; }).toThrow('strict: set undefined tag');
  expect(() => { Reflect.set(api.state, 'bad-key', 1); }).toThrow('strict: invalid path');
  expect(api.store.tag!()).toBe('x');
  api.destroy();
});

for (const mutationMode of ['in-place', 'copy-on-write'] as const) {
  test(`${mutationMode}: state, batch and selectors observe coherent updates`, () => {
    const api = createSolidStore({ profile: { a: 1, b: 2 }, log: [] as number[] }, 'state-batch', { mutationMode });
    const { state, store } = api;
    let runs = 0;
    const stop = createRoot(dispose => {
      createEffect(() => {
        if (++runs === 1) store.log.push(state.profile.a);
      });
      return dispose;
    });
    const values: string[] = [];
    const select = api.select(s => `${s.profile.a()},${s.profile.b()}`).subscribe(v => values.push(v));
    const branches: string[] = [];
    const sub = store.profile.$subscribe(p => branches.push(`${p.a},${p.b}`)); settle();
    const count = api.batch(data => {
      expect(data).toBe(state);
      data.profile.a++;
      return api.batch(inner => ++inner.profile.b);
    }); settle();
    expect(count).toBe(3);
    api.setValue('profile', { a: 4, b: 5 }); settle();
    state.log.push(2); settle();
    expect(runs).toBe(1);
    expect(values).toEqual(['1,2', '2,3', '4,5']);
    expect(branches).toEqual(values);
    select.dispose();
    sub.dispose();
    stop();
    api.destroy();
  });

  test(`${mutationMode}: deletion, append and length synchronize every shifted index once`, () => {
    const api = createSolidStore({ rows: [{ n: 0 }, { n: 1 }, { n: 2 }] }, 'state-array', { mutationMode });
    const { store, state } = api;
    const original = store.rows();
    const seen: unknown[] = [];
    const sub = api.select(s => [s.rows.length, s.rows[0].n(), s.rows[1].n(), s.rows[2].n()])
      .subscribe(values => seen.push(values)); settle();
    delete state.rows[0]; settle();
    api.setValue('rows[1].n', 7); settle();
    state.rows.length = 1; settle();
    state.rows[1] = { n: 8 }; settle();
    api.deleteValue('rows[0]'); settle();
    expect(seen).toEqual([
      [3, 0, 1, 2], [2, 1, 2, undefined], [2, 1, 7, undefined], [1, 1, undefined, undefined],
      [2, 1, 8, undefined], [1, 8, undefined, undefined],
    ]);
    if (mutationMode === 'copy-on-write') expect(original.map(x => x.n)).toEqual([0, 1, 2]);
    sub.dispose();
    api.destroy();
  });

  test(`${mutationMode}: array roots and nested array operations never dispatch to the wrong node`, () => {
    const api = createSolidStore([{ tags: [1] }, { tags: [2] }], 'state-root', { mutationMode, preciseMutationWake: true });
    const { store, state } = api;
    const tail = store[1].tags[0];
    expect(tail()).toBe(2);
    store[0].tags.array().push(3);
    expect(store[0].tags()).toEqual([1, 3]);
    state.reverse();
    expect(tail()).toBe(1);
    expect(state.splice(1, 1)).toEqual([{ tags: [1, 3] }]);
    expect(tail()).toBeUndefined();
    expect(store()).toEqual([{ tags: [2] }]);
    state.length = 0;
    expect(store.length).toBe(0);
    api.destroy();
  });

  test(`${mutationMode}: root replacement clears removed descendants`, () => {
    const api = createSolidStore({ remove: { name: 'old' }, keep: 0 }, 'state-root-replace', {
      mutationMode, jsnqBridge: solidJsnqBridge,
    });
    const held = api.store.remove.name;
    expect(held()).toBe('old');
    api.mutate('', { keep: 2 });
    expect(held()).toBeUndefined();
    expect(api.store()).toEqual({ keep: 2 });
    api.destroy();
  });
}

test('the common factory never replaces the named registry or another local store', () => {
  const named = createSolidStore({user: {name: 'Default'}});
  const a = createStore({user: {name: 'Ann'}});
  const b = createStore({user: {name: 'Bob'}}, {mutationMode: 'copy-on-write'});
  a.state.user.name = 'Ada';
  a.batch(state => { state.user.name += '!'; });
  expect(a.store.user.name()).toBe('Ada!');
  expect(b.store.user.name()).toBe('Bob');
  expect(useSolidStore()).toBe(named);
  a.destroy();
  b.destroy();
  expect(useSolidStore()).toBe(named);
  named.destroy();
});

test('literal keys cannot redirect state writes, deletes or nested views to another path', () => {
  const api = createStore({ a: { b: 1 }, 'a.b': 2, rows: [{ n: 3 }], 'rows[0]': { n: 4 } });
  const { state } = api;
  for (const key of ['a.b', 'rows[0]', '', 'a\\b']) {
    expect(() => Reflect.set(state, key, 9)).toThrow('Ambiguous state key');
    expect(() => Reflect.deleteProperty(state, key)).toThrow('Ambiguous state key');
  }
  expect(() => { state['rows[0]'].n = 9; }).toThrow('Ambiguous state key');
  expect(state.a.b).toBe(1);
  expect(state['a.b']).toBe(2);
  expect(state.rows[0]!.n).toBe(3);
  expect(Reflect.get(state.a, '__proto__')).toBeUndefined();
  api.destroy();
});
