// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import { suggestInventory } from './inventoryApi';
import { ListRequestError } from './listRequest';
import { ConvertConflict, ConvertUnknown, convertToInventory, type ConvertItem } from './shoppingApi';

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const item: ConvertItem = { shoppingItemId: 's1', shoppingItemVersion: 2, name: '鮮奶', location: 'fridge', category: 'dairy', expiresAt: null, quantity: 1, unit: '瓶' };
afterEach(() => vi.unstubAllGlobals());

test('suggestInventory posts the names and base date and keeps the answers in the names’ order, safely shaped', async () => {
  const fetcher = vi.fn(async () => json([
    { name: '鮮奶', location: 'freezer', category: 'dairy', shelfLifeDays: 7, expiresAt: '2027-01-02', source: 'history' },
    { name: '咖哩', location: 'cellar', category: 3, shelfLifeDays: 1.5, expiresAt: '2027-02-30', source: 'preset' },
    { name: '?', location: 'pantry', category: 'x', shelfLifeDays: 1, expiresAt: '2027-01-01', source: 'none' },
    null,
  ]));
  vi.stubGlobal('fetch', fetcher);
  const result = await suggestInventory('home', ['鮮奶', '咖哩', '?', '多', '少'], '2026-12-26');
  expect(fetcher).toHaveBeenCalledWith('/api/households/home/inventory/suggestions', expect.objectContaining({
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ names: ['鮮奶', '咖哩', '?', '多', '少'], baseDate: '2026-12-26' }),
  }));
  expect(result).toEqual([
    { name: '鮮奶', location: 'freezer', category: 'dairy', shelfLifeDays: 7, expiresAt: '2027-01-02', source: 'history' },
    { name: '咖哩', location: 'fridge', category: 'other', shelfLifeDays: null, expiresAt: null, source: 'preset' },
    { name: '?', location: 'fridge', category: 'other', shelfLifeDays: null, expiresAt: null, source: 'none' },
    { name: '多', location: 'fridge', category: 'other', shelfLifeDays: null, expiresAt: null, source: 'none' },
    { name: '少', location: 'fridge', category: 'other', shelfLifeDays: null, expiresAt: null, source: 'none' },
  ]);
});

test('suggestInventory throws for any other answer or shape', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 500 })));
  await expect(suggestInventory('home', ['a'], '2026-12-26')).rejects.toBeInstanceOf(ListRequestError);
  vi.stubGlobal('fetch', vi.fn(async () => json({ items: [] })));
  await expect(suggestInventory('home', ['a'], '2026-12-26')).rejects.toThrow('建議的格式不正確');
});

test('convertToInventory posts the batch and returns what was created and deleted', async () => {
  const created = { id: 'f1', name: '鮮奶', quantity: 1, unit: '瓶', location: 'fridge', category: 'dairy', expiresAt: null, createdAt: 'now', status: 'active', version: 1 };
  const fetcher = vi.fn(async () => json({ createdInventoryItems: [created], deletedShoppingItemIds: ['s1'] }));
  vi.stubGlobal('fetch', fetcher);
  await expect(convertToInventory('home', [item])).resolves.toEqual({ createdInventoryItems: [created], deletedShoppingItemIds: ['s1'] });
  expect(fetcher).toHaveBeenCalledWith('/api/households/home/shopping/convert-to-inventory', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ items: [item] }),
  }));
  // A 200 without its lists still moved the whole batch.
  vi.stubGlobal('fetch', vi.fn(async () => new Response('not json', { status: 200 })));
  await expect(convertToInventory('home', [item])).resolves.toEqual({ createdInventoryItems: [], deletedShoppingItemIds: ['s1'] });
});

test('convertToInventory tells a conflict, a refusal and an unknown result apart', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => json({ shoppingItemIds: ['s1'] }, 409)));
  await expect(convertToInventory('home', [item])).rejects.toEqual(new ConvertConflict(['s1']));
  vi.stubGlobal('fetch', vi.fn(async () => json({ shoppingItemIds: [1] }, 409)));
  await expect(convertToInventory('home', [item])).rejects.toMatchObject({ shoppingItemIds: null });
  for (const status of [400, 401, 403]) {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status })));
    await expect(convertToInventory('home', [item])).rejects.toMatchObject({ status });
  }
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 502 })));
  await expect(convertToInventory('home', [item])).rejects.toMatchObject({ network: false });
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
  const lost = convertToInventory('home', [item]);
  await expect(lost).rejects.toBeInstanceOf(ConvertUnknown);
  await expect(lost).rejects.toMatchObject({ network: true });
  vi.stubGlobal('fetch', vi.fn(async () => { throw new DOMException('aborted', 'AbortError'); }));
  await expect(convertToInventory('home', [item])).rejects.toMatchObject({ name: 'AbortError' });
});
