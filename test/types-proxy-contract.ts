import { createSolidStore, type Draft, type SolidStoreProxy } from '../src';

type Post = {
  title: string;
  tags: string[];
};

type State = {
  user: {
    name: string;
    posts: Post[];
  };
};

const api = createSolidStore<State>({
  user: {
    name: 'Ada',
    posts: [{ title: 'Hello', tags: ['solid'] }],
  },
}, 'solid_type_contract');

const store = api.store;
const returned: SolidStoreProxy<State> = api.returnStore();

const name: string = store.user.name();
const firstTitle: string = store.user.posts[0].title();
const firstTag: string = store.user.posts[0].tags[0]();
const pushedLength: number = store.user.posts.push({ title: 'Next', tags: [] });
const mappedTitles: string[] = store.user.posts.map((post) => post.title);

api.select((state) => state.user.posts[0].title()).subscribe((title: string) => {
  void title;
}).dispose();

api.setValue('user.name', 'Grace');

void returned;
void name;
void firstTitle;
void firstTag;
void pushedLength;
void mappedTitles;

// State declared as an interface (no index signature) is accepted.
interface IfaceSettings { theme: string; size: number }
const ifaceStore = createSolidStore<IfaceSettings>({ theme: 'dark', size: 1 }, 'iface-contract');
void ifaceStore;

// `$draft` / `SolidStore#draft`: the plain, deep-mutable data type — assignments typecheck like plain JSON.
const draft: Draft<State> = store.$draft;
const sameDraft: Draft<State> = api.draft;
draft.user.name = 'x';
// @ts-expect-error a number is not assignable to the string field
draft.user.name = 1;
// @ts-expect-error unknown keys are rejected
draft.user.nope = 'x';
draft.user.posts.push({ title: 'Typed', tags: ['t'] });
// @ts-expect-error array elements are typed
draft.user.posts.push({ title: 1, tags: [] });
draft.user.posts[0].tags[0] = 'solid';
const draftTitle: string = draft.user.posts[0].title;
const foundPost: Post | undefined = api.draft.user.posts.find((post) => post.title === 'Hello');
store.user.$draft.name = 'nested view';
const frozen: Draft<{ readonly a: readonly { readonly b: number }[] }> = { a: [{ b: 1 }] };
frozen.a[0].b = 2;
frozen.a.push({ b: 3 });

void sameDraft;
void draftTitle;
void foundPost;

type Payment = {type:'card'; last4:string} | {type:'wire'; iban:string};
type Card = Extract<Payment,{type:'card'}>;
declare const ledger: SolidStoreProxy<{items:readonly Payment[]; slots:readonly [string,number]}>;
const isCard = (p:Payment):p is Card => p.type === 'card';
const cards: Card[] = ledger.items.filter(isCard);
const maybeCard: Card|undefined = ledger.items.find(isCard);
const label: string = ledger.slots[0]();
const count: number = ledger.slots[1]();
// @ts-expect-error a tuple label is not a number
const badSlot: number = ledger.slots[0]();
// @ts-expect-error reading a readonly array must not expose a mutable array
ledger.items().push({type:'wire',iban:'x'});

// api.state is writable plain JSON with the same shape as the model.
api.state.user.name = 'Grace';
api.state.user.posts.find((post) => post.title === 'Hello')!.tags.push('solid');
const result: number = api.batch(state => {
  state.user.posts[0].title = 'Hi';
  return state.user.posts.length;
});
const legacyResult: string = api.batch(() => store.user.name());
// @ts-expect-error a writable string is still a string
api.state.user.name = 7;
// @ts-expect-error unknown nested fields are rejected
api.batch(state => { state.user.posts[0].oops = true; });
// @ts-expect-error callable readers cannot be overwritten with plain values
store.user.name = 'bad';

type Options = { readonly tuple: readonly [name: string, count: number]; note?: string };
const options = createSolidStore<Options>({ tuple: ['rows', 1] }, 'options');
options.state.tuple[1]++;
options.state.note = 'hello';
delete options.state.note;
// @ts-expect-error tuple indices retain their individual types
options.state.tuple[0] = 2;
// @ts-expect-error tuple bounds are preserved
options.state.tuple[2] = 3;
// @ts-expect-error tuple length is not widened to number
options.state.tuple.length = 4;
const prefix: string = store.user.posts.reduce((acc, post) => acc + post.title, '');
const last: Post | undefined = store.user.posts.at(-1);
const many: string[] = store.user.posts.flatMap(post => post.tags);
store.user.posts.array().update(0, { title: prefix, tags: many });
const hit: Post | undefined = api.array('user.posts').find(post => post.tags.length > 0);
// @ts-expect-error a typed array chain requires the full model
api.array('user.posts').push({ title: 'No tags' });
// @ts-expect-error bracketed path infers the string element type
api.array('user.posts[0].tags').push(1);

const protocolKeys = createSolidStore({ then: 1 }, 'then-data');
protocolKeys.state.then++;
// @ts-expect-error callable nodes omit then to avoid Promise assimilation
protocolKeys.store.then();
