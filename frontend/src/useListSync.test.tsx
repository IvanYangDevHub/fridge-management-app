// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { ListConflict, ListRequestError, type ListScope } from './listRequest';
import { readCachedList, writeOfflineHint } from './offlineData';
import { useListSync } from './useListSync';

type Row = { id: string; v: number };
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

/** Each read waits until the test answers it, in any order. */
function setup(scope: ListScope = { householdId: 'home', code: '' }, owner?: { userId: string; householdId: string }) {
  const reads: ReturnType<typeof deferred<Row[]>>[] = [];
  const saves: ReturnType<typeof deferred<Row[]>>[] = [];
  const read = vi.fn(() => { const next = deferred<Row[]>(); reads.push(next); return next.promise; });
  const save = vi.fn(() => { const next = deferred<Row[]>(); saves.push(next); return next.promise; });
  const report = vi.fn();
  const hook = renderHook(({ scope }) => useListSync<Row>(scope, read, save, 'saved', report, { list: 'inventory', owner }), { initialProps: { scope } });
  return { reads, saves, read, save, report, hook, result: hook.result };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
});

test('an older read answering after a newer one is superseded and never replaces it', async () => {
  const { reads, result } = setup();
  reads[0].resolve([{ id: 'a', v: 1 }]);
  await flush();
  let older!: Promise<string>, newer!: Promise<string>;
  act(() => { older = result.current.syncLatest(result.current.token()); });
  await flush();
  act(() => { newer = result.current.syncLatest(result.current.token()); });
  await flush();
  reads[2].resolve([{ id: 'a', v: 3 }]);
  await act(async () => { expect(await newer).toBe('applied'); });
  reads[1].resolve([{ id: 'a', v: 2 }]);
  // A superseded read still means the list shown is the newest one.
  await act(async () => { expect(await older).toBe('applied'); });
  expect(result.current.entries).toEqual([{ id: 'a', v: 3 }]);
});

test.each([401, 403])('an older read failing with %i after a newer one was shown leaves the newer list', async (status) => {
  const { reads, result } = setup();
  reads[0].resolve([{ id: 'a', v: 1 }]);
  await flush();
  let older!: Promise<string>, newer!: Promise<string>;
  act(() => { older = result.current.syncLatest(result.current.token()); });
  await flush();
  act(() => { newer = result.current.syncLatest(result.current.token()); });
  await flush();
  reads[2].resolve([{ id: 'a', v: 3 }]);
  await act(async () => { expect(await newer).toBe('applied'); });
  reads[1].reject(new ListRequestError(status, 'denied'));
  await act(async () => { expect(await older).toBe('applied'); });
  expect(result.current.entries).toEqual([{ id: 'a', v: 3 }]);
  expect(result.current.ready).toBe(true);
  expect(result.current.loadError).toBe('');
});

test('a read crossed by a save is stale and read again; three in a row give up', async () => {
  const { reads, saves, result } = setup();
  reads[0].resolve([]);
  await flush();
  let latest!: Promise<string>;
  act(() => { latest = result.current.syncLatest(result.current.token()); });
  await flush();
  // A local change lands while each read is out.
  for (let attempt = 0; attempt < 3; attempt++) {
    await act(async () => { await result.current.apply((rows) => [...rows, { id: `x${attempt}`, v: 1 }], result.current.token()); });
    reads[1 + attempt * 2].resolve([]);
    await flush();
    // apply's own background read answers too.
    reads[2 + attempt * 2].resolve([{ id: 'bg', v: attempt }]);
    await flush();
  }
  await act(async () => { expect(await latest).toBe('stale'); });
  expect(saves).toHaveLength(0);
});

test('syncLatest waits for a running save, then reads; a read failing is failed; another household is closed', async () => {
  const { reads, saves, result, hook } = setup();
  reads[0].resolve([]);
  await flush();
  let saved!: Promise<string>;
  act(() => { saved = result.current.update([{ id: 'a', v: 1 }]); });
  let latest!: Promise<string>;
  act(() => { latest = result.current.syncLatest(result.current.token()); });
  await flush();
  expect(reads).toHaveLength(1);
  saves[0].resolve([{ id: 'a', v: 1 }]);
  await act(async () => { await saved; });
  await flush();
  reads[1].resolve([{ id: 'a', v: 2 }]);
  await act(async () => { expect(await latest).toBe('applied'); });

  act(() => { latest = result.current.syncLatest(result.current.token()); });
  await flush();
  reads[2].reject(new Error('500'));
  await act(async () => { expect(await latest).toBe('failed'); });

  const old = result.current.token();
  hook.rerender({ scope: { householdId: 'other', code: '' } });
  await act(async () => { expect(await result.current.syncLatest(old)).toBe('closed'); });
  // Switched while the read is out.
  act(() => { latest = result.current.syncLatest(result.current.token()); });
  await flush();
  hook.rerender({ scope: { householdId: 'third', code: '' } });
  reads[4].resolve([]);
  await act(async () => { expect(await latest).toBe('closed'); });
});

test('a reconnect sync reads again after a stale read, and gives up after three', async () => {
  const { reads, result } = setup();
  reads[0].resolve([]);
  await flush();
  let synced!: Promise<boolean>;
  act(() => { synced = result.current.sync(); });
  await flush();
  for (let attempt = 0; attempt < 3; attempt++) {
    await act(async () => { await result.current.apply((rows) => rows, result.current.token()); });
    reads[1 + attempt * 2].resolve([]);
    await flush();
    reads[2 + attempt * 2].resolve([]);
    await flush();
  }
  await act(async () => { expect(await synced).toBe(false); });
});

test('apply shows a change at once, drops an older read and reads again in the background', async () => {
  writeOfflineHint('u', { id: 'home', name: '家' });
  const { reads, result } = setup({ householdId: 'home', code: '' }, { userId: 'u', householdId: 'home' });
  reads[0].resolve([{ id: 'a', v: 1 }]);
  await flush();
  let older!: Promise<string>;
  act(() => { older = result.current.syncLatest(result.current.token()); });
  await flush();
  await act(async () => { expect(await result.current.apply((rows) => [...rows, { id: 'b', v: 1 }], result.current.token())).toBe('applied'); });
  expect(result.current.entries).toEqual([{ id: 'a', v: 1 }, { id: 'b', v: 1 }]);
  expect(readCachedList('u' as never, 'inventory')).toBeNull();
  expect(readCachedList<Row>({ userId: 'u', householdId: 'home' }, 'inventory')!.entries).toHaveLength(2);
  reads[1].resolve([{ id: 'a', v: 1 }]);
  await flush();
  expect(result.current.entries).toHaveLength(2);
  // The background read brings the server's own list.
  reads[2].resolve([{ id: 'a', v: 1 }, { id: 'b', v: 2 }]);
  await flush();
  expect(result.current.entries).toEqual([{ id: 'a', v: 1 }, { id: 'b', v: 2 }]);
  reads[3].resolve([{ id: 'a', v: 1 }, { id: 'b', v: 2 }]);
  await act(async () => { await older; });
});

test('apply waits for a running save and goes on top of its answer; another household gets nothing', async () => {
  const { reads, saves, result, hook } = setup();
  reads[0].resolve([]);
  await flush();
  act(() => { void result.current.update([{ id: 'a', v: 1 }]); });
  let applied!: Promise<unknown>;
  act(() => { applied = result.current.apply((rows) => [...rows, { id: 'b', v: 1 }], result.current.token()); });
  await flush();
  // Saves are not shown before the server answers; the change waits for that answer.
  expect(result.current.entries).toEqual([]);
  saves[0].resolve([{ id: 'a', v: 2 }]);
  await act(async () => { expect(await applied).toBe('applied'); });
  expect(result.current.entries).toEqual([{ id: 'a', v: 2 }, { id: 'b', v: 1 }]);

  // The household changes while the change waits.
  act(() => { void result.current.update([]); });
  act(() => { applied = result.current.apply((rows) => [...rows, { id: 'c', v: 1 }], result.current.token()); });
  const old = result.current.token();
  hook.rerender({ scope: { householdId: 'other', code: '' } });
  saves[1].resolve([]);
  await act(async () => { expect(await applied).toBe(false); });
  await act(async () => { expect(await result.current.apply((rows) => rows, old)).toBe(false); });
});

test('a save stuck past the deadline queues the change; it shows when the save ends, or never in another household', async () => {
  vi.useFakeTimers();
  writeOfflineHint('u', { id: 'home', name: '家' });
  const { reads, saves, result, hook, report } = setup({ householdId: 'home', code: '' }, { userId: 'u', householdId: 'home' });
  reads[0].resolve([]);
  await flush();
  act(() => { void result.current.update([{ id: 'a', v: 1 }]); });
  let applied!: Promise<unknown>;
  act(() => { applied = result.current.apply((rows) => [...rows, { id: 'b', v: 1 }], result.current.token(), Date.now() + 8000); });
  await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
  const queued = await applied as { settled: Promise<unknown> };
  expect(typeof queued).toBe('object');
  // The save fails; its reread answers; the queued change goes on top of that.
  saves[0].reject(new Error('500'));
  await flush();
  reads[1].resolve([{ id: 'z', v: 1 }]);
  await act(async () => { expect(await queued.settled).toBe('applied'); });
  expect(result.current.entries).toEqual([{ id: 'z', v: 1 }, { id: 'b', v: 1 }]);
  expect(readCachedList<Row>({ userId: 'u', householdId: 'home' }, 'inventory')!.entries).toHaveLength(2);
  expect(report).toHaveBeenCalledWith({ message: '500', conflict: false });

  act(() => { void result.current.update([]); });
  act(() => { applied = result.current.apply((rows) => rows, result.current.token(), Date.now() + 10); });
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  const stranded = await applied as { settled: Promise<unknown> };
  hook.rerender({ scope: { householdId: 'other', code: '' } });
  saves[1].reject(new DOMException('aborted', 'AbortError'));
  await act(async () => { expect(await stranded.settled).toBe(false); });
});

test('a queued change shown at the end of a save reads the list again; a household no longer open does not', async () => {
  vi.useFakeTimers();
  const { reads, saves, read, result, hook } = setup();
  reads[0].resolve([]);
  await flush();
  act(() => { void result.current.update([{ id: 'a', v: 1 }]); });
  let applied!: Promise<unknown>;
  act(() => { applied = result.current.apply((rows) => [...rows, { id: 'b', v: 1 }], result.current.token(), Date.now() + 8000); });
  await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
  const queued = await applied as { settled: Promise<unknown> };
  // The save succeeds (no reread of its own); the queued change goes on top, then the list is read again.
  saves[0].resolve([{ id: 'a', v: 2 }]);
  await act(async () => { expect(await queued.settled).toBe('applied'); });
  await flush();
  expect(result.current.entries).toEqual([{ id: 'a', v: 2 }, { id: 'b', v: 1 }]);
  expect(read).toHaveBeenCalledTimes(2);
  reads[1].resolve([{ id: 'a', v: 2 }, { id: 'b', v: 1 }, { id: 'c', v: 1 }]);
  await flush();
  expect(result.current.entries).toEqual([{ id: 'a', v: 2 }, { id: 'b', v: 1 }, { id: 'c', v: 1 }]);

  // Queued in a household that is closed before the save ends: nothing is read for it.
  act(() => { void result.current.update([]); });
  act(() => { applied = result.current.apply((rows) => rows, result.current.token(), Date.now() + 10); });
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  const stranded = await applied as { settled: Promise<unknown> };
  hook.rerender({ scope: { householdId: 'other', code: '' } });
  await flush();
  const calls = read.mock.calls.length;
  saves[1].reject(new DOMException('aborted', 'AbortError'));
  await act(async () => { expect(await stranded.settled).toBe(false); });
  await flush();
  expect(read).toHaveBeenCalledTimes(calls);
});

test('a save whose reread is cut off by another household is skipped; a conflict reread failing says so', async () => {
  const { reads, saves, result, hook, report } = setup();
  reads[0].resolve([]);
  await flush();
  let saved!: Promise<string>;
  act(() => { saved = result.current.update([{ id: 'a', v: 1 }]); });
  saves[0].reject(new ListConflict());
  await flush();
  reads[1].reject(new Error('500'));
  await act(async () => { expect(await saved).toBe('conflict'); });
  expect(report).toHaveBeenCalledWith({ message: '清單已被其他成員更新。暫時無法載入，請稍後再試。', conflict: true });

  act(() => { saved = result.current.update([{ id: 'a', v: 1 }]); });
  saves[1].reject(new Error('500'));
  await flush();
  hook.rerender({ scope: { householdId: 'other', code: '' } });
  reads[2].resolve([]);
  await act(async () => { expect(await saved).toBe('skipped'); });
});

test('a change applied before the list was ever shown is neither shown nor cached; the next read brings it', async () => {
  writeOfflineHint('u', { id: 'home', name: '家' });
  const { reads, read, result } = setup({ householdId: 'home', code: '' }, { userId: 'u', householdId: 'home' });
  await act(async () => { expect(await result.current.apply((rows) => [...rows, { id: 'b', v: 1 }], result.current.token())).toBe('applied'); });
  expect(result.current.entries).toEqual([]);
  expect(readCachedList<Row>({ userId: 'u', householdId: 'home' }, 'inventory')).toBeNull();
  // The first read was sent before the change: it is dropped and the list is read again.
  reads[0].resolve([]);
  await flush();
  expect(result.current.entries).toEqual([]);
  expect(read).toHaveBeenCalledTimes(2);
  reads[1].resolve([{ id: 'b', v: 1 }]);
  await flush();
  expect(result.current.entries).toEqual([{ id: 'b', v: 1 }]);
});

type Owner = { userId: string; householdId: string };
function switching() {
  const reads: ReturnType<typeof deferred<Row[]>>[] = [];
  const read = vi.fn(() => { const next = deferred<Row[]>(); reads.push(next); return next.promise; });
  const hook = renderHook(({ scope, owner }: { scope: ListScope; owner: Owner }) =>
    useListSync<Row>(scope, read, vi.fn(), 'saved', vi.fn(), { list: 'inventory', owner }),
  { initialProps: { scope: { householdId: 'home', code: '' }, owner: { userId: 'u', householdId: 'home' } } });
  const open = (householdId: string) => hook.rerender({ scope: { householdId, code: '' }, owner: { userId: 'u', householdId } });
  return { reads, hook, open, result: hook.result };
}

test('another household keeps nothing of the previous list, and a change cannot merge into or cache it (§3.3)', async () => {
  writeOfflineHint('u', { id: 'home', name: '家' });
  writeOfflineHint('u', { id: 'other', name: '別家' });
  const { reads, open, result } = switching();
  reads[0].resolve([{ id: 'mine', v: 1 }]);
  await flush();
  expect(result.current.entries).toEqual([{ id: 'mine', v: 1 }]);

  open('other');
  expect(result.current.entries).toEqual([]);
  expect(result.current.current()).toEqual([]);
  // The new household cannot be reached and has no cached copy.
  reads[1].reject(new TypeError('Failed to fetch'));
  await flush();
  expect(result.current.unreachable).toBe(true);
  await act(async () => { expect(await result.current.apply((rows) => [...rows, { id: 'moved', v: 1 }], result.current.token())).toBe('applied'); });
  expect(result.current.entries).toEqual([]);
  expect(readCachedList<Row>({ userId: 'u', householdId: 'other' }, 'inventory')).toBeNull();
  // The read after the change brings the household's own list.
  reads[2].resolve([{ id: 'moved', v: 1 }]);
  await flush();
  expect(result.current.entries).toEqual([{ id: 'moved', v: 1 }]);
});

test('a change merges into a list shown from its own cache and keeps the cached time', async () => {
  writeOfflineHint('u', { id: 'home', name: '家' });
  const { reads, open, result } = switching();
  reads[0].resolve([{ id: 'mine', v: 1 }]);
  await flush();
  open('other');
  reads[1].resolve([{ id: 'theirs', v: 1 }]);
  await flush();
  open('home');
  // Back home offline: the list comes from home's own cache.
  reads[2].reject(new TypeError('Failed to fetch'));
  await flush();
  expect(result.current.entries).toEqual([{ id: 'mine', v: 1 }]);
  const cachedAt = readCachedList<Row>({ userId: 'u', householdId: 'home' }, 'inventory')!.fetchedAt;
  await act(async () => { expect(await result.current.apply((rows) => [...rows, { id: 'moved', v: 1 }], result.current.token())).toBe('applied'); });
  expect(result.current.entries).toEqual([{ id: 'mine', v: 1 }, { id: 'moved', v: 1 }]);
  expect(readCachedList<Row>({ userId: 'u', householdId: 'home' }, 'inventory')).toEqual({ entries: [{ id: 'mine', v: 1 }, { id: 'moved', v: 1 }], fetchedAt: cachedAt });
  expect(readCachedList<Row>({ userId: 'u', householdId: 'other' }, 'inventory')).toBeNull();
  reads[3].resolve([{ id: 'mine', v: 1 }, { id: 'moved', v: 1 }]);
  await flush();
});

test.each([401, 403])('an older read answering after a newer one was denied with %i cannot undo the denial', async (status) => {
  const { reads, result } = setup();
  reads[0].resolve([{ id: 'a', v: 1 }]);
  await flush();
  let older!: Promise<string>, newer!: Promise<string>, oldest!: Promise<string>;
  act(() => { oldest = result.current.syncLatest(result.current.token()); });
  await flush();
  act(() => { older = result.current.syncLatest(result.current.token()); });
  await flush();
  act(() => { newer = result.current.syncLatest(result.current.token()); });
  await flush();
  reads[3].reject(new ListRequestError(status, 'denied'));
  await act(async () => { expect(await newer).toBe('failed'); });
  expect(result.current.ready).toBe(false);
  expect(result.current.loadError).toBe('denied');
  // An older success, and an older failure, both arrive after the denial.
  reads[2].resolve([{ id: 'a', v: 2 }]);
  await act(async () => { expect(await older).toBe('failed'); });
  reads[1].reject(new Error('500'));
  await act(async () => { expect(await oldest).toBe('failed'); });
  expect(result.current.ready).toBe(false);
  expect(result.current.loadError).toBe('denied');
  expect(result.current.entries).toEqual([{ id: 'a', v: 1 }]);
});
