// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import { appFetch, NETWORK_ERROR_EVENT, UNAUTHORIZED_EVENT } from './network';
import {
  clearCachedRecipes, clearListCaches, clearOfflineData, readCachedList, readCachedRecipes, readOfflineHint, writeCachedList,
  writeCachedRecipes, writeOfflineHint,
} from './offlineData';

const alice = { userId: 'alice', householdId: 'home' };

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('the offline hint keeps only who was signed in and which household was open', () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_766_212_320_000);
  writeOfflineHint('alice', { id: 'home', name: '溫暖的家' });
  expect(JSON.parse(localStorage.getItem('fresh-days-offline-hint')!)).toEqual({
    v: 1, userId: 'alice', householdId: 'home', householdName: '溫暖的家', savedAt: 1_766_212_320_000,
  });
  expect(readOfflineHint()).toEqual({ v: 1, userId: 'alice', householdId: 'home', householdName: '溫暖的家', savedAt: 1_766_212_320_000 });
});

test.each([
  ['not JSON', '{'],
  ['another version', JSON.stringify({ v: 2, userId: 'alice', householdId: 'home', householdName: '家', savedAt: 1 })],
  ['no account', JSON.stringify({ v: 1, userId: '', householdId: 'home', householdName: '家', savedAt: 1 })],
  ['no household', JSON.stringify({ v: 1, userId: 'alice', householdName: '家', savedAt: 1 })],
  ['no household name', JSON.stringify({ v: 1, userId: 'alice', householdId: 'home', savedAt: 1 })],
  ['no time', JSON.stringify({ v: 1, userId: 'alice', householdId: 'home', householdName: '家' })],
  ['null', 'null'],
])('an offline hint that is %s counts as none and is removed', (_case, raw) => {
  localStorage.setItem('fresh-days-offline-hint', raw);
  expect(readOfflineHint()).toBeNull();
  expect(localStorage.getItem('fresh-days-offline-hint')).toBeNull();
});

test('no offline hint reads as none', () => {
  expect(readOfflineHint()).toBeNull();
});

test('lists are cached per account and household with their read time, and each list keeps the other', () => {
  writeOfflineHint('alice', { id: 'home', name: '家' });
  writeCachedList(alice, 'inventory', [{ id: 'milk' }], 100);
  writeCachedList(alice, 'shopping', [{ id: 'salt' }], 200);
  expect(JSON.parse(localStorage.getItem('fresh-days-list-cache:alice:home')!)).toEqual({
    v: 1, inventory: [{ id: 'milk' }], inventoryFetchedAt: 100, shopping: [{ id: 'salt' }], shoppingFetchedAt: 200,
  });
  expect(readCachedList(alice, 'inventory')).toEqual({ entries: [{ id: 'milk' }], fetchedAt: 100 });
  expect(readCachedList(alice, 'shopping')).toEqual({ entries: [{ id: 'salt' }], fetchedAt: 200 });
  expect(readCachedList({ userId: 'bob', householdId: 'home' }, 'inventory')).toBeNull();
  expect(readCachedList({ userId: 'alice', householdId: 'cottage' }, 'inventory')).toBeNull();
});

test('lists are only cached for the account and household in the hint', () => {
  writeCachedList(alice, 'inventory', [], 1);
  writeOfflineHint('bob', { id: 'home', name: '家' });
  writeCachedList(alice, 'inventory', [], 1);
  writeOfflineHint('alice', { id: 'cottage', name: '家' });
  writeCachedList(alice, 'inventory', [], 1);
  expect(Object.keys(localStorage)).toEqual(['fresh-days-offline-hint']);
});

test.each([
  ['not JSON', '{'],
  ['another version', JSON.stringify({ v: 2, inventory: [], inventoryFetchedAt: 1 })],
  ['without a time', JSON.stringify({ v: 1, inventory: [] })],
  ['not a list', JSON.stringify({ v: 1, inventory: {}, inventoryFetchedAt: 1 })],
])('a cached list that is %s is not used', (_case, raw) => {
  localStorage.setItem('fresh-days-list-cache:alice:home', raw);
  expect(readCachedList(alice, 'inventory')).toBeNull();
});

test('switching households clears every cached list but keeps the hint; signing out clears both', () => {
  writeOfflineHint('alice', { id: 'home', name: '家' });
  writeCachedList(alice, 'inventory', [], 1);
  localStorage.setItem('fresh-days-list-cache:alice:cottage', '{}');
  localStorage.setItem('unrelated', 'kept');
  clearListCaches();
  expect(Object.keys(localStorage).sort()).toEqual(['fresh-days-offline-hint', 'unrelated']);
  writeCachedList(alice, 'shopping', [], 1);
  clearOfflineData();
  expect(Object.keys(localStorage)).toEqual(['unrelated']);
});

test('full or blocked storage leaves the app working without an offline copy', () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
  expect(() => writeCachedList(alice, 'inventory', [], 1)).not.toThrow();
  expect(() => writeOfflineHint('alice', { id: 'home', name: '家' })).not.toThrow();
  expect(readOfflineHint()).toBeNull();
});

test('storage that throws on reading, removing or listing still reads as no offline copy, and clearing does not throw', () => {
  localStorage.setItem('fresh-days-offline-hint', 'broken');
  localStorage.setItem('fresh-days-list-cache:alice:home', JSON.stringify({ v: 1, inventory: [], inventoryFetchedAt: 1 }));
  const blocked = () => { throw new DOMException('blocked', 'SecurityError'); };
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked);
  expect(readOfflineHint()).toBeNull();
  expect(readCachedList(alice, 'inventory')).toBeNull();
  vi.mocked(Storage.prototype.getItem).mockRestore();
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(blocked);
  vi.spyOn(Storage.prototype, 'key').mockImplementation(blocked);
  expect(readOfflineHint()).toBeNull();
  expect(() => clearListCaches()).not.toThrow();
  expect(() => clearOfflineData()).not.toThrow();
});

test('storage that cannot even be reached leaves the app working without an offline copy', () => {
  const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage')!;
  Object.defineProperty(window, 'localStorage', { configurable: true, get: () => { throw new DOMException('blocked', 'SecurityError'); } });
  try {
    expect(readOfflineHint()).toBeNull();
    expect(readCachedList(alice, 'shopping')).toBeNull();
    expect(() => writeOfflineHint('alice', { id: 'home', name: '家' })).not.toThrow();
    expect(() => writeCachedList(alice, 'shopping', [], 1)).not.toThrow();
    expect(() => clearOfflineData()).not.toThrow();
  } finally {
    Object.defineProperty(window, 'localStorage', descriptor);
  }
});

test('app requests report a missing network and an ended session, and pass everything else through', async () => {
  const offline = vi.fn();
  const expired = vi.fn();
  window.addEventListener(NETWORK_ERROR_EVENT, offline);
  window.addEventListener(UNAUTHORIZED_EVENT, expired);
  try {
    const ok = new Response('[]');
    const fetcher = vi.fn().mockResolvedValueOnce(ok).mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(new DOMException('aborted', 'AbortError'));
    vi.stubGlobal('fetch', fetcher);
    expect(await appFetch('/api/a', { method: 'POST' })).toBe(ok);
    expect(fetcher).toHaveBeenLastCalledWith('/api/a', { method: 'POST' });
    expect((await appFetch('/api/b')).status).toBe(401);
    expect(fetcher.mock.calls[1]).toEqual(['/api/b']);
    expect(expired).toHaveBeenCalledTimes(1);
    await expect(appFetch('/api/c')).rejects.toBeInstanceOf(TypeError);
    expect(offline).toHaveBeenCalledTimes(1);
    await expect(appFetch('/api/d')).rejects.toBeInstanceOf(DOMException);
    expect(offline).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener(NETWORK_ERROR_EVENT, offline);
    window.removeEventListener(UNAUTHORIZED_EVENT, expired);
  }
});

test('recommendations are cached in the same record as the lists, for the hinted account and household only', () => {
  const bob = { userId: 'bob', householdId: 'home' };
  const cottage = { userId: 'alice', householdId: 'cottage' };
  writeOfflineHint('alice', { id: 'home', name: '家' });
  expect(readCachedRecipes(alice)).toBeNull();
  writeCachedList(alice, 'inventory', [{ id: 'milk' }], 1);
  expect(readCachedRecipes(alice)).toBeNull();
  writeCachedRecipes(alice, { mode: 'none' }, 2);
  writeCachedRecipes(bob, { mode: 'pantry' }, 3);
  writeCachedRecipes(cottage, { mode: 'pantry' }, 3);
  expect(readCachedRecipes(alice)).toEqual({ data: { mode: 'none' }, fetchedAt: 2 });
  expect(readCachedRecipes(bob)).toBeNull();
  expect(readCachedRecipes(cottage)).toBeNull();
  expect(Object.keys(localStorage).filter((key) => key !== 'fresh-days-offline-hint')).toEqual(['fresh-days-list-cache:alice:home']);
  // Writing a list keeps the recommendations, and the other way round.
  writeCachedList(alice, 'shopping', [], 4);
  expect(readCachedRecipes(alice)).toEqual({ data: { mode: 'none' }, fetchedAt: 2 });
  expect(readCachedList(alice, 'inventory')).toEqual({ entries: [{ id: 'milk' }], fetchedAt: 1 });
});

test('a refusal clears only the recommendations; switching households, signing out and 401 clear them with the lists', () => {
  writeOfflineHint('alice', { id: 'home', name: '家' });
  clearCachedRecipes(alice);
  expect(localStorage.getItem('fresh-days-list-cache:alice:home')).toBeNull();
  writeCachedList(alice, 'inventory', [], 1);
  writeCachedRecipes(alice, { mode: 'none' }, 2);
  clearCachedRecipes(alice);
  expect(readCachedRecipes(alice)).toBeNull();
  expect(JSON.parse(localStorage.getItem('fresh-days-list-cache:alice:home')!)).toEqual({ v: 1, inventory: [], inventoryFetchedAt: 1 });

  writeCachedRecipes(alice, { mode: 'none' }, 2);
  clearListCaches();
  expect(readCachedRecipes(alice)).toBeNull();
  writeCachedRecipes(alice, { mode: 'none' }, 2);
  clearOfflineData();
  expect(readCachedRecipes(alice)).toBeNull();
});

test('cached recommendations without their time read as none', () => {
  localStorage.setItem('fresh-days-list-cache:alice:home', JSON.stringify({ v: 1, recipes: { mode: 'none' } }));
  expect(readCachedRecipes(alice)).toBeNull();
});
