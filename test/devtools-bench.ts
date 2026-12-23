import assert from 'node:assert/strict';
import { cpus } from 'node:os';
import { createStore, onSolidDevAction } from '../src';
import { createSolidDevtools } from '../src/devtools';

const writes = 10_000;
const warmup = 3;
const rounds = 7;

console.log(`${process.platform} ${process.arch}, ${cpus()[0]?.model}, Bun ${process.versions.bun}`);
console.log(`Median ms per ${writes} state writes including delivery. ${warmup} warmups, ${rounds} samples.`);

for (const mode of ['disabled', 'idle', 'local', 'global', 'both'] as const) {
  const local = mode === 'local' || mode === 'both';
  const global = mode === 'global' || mode === 'both';
  const api = createStore({ n: 0 }, { devtools: local ? createSolidDevtools() : undefined });
  if (mode !== 'disabled') api.enableDevTools('benchmark');

  let localCount = 0, globalCount = 0, value = 0;
  const subscription = local ? api.devAction$.subscribe(() => { localCount++; }) : undefined;
  const off = global ? onSolidDevAction(() => { globalCount++; }) : undefined;
  const samples: number[] = [];
  for (let round = -warmup; round < rounds; round++) {
    localCount = globalCount = 0;
    const start = performance.now();
    for (let i = 0; i < writes; i++) api.state.n = ++value;
    await Promise.resolve();
    const ms = performance.now() - start;
    assert.equal(localCount, local ? writes : 0);
    assert.equal(globalCount, global ? writes : 0);
    assert.equal(api.state.n, value);
    if (round >= 0) samples.push(ms);
  }
  subscription?.unsubscribe();
  off?.();
  api.destroy();

  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(rounds / 2)];
  console.log(`${mode.padEnd(10)} ${median.toFixed(2)} ms (${samples[0].toFixed(2)}–${samples[rounds - 1].toFixed(2)})`);
}
