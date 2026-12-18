import { afterEach, expect, test, vi } from 'vitest';
import { saveInventory, safeFood, type FoodItem } from './inventoryApi';
const food = (patch: Partial<FoodItem> = {}): FoodItem => ({ id: 'a', name: '豆腐', quantity: 1, unit: '盒', location: 'fridge', category: 'other', expiresAt: null, createdAt: 'now', status: 'active', ...patch });
afterEach(() => vi.unstubAllGlobals());
test('safeFood normalizes invalid quantity and invalid or unknown enum values', () => {
  expect(safeFood(food({ quantity: Infinity, unit: 3 as never, category: null as never, location: 'unknown' as never, expiresAt: '2026-02-30', status: 'deleted' as never, createdAt: null as never }))).toMatchObject({ quantity: 1, unit: '份', category: 'other', location: 'fridge', expiresAt: null, status: 'active', createdAt: '' });
});
test('saving household inventory posts new rows and skips unchanged rows', async () => {
  const post = vi.fn(async () => new Response(JSON.stringify({ ...food(), version: 1 }), { status: 200 }));
  vi.stubGlobal('fetch', post);
  const signal = new AbortController().signal;
  const created = food();
  expect(await saveInventory({ householdId: 'h', code: '' }, [], [created], signal)).toEqual([expect.objectContaining({ id: 'a' })]);
  expect(post).toHaveBeenCalledWith('/api/households/h/inventory', expect.objectContaining({ method: 'POST' }));
  expect(await saveInventory({ householdId: 'h', code: '' }, [created], [created], signal)).toEqual([created]);
  expect(post).toHaveBeenCalledTimes(1);
});
