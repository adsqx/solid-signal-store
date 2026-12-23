/** JSON storage shared by callable nodes, the state view, arrays, and JSNQ commits. */
import {
  cloneJsonData, createJsonPathPlan, deleteJsonPath, getJsonBySegments, isNumericSegment,
  JsonWriteOwnership, readJsonPath, writeJsonPath, writeJsonPathValue,
  type JsonMutationResult, type JsonPathPlan,
} from '@adsq/jsnq/data-engine';
import { deleteResult, isBranch, setResult } from '../internal/util';

export type StoreMutation = JsonMutationResult & {
  replacedAt?: string;
  splice?: { path: string; start: number };
};

// JSNQ accepts bracket indices. The signal trie uses the canonical dotted spelling.
const planFor = (path: string): JsonPathPlan => {
  const plan = createJsonPathPlan(path);
  return path.includes('[') && !path.includes('"') && !path.includes("'")
    ? createJsonPathPlan(plan.segments.join('.')) : plan;
};

export class StoreData<T extends object> {
  private readonly ownership?: JsonWriteOwnership;
  root: T;

  constructor(initial: T, snapshots: boolean) {
    this.root = cloneJsonData(initial);
    if (snapshots) this.ownership = new JsonWriteOwnership();
  }

  get ownsSnapshots(): boolean { return !!this.ownership; }

  peek(path: string): unknown { return readJsonPath(this.root, path); }

  observe(value: unknown): void {
    if (this.ownership && isBranch(value)) this.ownership.observe();
  }

  write(path: string, value: unknown): StoreMutation {
    const plan = planFor(path);
    const mutation: StoreMutation = this.ownership
      ? this.writeOwned(plan, value, this.ownership)
      : writeJsonPath(this.root, plan, value);

    // Replacing an existing index is still an exact write. Appending or truncating
    // also changes the array and the observed tail, even in grained mode.
    if (plan.key === 'length' || (!mutation.existed && isNumericSegment(plan.key))) {
      const parent = getJsonBySegments(this.root, plan.parentSegments);
      if (Array.isArray(parent)) {
        const start = plan.key === 'length' ? Math.min(Number(mutation.previous), parent.length) : Number(plan.key);
        mutation.splice = { path: plan.parentSegments.join('.'), start };
      }
    }
    return mutation;
  }

  private writeOwned(plan: JsonPathPlan, value: unknown, ownership: JsonWriteOwnership): StoreMutation {
    if (!plan.segments.length) return setResult(plan.path, this.root, value, true);
    let previous: unknown;
    let existed = false;
    let replacedAt: string | undefined;
    this.root = ownership.update(this.root, plan.segments, (old, present) => {
      previous = old;
      existed = present;
      return value;
    }, depth => { replacedAt = plan.segments.slice(0, depth).join('.'); });
    const mutation: StoreMutation = setResult(plan.path, previous, value, existed);
    if (replacedAt !== undefined) mutation.replacedAt = replacedAt;
    return mutation;
  }

  setValueOnly(path: string, value: unknown): void {
    if (!this.ownership) writeJsonPathValue(this.root, path, value);
    else if (!path) this.root = value as T;
    else this.root = this.ownership.update(this.root, createJsonPathPlan(path).segments, () => value);
  }

  ownArray(array: unknown[]): unknown[] {
    this.ownership?.beginWrite();
    return this.ownership?.own(array) ?? array;
  }

  delete(path: string): StoreMutation {
    if (!path) return deleteResult('', this.root, true, true);
    const plan = planFor(path);
    const key = plan.key;
    if (!this.ownership && !isNumericSegment(key)) return deleteJsonPath(this.root, plan);
    const parent = getJsonBySegments<Record<string, unknown>>(this.root, plan.parentSegments);
    if (key === null || !isBranch(parent)) return deleteResult(plan.path, undefined, false);
    const start = Array.isArray(parent) && isNumericSegment(key) && Number(key) < parent.length
      ? Number(key) : undefined;
    let mutation: StoreMutation;
    if (this.ownership) {
      const existed = Object.hasOwn(parent, key);
      mutation = deleteResult(plan.path, parent[key], existed);
      if (existed || start !== undefined) this.root = this.ownership.remove(this.root, plan.segments);
    } else mutation = deleteJsonPath(this.root, plan);
    if (start !== undefined) mutation.splice = { path: plan.parentSegments.join('.'), start };
    return mutation;
  }
}
