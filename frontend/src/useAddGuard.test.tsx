// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import type { Recipe } from './recipeApi';
import type { Lists } from './Shell';
import type { ShoppingItem } from './shoppingApi';
import { NETWORK_ERROR_EVENT } from './network';
import { useAddGuard, type AddResult } from './useAddGuard';
import type { ReadResult, SaveOutcome, SaveOptions } from './useListSync';

const egg = { key: 'egg', name: '雞蛋', shoppingIds: [] };
const scallion = { key: 'scallion', name: '青蔥', shoppingIds: [] };
const recipe: Recipe = { id: 'tomato-egg', title: '番茄炒蛋', steps: [], uses: [], missing: [egg, scallion], seasonings: [] };
/** No shopping list entry matched by ID. */
const none = new Map<string, string>();
const soup: Recipe = { id: 'egg-soup', title: '蛋花湯', steps: [], uses: [], missing: [egg], seasonings: [] };

function defer<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A shopping list whose save and read answer as each test says. */
function fakeLists(householdId = 'home') {
  let list: ShoppingItem[] = [];
  const saves: ((current: ShoppingItem[]) => ShoppingItem[])[] = [];
  const shopping = {
    entries: list,
    current: () => list,
    token: () => ({ readSeq: 0, appliedSeq: 0 }),
    update: vi.fn(async (change: (current: ShoppingItem[]) => ShoppingItem[], _options?: SaveOptions): Promise<SaveOutcome> => {
      saves.push(change);
      return 'saved';
    }),
    syncLatest: vi.fn(async (): Promise<ReadResult> => 'applied'),
  };
  const lists = {
    scope: { householdId, code: '' }, connection: { readOnly: false }, setToast: vi.fn(), shopping,
  };
  return {
    lists: lists as unknown as Lists, shopping, saves, setToast: lists.setToast,
    set(next: ShoppingItem[]) { list = next; shopping.entries = next; },
    offline(readOnly: boolean) { lists.connection.readOnly = readOnly; },
  };
}

function setup(fake = fakeLists()) {
  const hook = renderHook(({ lists }) => useAddGuard(lists), { initialProps: { lists: fake.lists } });
  return { ...fake, hook, guard: () => hook.result.current };
}

test('nothing is sent offline, without anything wanted, or while another addition runs', async () => {
  const { guard, shopping, offline } = setup();
  offline(true);
  await act(() => guard().add(recipe, [egg], none));
  offline(false);
  await act(() => guard().add(recipe, [], none));
  expect(shopping.update).not.toHaveBeenCalled();

  const save = defer<SaveOutcome>();
  shopping.update.mockReturnValueOnce(save.promise);
  let first!: Promise<void>;
  act(() => {
    // Two presses before React renders again: only the first one starts.
    first = guard().add(recipe, [egg], none);
    void guard().add(soup, [egg], none);
  });
  expect(shopping.update).toHaveBeenCalledTimes(1);
  expect(guard().busy).toEqual({ recipeId: 'tomato-egg', phase: 'adding' });
  await act(async () => { save.resolve('saved'); await first; });
  expect(guard().busy).toBeNull();
});

test('a save adds only what is not on the list yet, under its shopping-list name', async () => {
  const { guard, shopping, saves, set, setToast } = setup();
  set([{ id: 'x', name: '青蔥', completed: false }]);
  vi.spyOn(crypto, 'randomUUID').mockReturnValue('1-2-3-4-5');
  await act(() => guard().add(recipe, [egg, scallion], none));
  expect(shopping.update.mock.calls[0][1]).toMatchObject({ silent: true });
  expect(saves[0]([{ id: 'x', name: '青蔥', completed: false }])).toEqual([
    { id: 'x', name: '青蔥', completed: false }, { id: '1-2-3-4-5', name: '雞蛋', completed: false },
  ]);
  expect(setToast).toHaveBeenCalledWith(expect.objectContaining({ message: '已把 2 項加入採買清單' }));
});

test('a skipped save tells nothing', async () => {
  const { guard, shopping, setToast } = setup();
  shopping.update.mockResolvedValueOnce('skipped');
  await act(() => guard().add(recipe, [egg], none));
  expect(setToast).not.toHaveBeenCalled();
  expect(shopping.syncLatest).not.toHaveBeenCalled();
  expect(guard().busy).toBeNull();
});

test('away from the today page, each kind of result is told in a toast', async () => {
  const { guard, shopping, setToast, set } = setup();
  const told = () => setToast.mock.calls.at(-1)?.[0].message;

  shopping.update.mockResolvedValueOnce('failed');
  await act(() => guard().add(recipe, [egg, scallion], none));
  expect(told()).toBe('「番茄炒蛋」的缺料沒有加入，回到「今天」可以再試一次');

  shopping.update.mockResolvedValueOnce('failed');
  set([{ id: 'e', name: '雞蛋', completed: false }]);
  await act(() => guard().add(recipe, [egg, scallion], none));
  expect(told()).toBe('「番茄炒蛋」只加入了 1 項，回到「今天」可以加入其餘的');

  // Offline (a request that never reached the server, or the browser's own event), the reconnect reads the list.
  setToast.mockClear();
  const reads = shopping.syncLatest.mock.calls.length;
  for (const event of [NETWORK_ERROR_EVENT, 'offline']) {
    shopping.update.mockImplementationOnce(async () => { window.dispatchEvent(new Event(event)); return 'unreachable'; });
    await act(() => guard().add(soup, [scallion], none));
  }
  expect(setToast).not.toHaveBeenCalled();
  expect(shopping.syncLatest).toHaveBeenCalledTimes(reads);

  set([]);
  shopping.update.mockResolvedValueOnce('conflict');
  shopping.syncLatest.mockResolvedValueOnce('stale');
  await act(() => guard().add(recipe, [egg, scallion], none));
  expect(told()).toBe('無法確認「番茄炒蛋」的缺料是否已加入，請回到「今天」重新整理採買清單');
  expect(guard().unconfirmed).toEqual([{ recipeId: 'tomato-egg', title: '番茄炒蛋', wanted: [egg, scallion], basis: none, names: ['雞蛋', '青蔥'], retried: false }]);
});

test('an answer lost while the app stays writable is confirmed by reading the list before anything is sent again', async () => {
  const { guard, shopping, setToast, set } = setup();
  shopping.update.mockResolvedValueOnce('unreachable');
  shopping.syncLatest.mockImplementationOnce(async () => { set([{ id: 'e', name: '雞蛋', completed: false }]); return 'applied'; });
  await act(() => guard().add(soup, [egg], none));
  expect(shopping.syncLatest).toHaveBeenCalledTimes(1);
  expect(setToast).toHaveBeenCalledWith(expect.objectContaining({ message: '已把 1 項加入採買清單' }));

  set([]);
  shopping.update.mockResolvedValueOnce('unreachable');
  await act(() => guard().add(soup, [egg], none));
  expect(setToast).toHaveBeenLastCalledWith({ message: '「蛋花湯」的缺料沒有加入，回到「今天」可以再試一次' });
});

test('an unconfirmed name holds every recipe that misses it until a refresh settles all batches', async () => {
  const { guard, shopping, setToast, set, offline } = setup();
  shopping.update.mockResolvedValueOnce('failed');
  shopping.syncLatest.mockResolvedValueOnce('failed');
  await act(() => guard().add(recipe, [egg], none));
  expect(guard().waiting(egg, none)).toBe(true);
  expect(guard().waiting(scallion, none)).toBe(false);
  await act(() => guard().add(soup, [egg], none));
  expect(shopping.update).toHaveBeenCalledTimes(1);

  shopping.update.mockResolvedValueOnce('failed');
  shopping.syncLatest.mockResolvedValueOnce('failed');
  const other = { ...soup, id: 'scallion-pancake', title: '蔥油餅', missing: [scallion] };
  await act(() => guard().add(other, [scallion], none));
  expect(guard().unconfirmed).toHaveLength(2);

  // Offline, or with a refresh running, a refresh does nothing.
  offline(true);
  await act(() => guard().resync('tomato-egg'));
  offline(false);
  const read = defer<ReadResult>();
  shopping.syncLatest.mockReturnValueOnce(read.promise);
  let running!: Promise<void>;
  act(() => {
    running = guard().resync('tomato-egg');
    void guard().resync('egg-soup');
  });
  expect(guard().busy).toEqual({ recipeId: 'tomato-egg', phase: 'confirming' });
  expect(shopping.syncLatest).toHaveBeenCalledTimes(3);
  // Failing again keeps the guard, now saying so; nobody listens here, so nothing more is told.
  await act(async () => { read.resolve('failed'); await running; });
  expect(guard().unconfirmed.map((batch) => batch.retried)).toEqual([true, true]);

  setToast.mockClear();
  set([{ id: 'e', name: '雞蛋', completed: false }]);
  expect(guard().waiting(egg, none)).toBe(false);
  await act(() => guard().resync('tomato-egg'));
  expect(guard().unconfirmed).toEqual([]);
  expect(setToast).toHaveBeenCalledTimes(1);
  expect(setToast).toHaveBeenCalledWith({ message: '已重新整理採買清單，請回到「今天」確認剛才的加入結果' });
});

test('one batch settled by a refresh away from the page is told like an addition', async () => {
  const { guard, shopping, setToast } = setup();
  shopping.update.mockResolvedValueOnce('failed');
  shopping.syncLatest.mockResolvedValueOnce('failed');
  await act(() => guard().add(recipe, [egg], none));
  await act(() => guard().resync('tomato-egg'));
  expect(setToast).toHaveBeenLastCalledWith({ message: '「番茄炒蛋」的缺料沒有加入，回到「今天」可以再試一次' });
});

test('a listener gets every result instead of the toasts, a refresh that failed again too', async () => {
  const { guard, shopping, setToast } = setup();
  const heard: [string, AddResult][] = [];
  guard().onResult.current = (id, result) => heard.push([id, result]) > 0;
  shopping.update.mockImplementationOnce(async (_change, options) => { options!.onError!('伺服器錯誤 500'); return 'failed'; });
  await act(() => guard().add(recipe, [egg], none));
  shopping.update.mockResolvedValueOnce('conflict');
  await act(() => guard().add(recipe, [egg], none));
  shopping.update.mockResolvedValueOnce('failed');
  shopping.syncLatest.mockResolvedValueOnce('failed').mockResolvedValueOnce('failed');
  await act(() => guard().add(soup, [egg], none));
  await act(() => guard().resync('egg-soup'));
  expect(heard).toEqual([
    ['tomato-egg', { kind: 'failed', message: '伺服器錯誤 500' }],
    ['tomato-egg', { kind: 'failed', message: '清單已被其他成員更新' }],
    ['egg-soup', { kind: 'unknown' }],
    ['egg-soup', { kind: 'unknown' }],
  ]);
  expect(setToast).not.toHaveBeenCalled();
});

test('another household drops what the one before is still waiting for', async () => {
  const fake = fakeLists();
  const { guard, shopping, setToast, hook } = setup(fake);
  const other = { ...fakeLists('cottage'), shopping, setToast };
  const otherLists = { ...(other.lists as object), shopping, setToast } as unknown as Lists;

  // While saving.
  const save = defer<SaveOutcome>();
  shopping.update.mockReturnValueOnce(save.promise);
  let adding!: Promise<void>;
  act(() => { adding = guard().add(recipe, [egg], none); });
  hook.rerender({ lists: otherLists });
  expect(guard().busy).toBeNull();
  await act(async () => { save.resolve('saved'); await adding; });
  expect(setToast).not.toHaveBeenCalled();

  // While confirming, and with the read telling the household is closed.
  for (const answer of ['applied', 'closed'] as const) {
    const read = defer<ReadResult>();
    shopping.update.mockResolvedValueOnce('failed');
    shopping.syncLatest.mockReturnValueOnce(read.promise);
    act(() => { adding = guard().add(recipe, [egg], none); });
    await act(async () => {});
    expect(guard().busy).toEqual({ recipeId: 'tomato-egg', phase: 'confirming' });
    if (answer === 'applied') hook.rerender({ lists: fake.lists });
    await act(async () => { read.resolve(answer); await adding; });
    expect(setToast).not.toHaveBeenCalled();
    expect(guard().unconfirmed).toEqual([]);
  }
  expect(guard().busy).toBeNull();
});

test('another household ends a refresh, whose late answer changes nothing', async () => {
  const fake = fakeLists();
  const { guard, shopping, setToast, hook } = setup(fake);
  shopping.update.mockResolvedValueOnce('failed');
  shopping.syncLatest.mockResolvedValueOnce('failed');
  await act(() => guard().add(recipe, [egg], none));
  setToast.mockClear();
  for (const answer of ['closed', 'failed'] as const) {
    const read = defer<ReadResult>();
    shopping.syncLatest.mockReturnValueOnce(read.promise);
    let running!: Promise<void>;
    act(() => { running = guard().resync('tomato-egg'); });
    if (answer === 'failed') hook.rerender({ lists: { ...(fake.lists as object), scope: { householdId: 'cottage', code: '' } } as unknown as Lists });
    await act(async () => { read.resolve(answer); await running; });
    expect(setToast).not.toHaveBeenCalled();
  }
  expect(guard().unconfirmed).toEqual([]);
  expect(guard().busy).toBeNull();
});

test('several batches settled on the today page share one toast, so a later success cannot hide an earlier failure', async () => {
  const { guard, shopping, setToast, set } = setup();
  const other = { ...soup, id: 'scallion-pancake', title: '蔥油餅', missing: [scallion] };
  const tofu = { key: 'tofu', name: '豆腐', shoppingIds: [] };
  const third = { ...soup, id: 'tofu-soup', title: '豆腐湯', missing: [tofu] };
  /** Settles three unconfirmed batches with the list holding `listed`, the page showing the recipes in `shown`. */
  async function settle(listed: ShoppingItem[], shown: string[]) {
    for (const each of [recipe, other, third]) {
      shopping.update.mockResolvedValueOnce('failed');
      shopping.syncLatest.mockResolvedValueOnce('failed');
      await act(() => guard().add(each, [each.missing[0]], none));
    }
    expect(guard().unconfirmed).toHaveLength(3);
    const heard: [string, AddResult][] = [];
    guard().onResult.current = (id, result) => heard.push([id, result]) > 0 && shown.includes(id);
    setToast.mockClear();
    set(listed);
    await act(() => guard().resync('tomato-egg'));
    set([]);
    guard().onResult.current = null;
    return heard;
  }

  // The failed tomato-egg is collapsed, then two successes: one toast sends back to the page, none says only "added".
  const scallionListed = { id: 's', name: '青蔥', completed: false };
  const tofuListed = { id: 't', name: '豆腐', completed: false };
  const heard = await settle([scallionListed, tofuListed], ['scallion-pancake']);
  expect(heard).toEqual([
    ['tomato-egg', { kind: 'failed', message: null }],
    ['scallion-pancake', { kind: 'saved', count: 1 }],
    ['tofu-soup', { kind: 'saved', count: 1 }],
  ]);
  expect(setToast).toHaveBeenCalledTimes(1);
  expect(setToast).toHaveBeenCalledWith({ message: '已重新整理採買清單，請回到「今天」確認剛才的加入結果' });

  // Failures shown in their recipes, successes hidden or not: the successes are told together.
  await settle([scallionListed, tofuListed], ['tomato-egg']);
  expect(setToast).toHaveBeenCalledTimes(1);
  expect(setToast).toHaveBeenCalledWith(expect.objectContaining({ message: '已把 2 項加入採買清單' }));

  // Every result shown in its recipe, none of them a success: nothing goes into a toast.
  await settle([], ['tomato-egg', 'scallion-pancake', 'tofu-soup']);
  expect(setToast).not.toHaveBeenCalled();
});
