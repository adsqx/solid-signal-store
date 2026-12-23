/**
 * Check delegated writes against the former setter, and own-key traversal against
 * inherited properties and sparse arrays. Both public wrappers use JSNQ 0.2.1.
 *
 * Run: bun --conditions browser test/path-core-jsnq-parity.test.ts
 */
import { writeJsonPathValue, getJsonBySegments } from '@adsq/jsnq/core/data-engine';
import { ensurePathIn, getBySegments, pathExists, resolveParentAndKey, setByPath } from '../src/internal/path';

/** Reference implementation of the former local setter (kept here as the oracle for the jsnq delegation). */
function setByPathCore(obj: unknown, path: string, value: unknown, _options?: unknown): void {
  const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor']);
  const segments = path.split('.').filter(Boolean);
  if (segments.some((s) => FORBIDDEN.has(s))) throw new Error(`Unsafe path segment in '${path}'`);
  const traversable = (v: unknown) => v != null && (typeof v === 'object' || typeof v === 'function');
  let current = obj as Record<string, any>;
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i]!;
    const wantsArray = /^\d+$/.test(segments[i + 1]!);
    if (!traversable(current[segment])) current[segment] = wantsArray ? [] : {};
    else if (wantsArray && !Array.isArray(current[segment])) current[segment] = [];
    current = current[segment];
  }
  const last = segments[segments.length - 1]!;
  if (Array.isArray(current) && /^\d+$/.test(last)) current[Number(last)] = value;
  else current[last] = value;
}

let failures = 0;
const ok = (condition: unknown, message: string): void => {
  if (condition) console.log(`PASS ${message}`);
  else { console.error(`FAIL ${message}`); failures++; }
};

const fixture = () => ({
  user: { name: 'Ann', age: 0, empty: '', nope: false, nothing: null },
  items: [{ tags: ['x', 'y', 'z'] }, { tags: [] }],
  deep: { 1: { 2: { 3: { value: 'found' } } } },
});

const shape = (value: unknown): string => JSON.stringify(value);

// --- setByPathCore <-> writeJsonPathValue: identical resulting tree -----------------
for (const path of ['user.name', 'user.fresh', 'brand.new.deep.path', 'items.0.tags.1', 'items.2.tags.0']) {
  const viaCore = fixture();
  const viaJsnq = fixture();
  setByPathCore(viaCore, path, 'WROTE', { createArrays: true, guardForbidden: true });
  writeJsonPathValue(viaJsnq, path, 'WROTE');
  ok(shape(viaCore) === shape(viaJsnq), `write parity for '${path}'`);
}

// Both reject a forbidden segment by throwing, so delegation preserves the guarantee.
for (const path of ['a.__proto__.x', 'constructor']) {
  let coreThrew = false;
  let jsnqThrew = false;
  try { setByPathCore(fixture(), path, 'WROTE', { createArrays: true, guardForbidden: true }); } catch { coreThrew = true; }
  try { writeJsonPathValue(fixture(), path, 'WROTE'); } catch { jsnqThrew = true; }
  ok(coreThrew && jsnqThrew, `both reject the forbidden path '${path}'`);
}

// The public wrapper must preserve the engine guard.
{
  const target = fixture();
  const forbidden = ['__proto__'];
  ok(
    getJsonBySegments(target, forbidden) === undefined,
    'JSNQ rejects forbidden segments',
  );
  ok(getBySegments(target, forbidden) === undefined, 'getBySegments preserves the guard');
}

// --- public wrappers still behave ---------------------------------------------------
{
  const target = fixture();
  setByPath(target, 'user.name', 'Ada');
  ok((target.user as Record<string, unknown>)['name'] === 'Ada', 'setByPath writes through the delegated engine');
  setByPath(target, 'made.up.branch', 7);
  ok(shape(getBySegments(target, ['made', 'up', 'branch'])) === '7', 'setByPath creates missing branches');
  const arrays = fixture();
  setByPath(arrays, 'items.1.tags.0', 'first');
  ok(arrays.items[1]!.tags[0] === 'first', 'setByPath writes into arrays by numeric segment');
  setByPath(arrays, '', 'ignored');
  ok(shape(arrays.items[1]!.tags[0]) === '"first"', 'setByPath ignores an empty path');
}

{
  const inherited = { bucket: { untouched: true } };
  const target = Object.create(inherited);
  ok(!pathExists(target, 'bucket'), 'inherited branches are absent');
  ok(resolveParentAndKey(target, 'bucket.row').parent === undefined, 'cannot resolve an inherited parent');
  ok(resolveParentAndKey(target, 'a.constructor').parent === undefined, 'rejects forbidden keys');
  let threw = false;
  try { ensurePathIn(target, ['created', '__proto__']); } catch { threw = true; }
  ok(threw && !Object.hasOwn(target, 'created'), 'rejects the whole path before creating a prefix');
  ensurePathIn(target, ['bucket', 'rows', '0']);
  ok(shape(target) === '{"bucket":{"rows":[{}]}}', 'creates own branches and arrays');
  ok(shape(inherited) === '{"bucket":{"untouched":true}}', 'leaves inherited containers unchanged');
  const list = Array(2);
  list[1] = undefined;
  ok(!pathExists({ list }, 'list[0]') && pathExists({ list }, 'list.1'), 'a hole differs from an own undefined');
}

if (failures > 0) { console.error(`\n${failures} assertion(s) failed`); process.exit(1); }
console.log('\nAll path-core / jsnq delegation parity tests passed.');
