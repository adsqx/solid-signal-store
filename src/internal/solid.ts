// The one place that knows which Solid runs. One source serves 1.8/1.9 and 2: the only name looked up that a version may
// lack is `batch` (gone in 2, where every write waits for the next flush). It stays a plain member access of the namespace,
// the form that keeps tree shaking whole in Vite, Rollup, Rolldown and esbuild.
import * as Solid from 'solid-js';

const batch1 = Solid.batch as typeof Solid.batch | undefined;

/** Solid 2: writes reach memos, effects and the DOM at the next flush, effects have two halves, a nested root dies with its parent. */
export const SOLID_2 = !batch1;

export const batch: <T>(fn: () => T) => T = batch1 ?? (fn => fn());

/** A root that lives until its own `dispose`, whoever creates it. */
export const createDetachedRoot: <T>(fn: (dispose: () => void) => T) => T = SOLID_2
  ? fn => Solid.runWithOwner(null, () => Solid.createRoot(fn))!
  : Solid.createRoot;

/** Reads in `source`, acts in `run`. Nothing `run` reads is a dependency, and an error of either half goes to `fail`. */
export function watch<T>(source: () => T, run: (value: T) => void, fail: (error: unknown) => void): void {
  if (SOLID_2) {
    const effect = (value: T) => { try { run(value); } catch (error) { fail(error); } };
    (Solid.createEffect as unknown as (source: () => T, run: object) => void)(source, { effect, error: fail });
    return;
  }
  Solid.createEffect(() => {
    try {
      const value = source();
      Solid.untrack(() => run(value));
    } catch (error) {
      Solid.untrack(() => fail(error));
    }
  });
}
