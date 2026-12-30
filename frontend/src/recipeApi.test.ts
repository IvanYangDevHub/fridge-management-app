// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import { ListRequestError } from './listRequest';
import { listedAs, parseRecommendations, readBasis, readRecommendations } from './recipeApi';

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const recipe = (id: string, extra: Record<string, unknown> = {}) => ({
  id, title: `菜${id}`, steps: ['切。', '炒。', '盛盤。'],
  uses: [{ inventoryId: 'i1', name: '牛番茄', expiresAt: '2026-12-31' }, { inventoryId: 'i2', name: '高麗菜', expiresAt: null }],
  missing: [{ key: 'egg', name: '雞蛋', shoppingIds: ['s1'] }], seasonings: ['鹽'], ...extra,
});
const valid = { mode: 'expiring', date: '2026-12-30', recipes: [recipe('a')] };

afterEach(() => vi.unstubAllGlobals());

test('a valid answer is kept as it is', () => {
  expect(parseRecommendations(valid)).toEqual(valid);
});

test('only the first three recipes and the first two missing ingredients of each are kept', () => {
  const missing = ['egg', 'scallion', 'pork'].map((key) => ({ key, name: key, shoppingIds: [] }));
  const parsed = parseRecommendations({ ...valid, recipes: ['a', 'b', 'c', 'd'].map((id) => recipe(id, { missing })) })!;
  expect(parsed.recipes.map((entry) => entry.id)).toEqual(['a', 'b', 'c']);
  expect(parsed.recipes[0].missing.map((entry) => entry.key)).toEqual(['egg', 'scallion']);
});

test('none never shows recipes, and a mode without any is none', () => {
  expect(parseRecommendations({ ...valid, mode: 'none' })).toEqual({ mode: 'none', date: '2026-12-30', recipes: [] });
  expect(parseRecommendations({ ...valid, mode: 'pantry', recipes: [] })).toEqual({ mode: 'none', date: '2026-12-30', recipes: [] });
});

test.each([
  ['not an object', null],
  ['an unknown mode', { ...valid, mode: 'other' }],
  ['no date', { ...valid, date: undefined }],
  ['a date of another form', { ...valid, date: '2026/12/30' }],
  ['an impossible date', { ...valid, date: '2026-02-30' }],
  ['recipes that are not a list', { ...valid, recipes: {} }],
  ['a recipe that is not an object', { ...valid, recipes: ['a'] }],
  ['a recipe without an id', { ...valid, recipes: [recipe('a', { id: 1 })] }],
  ['a recipe without a title', { ...valid, recipes: [recipe('a', { title: null })] }],
  ['steps that are not a list', { ...valid, recipes: [recipe('a', { steps: '切' })] }],
  ['a step that is not text', { ...valid, recipes: [recipe('a', { steps: [1] })] }],
  ['uses that are not a list', { ...valid, recipes: [recipe('a', { uses: null })] }],
  ['a use that is not an object', { ...valid, recipes: [recipe('a', { uses: ['牛番茄'] })] }],
  ['a use without its inventory id', { ...valid, recipes: [recipe('a', { uses: [{ name: '牛番茄', expiresAt: null }] })] }],
  ['a use without a name', { ...valid, recipes: [recipe('a', { uses: [{ inventoryId: 'i1', expiresAt: null }] })] }],
  ['a use without its date', { ...valid, recipes: [recipe('a', { uses: [{ inventoryId: 'i1', name: '牛番茄' }] })] }],
  ['a use with a date of another form', { ...valid, recipes: [recipe('a', { uses: [{ inventoryId: 'i1', name: '牛番茄', expiresAt: 'tomorrow' }] })] }],
  ['missing ingredients that are not a list', { ...valid, recipes: [recipe('a', { missing: 'egg' })] }],
  ['a missing ingredient that is not an object', { ...valid, recipes: [recipe('a', { missing: [null] })] }],
  ['a missing ingredient without a key', { ...valid, recipes: [recipe('a', { missing: [{ name: '雞蛋', shoppingIds: [] }] })] }],
  ['a missing ingredient without a name', { ...valid, recipes: [recipe('a', { missing: [{ key: 'egg', shoppingIds: [] }] })] }],
  ['shopping ids that are not a list', { ...valid, recipes: [recipe('a', { missing: [{ key: 'egg', name: '雞蛋' }] })] }],
  ['a shopping id that is not text', { ...valid, recipes: [recipe('a', { missing: [{ key: 'egg', name: '雞蛋', shoppingIds: [7] }] })] }],
  ['seasonings that are not a list', { ...valid, recipes: [recipe('a', { seasonings: undefined })] }],
  ['a seasoning that is not text', { ...valid, recipes: [recipe('a', { seasonings: [{}] })] }],
])('an answer with %s is not accepted', (_case, value) => {
  expect(parseRecommendations(value)).toBeNull();
});

test('reading asks the household route and returns the checked answer', async () => {
  const fetcher = vi.fn(async () => json(valid));
  vi.stubGlobal('fetch', fetcher);
  const signal = new AbortController().signal;
  await expect(readRecommendations('home', signal)).resolves.toEqual(valid);
  expect(fetcher).toHaveBeenCalledWith('/api/households/home/recipes/recommendations', { signal });
});

test.each([403, 404, 500])('an answer of %i throws its status', async (status) => {
  vi.stubGlobal('fetch', vi.fn(async () => json({}, status)));
  const error = await readRecommendations('home', new AbortController().signal).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(ListRequestError);
  expect(error).toMatchObject({ status, message: `伺服器錯誤 ${status}` });
});

test.each([
  ['the wrong shape', () => json({ mode: 'expiring' })],
  ['no JSON', () => new Response('<html>', { status: 200 })],
])('an answer of %s is a failed read', async (_case, answer) => {
  vi.stubGlobal('fetch', vi.fn(async () => answer()));
  await expect(readRecommendations('home', new AbortController().signal)).rejects.toMatchObject({ status: 200, message: '推薦的格式不正確' });
});

test('an ingredient is on the list through a matched or same-named item that is not bought yet', () => {
  const missing = { key: 'scallion', name: ' 青蔥 ', shoppingIds: ['s2', 's3'] };
  const basis = new Map([['s2', '蔥'], ['s3', '蔥']]);
  expect(listedAs(missing, [{ id: 's2', name: '蔥', completed: false }], basis)?.name).toBe('蔥');
  expect(listedAs(missing, [{ id: 'x', name: '青蔥', completed: false }], basis)?.id).toBe('x');
  expect(listedAs(missing, [{ id: 's3', name: '蔥', completed: true }, { id: 'y', name: '青蔥 ', completed: true }], basis)).toBeUndefined();
});

test('a matched item counts only while it keeps the name the recommendation was worked out with', () => {
  const missing = { key: 'tomato', name: '番茄', shoppingIds: ['s1'] };
  // Renamed to something else since, or matched without a basis to tell its name then: an unrelated item.
  expect(listedAs(missing, [{ id: 's1', name: '牛奶', completed: false }], new Map([['s1', '牛番茄']]))).toBeUndefined();
  expect(listedAs(missing, [{ id: 's1', name: '牛番茄', completed: false }], new Map())).toBeUndefined();
  // Spaces around the name are not a rename.
  expect(listedAs(missing, [{ id: 's1', name: ' 牛番茄 ', completed: false }], new Map([['s1', '牛番茄']]))?.id).toBe('s1');
  // A same-named item needs no basis.
  expect(listedAs(missing, [{ id: 's9', name: '番茄', completed: false }], new Map())?.id).toBe('s9');
});

test('the basis cached with recommendations is read back, keeping only named entries', () => {
  expect(readBasis({ basis: { s1: '牛番茄', s2: 3 } })).toEqual(new Map([['s1', '牛番茄']]));
  expect(readBasis({ mode: 'none' })).toEqual(new Map());
  expect(readBasis({ basis: null })).toEqual(new Map());
  expect(readBasis(null)).toEqual(new Map());
});
