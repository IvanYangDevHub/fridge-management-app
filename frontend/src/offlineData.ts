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
type CacheRecord = { v: 1; inventory?: unknown[]; shopping?: unknown[]; inventoryFetchedAt?: number; shoppingFetchedAt?: number };

const nonEmpty = (value: unknown) => typeof value === 'string' && value !== '';

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Storage can be full or switched off (private browsing); the app then simply works without an offline copy. */
function store(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Nothing is cached; the next successful read tries again.
  }
}

export function readOfflineHint(): OfflineHint | null {
  const raw = localStorage.getItem(HINT_KEY);
  if (raw === null) return null;
  const hint = parse(raw) as Partial<OfflineHint> | null;
  if (hint?.v === 1 && nonEmpty(hint.userId) && nonEmpty(hint.householdId) && typeof hint.householdName === 'string'
    && typeof hint.savedAt === 'number') return hint as OfflineHint;
  localStorage.removeItem(HINT_KEY);
  return null;
}

export function writeOfflineHint(userId: string, household: { id: string; name: string }) {
  store(HINT_KEY, { v: 1, userId, householdId: household.id, householdName: household.name, savedAt: Date.now() } satisfies OfflineHint);
}

/** Removes every cached list (switching households keeps no other household's lists). */
export function clearListCaches() {
  const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)!);
  for (const key of keys) if (key.startsWith(CACHE_PREFIX)) localStorage.removeItem(key);
}

/** Signing out, a 401, deleting the account or another account signing in: nothing of the old account stays. */
export function clearOfflineData() {
  localStorage.removeItem(HINT_KEY);
  clearListCaches();
}

const cacheKey = ({ userId, householdId }: CacheOwner) => `${CACHE_PREFIX}${userId}:${householdId}`;

function readRecord(owner: CacheOwner): CacheRecord | null {
  const raw = localStorage.getItem(cacheKey(owner));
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
  const hint = readOfflineHint();
  if (hint?.userId !== owner.userId || hint.householdId !== owner.householdId) return;
  store(cacheKey(owner), { ...readRecord(owner), v: 1, [list]: entries, [`${list}FetchedAt`]: fetchedAt });
}
