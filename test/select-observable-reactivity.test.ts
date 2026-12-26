import { createRoot } from 'solid-js';
import { createSolidStore } from '../src';
import { settle } from './support/solid';

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

const scenario = createRoot((dispose) => {
  const api = createSolidStore({
    user: {
      name: 'Ada',
      stats: { count: 0 },
    },
  }, 'solid_select_observable');
  const store = api.store as any;
  const values: string[] = [];
  const observable = api.select((state: any) => `${state.user.name()}#${state.user.stats.count()}`);
  const subscription = observable.subscribe((value) => values.push(value));
  return { api, store, values, observable, subscription, dispose };
});
settle();

assert(scenario.values.length === 1, `select: expected immediate value, got ${scenario.values.length}`);
assert(scenario.values[0] === 'Ada#0', `select: initial value ${scenario.values[0]}`);
assert(scenario.observable.value === 'Ada#0', 'select: value getter initial');

scenario.store.user.stats.count = 1;
await flush();
assert(scenario.values.at(-1) === 'Ada#1', `select: proxy mutation emitted ${scenario.values.join(',')}`);
assert(scenario.observable.value === 'Ada#1', 'select: value getter after proxy mutation');

scenario.api.setValue('user.name', 'Grace');
await flush();
assert(scenario.values.at(-1) === 'Grace#1', `select: setValue emitted ${scenario.values.join(',')}`);

const projectedValues: Array<{ count: number; name: string }> = [];
const projected = scenario.api.select(
  (state: any) => ({ count: state.user.stats.count(), name: state.user.name() }),
  {
    immediate: false,
    equals: (a, b) => a.count === b.count,
  }
);
const projectedSubscription = projected.subscribe((value) => projectedValues.push(value));
await flush();
assert(projectedValues.length === 0, `select: immediate false should skip initial emission, got ${projectedValues.length}`);

scenario.store.user.name = 'Ignored By Equals';
await flush();
assert(projectedValues.length === 0, 'select: custom equals should suppress same-count projection');

scenario.store.user.stats.count = 2;
await flush();
assert(projectedValues.length === 1, `select: custom equals should emit count change, got ${projectedValues.length}`);
assert(projectedValues[0].count === 2, `select: projected count ${projectedValues[0].count}`);
projectedSubscription.dispose();

let capturedError: unknown;
const errorObservable = scenario.api.select((state: any) => state.user.name(), {
  onError: (error) => { capturedError = error; },
});
const errorSubscription = errorObservable.subscribe(() => {
  throw new Error('subscriber boom');
});
await flush();
assert(capturedError instanceof Error && capturedError.message === 'subscriber boom', 'select: onError captures subscriber errors');
errorSubscription.unsubscribe();

const beforeUnsubscribe = scenario.values.length;
scenario.subscription.unsubscribe();
scenario.store.user.stats.count = 3;
await flush();
assert(scenario.values.length === beforeUnsubscribe, 'select: unsubscribe stops emissions');

scenario.dispose();
console.log('All solid select observable reactivity tests passed.');

// A projection created by one owner may be consumed by an independently
// mounted listener. Disposing the producer must not freeze the subscribed read.
const shared = createSolidStore({value: 1}, 'shared_projection_owner');
const original = createRoot(dispose => ({dispose, projection: shared.select(s => s.value())}));
const independentValues: number[] = [];
const independent = original.projection.subscribe(value => independentValues.push(value)); settle();
original.dispose();
shared.draft.value = 2;
await flush();
assert(independentValues.join(',') === '1,2', 'select: independent subscription outlives the projection creator');
assert(original.projection.value === 2, 'select: current value getter after producer owner disposal');
independent.unsubscribe();
shared.draft.value = 3;
await flush();
assert(independentValues.join(',') === '1,2', 'select: independent listener stops after its own cleanup');
shared.destroy();

const tracked = createSolidStore({x:1,other:0},'observer_isolation');
let evaluations=0;
const selectorErrors: unknown[]=[];
const observed: number[]=[];
const watch=tracked.select(s=>{
  evaluations++;
  const x=s.x();
  if(x===2) throw Error('unavailable');
  return x;
},{onError:e=>selectorErrors.push(e)}).subscribe(x=>{
  tracked.store.other();
  observed.push(x);
});
settle();
tracked.draft.other=1; settle();
assert(evaluations===1,'subscriber reads must not expand projection dependencies');
tracked.draft.x=2; settle();
tracked.draft.x=3; settle();
assert(selectorErrors.length===1 && observed.join(',')==='1,3','report a projection error and recover on the next value');
watch.dispose();
tracked.destroy();
