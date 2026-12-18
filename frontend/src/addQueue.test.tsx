// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { useAddQueue } from './addQueue';
import type { FoodItem } from './inventoryApi';

const food: FoodItem = { id: 'x', name: '蛋', quantity: 2, unit: '個', location: 'fridge', category: 'protein', expiresAt: null, createdAt: 'stamp', status: 'active' };
test('queue retries failed writes after reload, avoids a duplicate already on the server, and supports removal and discard', async () => {
  const current = [food];
  const update = vi.fn().mockResolvedValueOnce('failed').mockResolvedValueOnce('saved');
  const reload = vi.fn(async () => {});
  const settled = vi.fn();
  const { result } = renderHook(() => useAddQueue(() => ({ update, current: () => current, reload }), settled));
  await act(async () => result.current.add(food));
  expect(result.current.entries[0].status).toBe('failed');
  const key = result.current.entries[0].key;
  await act(async () => result.current.retry(key));
  expect(reload).toHaveBeenCalled();
  expect(update).toHaveBeenCalledTimes(1); // retry discovers the lost response was already committed
  expect(result.current.entries[0].status).toBe('added');
  act(() => result.current.forgetAdded());
  expect(result.current.entries).toHaveLength(0);
  act(() => result.current.add(food));
  act(() => result.current.remove(result.current.entries.at(-1)!.key));
  expect(result.current.entries).toHaveLength(0);
  await act(async () => result.current.add(food));
  expect(settled).toHaveBeenCalledWith(expect.objectContaining({ status: 'added' }));
  act(() => result.current.discardFailed());
});

test('retry without a key retries every failed entry and leaves active entries unchanged', async () => {
  const update = vi.fn().mockResolvedValueOnce('failed').mockResolvedValueOnce('failed').mockResolvedValueOnce('saved').mockResolvedValueOnce('saved');
  const settled = vi.fn();
  const { result } = renderHook(() => useAddQueue(() => ({ update, current: () => [], reload: async () => {} }), settled));
  await act(async () => { result.current.add(food); result.current.add({ ...food, name: '麵包' }); });
  expect(result.current.entries.map(({ status }) => status)).toEqual(['failed', 'failed']);
  await act(async () => result.current.retry('no-such-key'));
  expect(result.current.entries.map(({ status }) => status)).toEqual(['failed', 'failed']);
  expect(update).toHaveBeenCalledTimes(2);
  await act(async () => result.current.retry());
  expect(result.current.entries.map(({ status }) => status)).toEqual(['added', 'added']);
  expect(update).toHaveBeenCalledTimes(4);
  expect(settled).toHaveBeenCalledTimes(4);
});
