// What one source promises on Solid 1.9 and on 2 beyond the shared contracts. Run: bun test --conditions=browser ./test/solid-versions.test.ts
import { expect, test } from 'bun:test';
import { createMemo, createRoot, getOwner, runWithOwner } from 'solid-js';
import { createStore } from '../src';
import { SOLID_2 } from '../src/internal/solid';
import { settle } from './support/solid';

test('a read outside tracking sees the write at once, before any flush', () => {
  const api = createStore({ user: { name: 'Ada' }, rows: [1] });
  const name = createRoot(() => createMemo(() => api.store.user.name()));
  expect(name()).toBe('Ada');
  api.store.user.name = 'Grace';
  api.store.rows.push(2);
  expect([api.store.user.name(), api.store.rows()]).toEqual(['Grace', [1, 2]]);
  if (SOLID_2) expect(name()).toBe('Ada'); // a memo of Solid 2 follows at the flush
  settle();
  expect(name()).toBe('Grace');
  api.destroy();
});

test('a store may be written from a component or a memo it does not depend on', () => {
  const api = createStore({ ready: false, n: 1 });
  createRoot(dispose => {
    api.store.ready();
    api.store.ready = true;
    const twice = createMemo(() => { api.store.ready = false; return api.store.n() * 2; });
    expect([twice(), api.store.ready()]).toEqual([2, false]);
    dispose();
  });
  api.destroy();
});

test('a subscription made inside an owner lives until its own dispose', () => {
  const api = createStore({ n: 1 });
  const seen: number[] = [];
  const { sub, dispose } = createRoot(dispose => ({ dispose, sub: runWithOwner(getOwner(), () => api.select(s => s.n()).subscribe(n => seen.push(n)))! }));
  settle();
  dispose();
  api.store.n = 2; settle();
  sub.dispose();
  api.store.n = 3; settle();
  expect(seen).toEqual([1, 2]);
  api.destroy();
});

test('several writes wake a subscriber once: in a batch on 1.9, in a flush on 2', () => {
  const api = createStore({ a: 1, b: 1 });
  const seen: string[] = [];
  const sub = api.select(s => `${s.a()}${s.b()}`).subscribe(value => seen.push(value));
  settle();
  api.batch(state => { state.a = 2; state.b = 2; });
  settle();
  expect(seen).toEqual(['11', '22']);
  sub.dispose();
  api.destroy();
});
