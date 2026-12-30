/**
 * What the app keeps on the device for opening without a network (§3.3):
 * - the offline hint: who was signed in and which household was open (no token, email, members, invitations or codes);
 * - the last lists read from the server for that account and household.
 * Both are only ever written in phase two; clearing the hint always clears every list cache with it.
 */
const HINT_KEY = 'fresh-days-offline-hint';
const CACHE_PREFIX = 'fresh-days-list-cache:';

export type OfflineHint = { v: 1; userId: string; householdId: string; householdName: string; savedAt: number };
/** Lists are cached per account and household, so another account or household never sees them. */
export type CacheOwner = { userId: string; householdId: string };
export type ListName = 'inventory' | 'shopping';
export type CachedList<T> = { entries: T[]; fetchedAt: number };
type CacheRecord = {
  v: 1; inventory?: unknown[]; shopping?: unknown[]; inventoryFetchedAt?: number; shoppingFetchedAt?: number;
  /** #78: the last recipe recommendations read, checked again by whoever reads them. */
  recipes?: unknown; recipesFetchedAt?: number;
};
export type CachedRecipes = { data: unknown; fetchedAt: number };

const nonEmpty = (value: unknown) => typeof value === 'string' && value !== '';

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Storage can be full or switched off (private browsing, blocked site data): even reaching `localStorage` may throw.
 * Every access goes through here, so the app then simply works without an offline copy.
 */
function attempt<T>(use: (storage: Storage) => T, fallback: T): T {
  try {
    return use(localStorage);
  } catch {
    return fallback;
  }
}

const load = (key: string) => attempt((storage) => storage.getItem(key), null);
const remove = (key: string) => attempt((storage) => storage.removeItem(key), undefined);
// Nothing is cached when writing fails; the next successful read tries again.
const store = (key: string, value: unknown) => attempt((storage) => storage.setItem(key, JSON.stringify(value)), undefined);

export function readOfflineHint(): OfflineHint | null {
  const raw = load(HINT_KEY);
  if (raw === null) return null;
  const hint = parse(raw) as Partial<OfflineHint> | null;
  if (hint?.v === 1 && nonEmpty(hint.userId) && nonEmpty(hint.householdId) && typeof hint.householdName === 'string'
    && typeof hint.savedAt === 'number') return hint as OfflineHint;
  remove(HINT_KEY);
  return null;
}

export function writeOfflineHint(userId: string, household: { id: string; name: string }) {
  store(HINT_KEY, { v: 1, userId, householdId: household.id, householdName: household.name, savedAt: Date.now() } satisfies OfflineHint);
}

/** Removes every cached list (switching households keeps no other household's lists). */
export function clearListCaches() {
  const keys = attempt((storage) => Array.from({ length: storage.length }, (_, index) => storage.key(index)!), []);
  for (const key of keys) if (key.startsWith(CACHE_PREFIX)) remove(key);
}

/** Signing out, a 401, deleting the account or another account signing in: nothing of the old account stays. */
export function clearOfflineData() {
  remove(HINT_KEY);
  clearListCaches();
}

export function clearOtherAccountData(userId: string) {
  if (readOfflineHint()?.userId !== userId) clearOfflineData();
}

const cacheKey = ({ userId, householdId }: CacheOwner) => `${CACHE_PREFIX}${userId}:${householdId}`;

function readRecord(owner: CacheOwner): CacheRecord | null {
  const raw = load(cacheKey(owner));
  const record = raw === null ? null : parse(raw) as CacheRecord | null;
  return record?.v === 1 ? record : null;
}

export function readCachedList<T>(owner: CacheOwner, list: ListName): CachedList<T> | null {
  const record = readRecord(owner);
  const entries = record?.[list];
  const fetchedAt = record?.[`${list}FetchedAt`];
  return Array.isArray(entries) && typeof fetchedAt === 'number' ? { entries: entries as T[], fetchedAt } : null;
}

/**
 * Only lists exactly as the server returned them are cached (§2.4: never hidden or pending deletions), and only for
 * the account and household in the hint: a read finishing after signing out or switching households writes nothing.
 */
export function writeCachedList(owner: CacheOwner, list: ListName, entries: unknown[], fetchedAt: number) {
  if (!hinted(owner)) return;
  store(cacheKey(owner), { ...readRecord(owner), v: 1, [list]: entries, [`${list}FetchedAt`]: fetchedAt });
}

function hinted(owner: CacheOwner) {
  const hint = readOfflineHint();
  return hint?.userId === owner.userId && hint.householdId === owner.householdId;
}

/** #78: the recommendations kept in the same record as the lists, so they go with them (another household, signing out, a 401). */
export function readCachedRecipes(owner: CacheOwner): CachedRecipes | null {
  const record = readRecord(owner);
  return record?.recipes !== undefined && typeof record.recipesFetchedAt === 'number' ? { data: record.recipes, fetchedAt: record.recipesFetchedAt } : null;
}

/** Like the lists, only written for the account and household in the hint. */
export function writeCachedRecipes(owner: CacheOwner, data: unknown, fetchedAt: number) {
  if (!hinted(owner)) return;
  store(cacheKey(owner), { ...readRecord(owner), v: 1, recipes: data, recipesFetchedAt: fetchedAt });
}

/** Access to the recommendations was refused (403): only they go, the cached lists stay. */
export function clearCachedRecipes(owner: CacheOwner) {
  const record = readRecord(owner);
  if (!record) return;
  const { recipes: _recipes, recipesFetchedAt: _fetchedAt, ...lists } = record;
  store(cacheKey(owner), lists);
}
