/** Solid's optional snapshot writes over the framework-independent JSON copy-on-write planner. */
import {
  createJsonPathPlan, getJsonBySegments, isNumericSegment, JsonWriteOwnership, type JsonMutationResult,
} from '@adsq/jsnq/data-engine';
import { deleteResult, setResult } from '../internal/util';

export type OwnedMutation = JsonMutationResult & {
  replacedAt?: string;
  splice?: { path: string; start: number };
};

export class OwnedSolidState<T extends object> {
  private readonly ownership = new JsonWriteOwnership();

  constructor(public data: T) {}

  observe(value: unknown): void {
    if (value !== null && typeof value === 'object') this.ownership.observe();
  }

  write(path: string, value: unknown): OwnedMutation {
    const plan = createJsonPathPlan(path);
    if (!plan.segments.length) return setResult(path, this.data, value, true);
    let previous: unknown;
    let existed = false;
    let replacedAt: string | undefined;
    this.data = this.ownership.update(this.data, plan.segments, (old, present) => {
      previous = old;
      existed = present;
      return value;
    }, depth => { replacedAt = plan.segments.slice(0, depth).join('.'); });
    const mutation = setResult(path, previous, value, existed) as OwnedMutation;
    if (replacedAt !== undefined) mutation.replacedAt = replacedAt;
    return mutation;
  }

  setValueOnly(path: string, value: unknown): void {
    if (!path) this.data = value as T;
    else this.data = this.ownership.update(this.data, createJsonPathPlan(path).segments, () => value);
  }

  ownArray(array: unknown[]): unknown[] {
    this.ownership.beginWrite();
    return this.ownership.own(array);
  }

  delete(path: string): OwnedMutation {
    const plan = createJsonPathPlan(path);
    const parent = getJsonBySegments<Record<string, unknown>>(this.data, plan.parentSegments);
    const key = plan.key;
    if (key === null || parent === null || typeof parent !== 'object') return deleteResult(path, undefined, false);
    const previous = parent[key];
    const existed = Object.prototype.hasOwnProperty.call(parent, key);
    const start = isNumericSegment(key) && Array.isArray(parent) ? Number(key) : undefined;
    const shifted = start !== undefined && Array.isArray(parent) && start < parent.length;
    if (existed || shifted) this.data = this.ownership.remove(this.data, plan.segments);
    const mutation = deleteResult(path, previous, existed) as OwnedMutation;
    if (shifted) mutation.splice = { path: plan.parentSegments.join('.'), start: start! };
    return mutation;
  }
}
