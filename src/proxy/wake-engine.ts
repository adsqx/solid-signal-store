// The signal graph: one signal per observed path, plus every wake strategy that dirties them.

import { createSignal, untrack, type Accessor, type Setter } from 'solid-js';
import type { JsonMutationResult } from '@adsq/jsnq/data-engine';
import { normalizePath } from '../internal/path';
import { GenerationalCache, getJsonAffectedPaths } from '@adsq/jsnq/data-engine';
import type { StoreMutation } from '../core/store-data';
import { peek } from './write';
import { SOLID_2 } from '../internal/solid';
import { isBranch } from '../internal/util';
import type { SolidProxyMetrics, SolidStoreReactivity } from '../core/types';
import { SignalTrie } from './signal-trie';
import { WAKE_MODE_BRANCH, type SolidWakeMode, type StoreMutator } from './types';

// The read of a path, its write, and the value its readers were last woken with.
type SignalPair = [read: Accessor<unknown>, write: Setter<unknown>, held: Accessor<unknown>];

// Branch values are always considered changed: the same object may have been mutated in place.
const signalEquals = (prev: unknown, next: unknown): boolean =>
  !isBranch(prev) && !isBranch(next) && Object.is(prev, next);

// Solid 2 refuses writes from components and memos unless a signal asks for them. These carry the store's data, and a path
// nobody reads has no signal at all, so the refusal would depend on who is looking.
const SOLID_2_WRITES = { ownedWrite: true };

/** Every path a result touched, each once. */
function touchedPaths(result: JsonMutationResult, into: Set<string>): Set<string> {
  for (const path of result.changed) into.add(path);
  for (const path of result.inserted) into.add(path);
  for (const path of result.deleted) into.add(path);
  return into;
}

export class WakeEngine implements SolidStoreReactivity {
  private signals = new Map<string, SignalPair>();
  private index = new SignalTrie();
  // Per-query branch subscriptions ($liveQuery / $subscribe): a path here means "wake this branch signal
  // whenever a descendant changes", without flipping the whole store into container mode.
  private branchSubs = new Map<string, number>();
  private ancestorCache = new GenerationalCache<string[]>(1000);

  constructor(
    private readonly mutator: StoreMutator,
    private readonly onSignalUpdate: ((path: string) => void) | undefined,
    private readonly registry: { readonly size: number; clear(): void },
  ) {}

  // Read dynamically so store.wakeUp(...) can switch modes at runtime.
  private get wakesParents(): boolean {
    return !!this.mutator._wakeParentsOnChange;
  }

  getSignal(path: string): SignalPair {
    let pair = this.signals.get(path);
    if (!pair) {
      const snapshots = this.mutator.ownsSnapshots;
      const [read, write] = createSignal(peek(this.mutator, path), { equals: snapshots ? Object.is : signalEquals, ...SOLID_2_WRITES });
      // In Solid 2 a signal answers with the old value until the flush. It still tells whom to wake; the data tells what it is.
      const current = SOLID_2 ? () => { read(); return peek(this.mutator, path); } : read;
      const own = snapshots ? () => { const value = current(); this.mutator.observe?.(value); return value; } : current;
      pair = [own, write, SOLID_2 ? read : own];
      this.signals.set(path, pair);
      this.index.add(path);
    }
    return pair;
  }

  /** Re-reads `path` into its signal (when observed) and reports it to the test hook. */
  private updateSignal(path: string): void {
    const signal = this.signals.get(path);
    if (signal) {
      const value = peek(this.mutator, path);
      // Solid treats a function argument as an updater. Function-valued leaves are data.
      signal[1](typeof value === 'function' ? () => value : value);
    }
    this.onSignalUpdate?.(path);
  }

  private updateAll(paths: Iterable<string>): void {
    for (const path of paths) this.updateSignal(path);
  }

  /** Cached root-first ancestor-or-self paths, including paths in a root array. */
  private targetsOf(normalized: string): string[] {
    return this.ancestorCache.get(normalized) ?? this.ancestorCache.set(normalized, getJsonAffectedPaths(normalized, 'branch'));
  }

  /** Root-first strict ancestors of `path`. */
  private parentTargets(path: string): string[] {
    const normalized = normalizePath(path);
    const targets = this.targetsOf(normalized);
    return targets.length > 0 && targets[targets.length - 1] === normalized ? targets.slice(0, -1) : targets;
  }

  wakeSignalPath(path: string, mode: SolidWakeMode = 'grained'): void {
    const normalized = normalizePath(path);
    if (!normalized) return;
    if (WAKE_MODE_BRANCH[mode]) this.mutator.batch(() => this.updateAll(this.targetsOf(normalized)));
    else this.updateSignal(normalized);
  }

  /**
   * Precise splice wake (preciseMutationWake): the array signal, the element signals at index >= start
   * (the untouched [0,start) prefix keeps value and index) and branch subscribers. Container mode keeps
   * the full descendant sync so the ancestor wake stays identical.
   */
  wakeArraySplice(arrayPath: string, startIndex: number): void {
    this.updateAll(this.wakesParents
      ? this.index.descendantsOf(arrayPath)
      : this.index.descendantsFromArrayIndex(arrayPath, startIndex));
    this.updateSignal(arrayPath);
    if (this.branchSubs.size > 0) this.wakeBranchSubscribers([arrayPath]);
  }

  /** Allocation-light wake path for O(1) push/pop tail mutations. */
  wakeArrayTail(arrayPath: string, index: number, branchReplaced: boolean): void {
    const indexPath = arrayPath ? `${arrayPath}.${index}` : String(index);
    if (branchReplaced) this.updateAll(this.index.descendantsOf(indexPath));
    this.updateSignal(arrayPath);
    this.updateSignal(indexPath);
    if (this.wakesParents) {
      for (const path of this.parentTargets(indexPath)) if (path !== arrayPath) this.updateSignal(path);
    }
    if (this.mutator.ownsSnapshots && arrayPath) this.updateSignal('');
    if (this.branchSubs.size > 0) this.wakeBranchSubscribers([arrayPath, indexPath]);
  }

  /** Avoid a batch and a deduplication set for a single existing primitive. */
  wakeMutation(result: StoreMutation): void {
    if (!this.wakesParents && !this.branchSubs.size && result.existed && !result.branchReplaced &&
        !result.splice && result.changed.length === 1 && !result.inserted.length && !result.deleted.length) {
      this.updateSignal(result.changed[0]!);
      return;
    }
    this.mutator.batch(() => this.flush([result]));
  }

  wakeMutations(results: readonly StoreMutation[]): void {
    if (results.length === 1) return this.wakeMutation(results[0]!);
    this.mutator.batch(() => this.flush(results));
  }

  /** Branch commits and structural edits can update several signals read by one effect.
   * Collect the union before publishing so overlapping paths and subscriptions wake once. */
  private flush(results: readonly StoreMutation[]): void {
    const paths = new Set<string>();
    const branches: string[] = [];
    for (const result of results) {
      if (result.splice) {
        const { path, start } = result.splice;
        paths.add(path);
        for (const child of this.index.descendantsFromArrayIndex(path, start)) paths.add(child);
        if (this.wakesParents) for (const parent of this.parentTargets(path)) paths.add(parent);
      } else {
        const replaced = result.replacedAt ?? (result.branchReplaced ? result.path : undefined);
        if (replaced !== undefined) branches.push(replaced);
        touchedPaths(result, paths);
        if (this.wakesParents) {
          for (const parent of result.parents) paths.add(parent);
        } else if (result.inserted.length) {
          // A deep insert can create a previously missing ancestor. Existing in-place
          // parents keep their reference and should stay asleep in grained mode.
          for (const parent of result.parents) {
            const signal = this.signals.get(parent);
            if (signal && untrack(signal[2]) !== peek(this.mutator, parent)) {
              paths.add(parent);
              branches.push(parent);
            }
          }
        }
      }
      if (this.branchSubs.size) {
        for (const ancestor of this.targetsOf(result.path)) {
          if (this.branchSubs.has(ancestor)) paths.add(ancestor);
        }
      }
    }
    for (const child of this.index.descendantsOfAny(branches)) paths.add(child);
    if (this.mutator.ownsSnapshots || this.branchSubs.has('')) paths.add('');
    this.updateAll(paths);
  }

  // Ref-counted "interested in all descendants" registration of a branch.
  addBranchSub(path: string): void {
    const key = normalizePath(path);
    this.branchSubs.set(key, (this.branchSubs.get(key) ?? 0) + 1);
  }

  removeBranchSub(path: string): void {
    const key = normalizePath(path);
    const next = (this.branchSubs.get(key) ?? 0) - 1;
    if (next <= 0) this.branchSubs.delete(key);
    else this.branchSubs.set(key, next);
  }

  // Wakes each registered branch signal that is an ancestor-or-self of a changed path (only the branch
  // signal itself, so its $liveQuery memo recomputes once). O(changed paths x depth).
  private wakeBranchSubscribers(changedPaths: Iterable<string>): void {
    const woken = new Set<string>();
    this.wakeIfSubscribed('', woken);
    for (const path of changedPaths) {
      if (!path) continue;
      this.wakeIfSubscribed(path, woken);
      for (const ancestor of this.targetsOf(normalizePath(path))) this.wakeIfSubscribed(ancestor, woken);
    }
  }

  private wakeIfSubscribed(candidate: string, woken: Set<string>): void {
    if (this.branchSubs.has(candidate) && !woken.has(candidate)) {
      woken.add(candidate);
      this.updateSignal(candidate);
    }
  }

  /** Proxy-graph sizes for devtools PROXY_METRICS. */
  getProxyMetrics(): SolidProxyMetrics {
    return { signals: this.signals.size, proxies: this.registry.size, branchSubs: this.branchSubs.size };
  }

  destroy(): void {
    this.signals.clear();
    this.index = new SignalTrie();
    this.branchSubs.clear();
    this.ancestorCache.clear();
    this.registry.clear();
  }
}
