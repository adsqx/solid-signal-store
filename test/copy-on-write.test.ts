import { expect, test } from 'bun:test';
import { createRoot } from 'solid-js';
import { createSolidStore } from '../src';
import { solidJsnqBridge } from '../src/jsnq';
import { update, where } from '@adsq/jsnq';
import { createEffect, settle } from './support/solid';

const snapshot = { mutationMode: 'copy-on-write' as const };

test('default still mutates in place; optional mode retains snapshots between individual and batched writes', () => {
 const legacy = createSolidStore({ a: { n: 0 } }, 'legacy');
 const old = legacy.store.a();
 legacy.store.$draft.a.n = 1;
 expect(old.n).toBe(1);
 legacy.destroy();

 const store = createSolidStore({ a: { n: 0 }, b: { stable: true } }, 'snapshots', snapshot);
 const s = store.store;
 const base = s();
 let middle: typeof base | undefined;
 s.batch(() => {
  s.$draft.a.n = 1;
  middle = s();
  s.$draft.a.n = 2;
 });
 expect(base.a.n).toBe(0);
 expect(middle?.a.n).toBe(1);
 expect(s.a.n()).toBe(2);
 expect(s().a.n).toBe(2);
 expect(s().b).toBe(base.b);
 expect(s.a()).not.toBe(middle?.a);
 store.destroy();
});

test('COW refreshes observers of changed containers and ignores untouched siblings', () => {
 const store = createSolidStore({ a: { n: 0 }, b: { n: 9 } }, 'observers', snapshot);
 const s = store.store;
 const values: number[][] = [[], [], []];
 const dispose = createRoot(dispose => {
  createEffect(() => { values[0]!.push(s().a.n); });
  createEffect(() => { values[1]!.push(s.a().n); });
  createEffect(() => { values[2]!.push(s.b().n); });
  return dispose;
 });
 settle();
 s.$draft.a.n = 1; settle();
 expect(values).toEqual([[0, 1], [0, 1], [9]]);
 dispose();
 store.destroy();
});

test('push/pop, plain deletion, splicing, draft writes, and root arrays preserve old references', () => {
 const store = createSolidStore({ rows: [{ n: 0 }, { n: 1 }, { n: 2 }] }, 'array-cow', snapshot);
 const s = store.store;
 const source = s.rows();
 const removedLeaf = s.rows[1].n;
 const tailLeaf = s.rows[2].n;
 expect([removedLeaf(), tailLeaf()]).toEqual([1, 2]);
 delete (s.$draft.rows[1] as unknown as { temporary?: number }).temporary;
 delete s.$draft.rows[1];
 expect(s.rows().map(row => row.n)).toEqual([0, 2]);
 expect([removedLeaf(), tailLeaf()]).toEqual([2, undefined]);
 expect(s.rows.push({ n: 3 })).toBe(3);
 expect(s.rows.pop()).toEqual({ n: 3 });
 s.rows.splice(-1, 1, { n: 6 });
 s.$draft.rows[1].n = 8;
 expect(s.rows().map(row => row.n)).toEqual([0, 8]);
 expect(source.map(row => row.n)).toEqual([0, 1, 2]);
 store.destroy();

 const root = createSolidStore([1, 2, 3], 'root-array-cow', snapshot);
 const saved = root.store();
 root.store.reverse();
 expect(root.store()).toEqual([3, 2, 1]);
 expect(root.store.push(0)).toBe(4);
 expect(root.store.pop()).toBe(0);
 expect(saved).toEqual([1, 2, 3]);
 root.destroy();
});

test('JSNQ precise branches and root replacement respect COW observations', () => {
 const store = createSolidStore({ rows: [{ n: 0 }, { n: 1 }] }, 'query-cow', {
  ...snapshot, preciseMutationWake: true, jsnqBridge: solidJsnqBridge,
 });
 const s = store.store;
 const before = s();
 store.mutate('rows', where('n', '===', 1), update('n', 7));
 expect(s().rows.map(row => row.n)).toEqual([0, 7]);
 expect(s.rows[1].n()).toBe(7);
 expect(s.rows()[0]).toBe(before.rows[0]);
 expect(before.rows[1].n).toBe(1);
 const preserved = s();
 store.mutate('', { rows: [{ n: 5 }] });
 expect(s()).toEqual({ rows: [{ n: 5 }] });
 expect(preserved.rows.map(row => row.n)).toEqual([0, 7]);
 store.destroy();
});

test('direct array operation can return an observed snapshot while proxies stay chainable', () => {
 const store = createSolidStore({ rows: [1, 2, 3] }, 'returned-array', snapshot);
 const exposed = store.arrayOp('rows', 'reverse');
 store.store.rows.push(4);
 expect(exposed).toEqual([3, 2, 1]);
 expect(store.store.rows.reverse()()).toEqual([4, 1, 2, 3]);
 store.destroy();
});
