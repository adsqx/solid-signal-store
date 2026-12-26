// The tests run on Solid 1.9 and on 2 (npm run test:solid2). Two things differ for them: an effect of 2 has two halves, and a
// write reaches memos and effects at the next flush.
import * as Solid from 'solid-js';

const two = Solid as unknown as { flush?: () => void; createEffect(source: () => void, run: () => void): void };

/** Everything written so far has reached memos and effects. */
export const settle = (): void => two.flush?.();

/** An effect that only counts or records what it read. */
export const createEffect: (fn: () => void) => void = two.flush ? fn => two.createEffect(fn, () => {}) : fn => Solid.createEffect(fn);
