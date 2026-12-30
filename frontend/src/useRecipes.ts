import { useEffect, useRef, useState } from 'react';
import { addDays } from './expiryDates';
import { localDate } from './food';
import type { FoodItem } from './inventoryApi';
import { ListRequestError } from './listRequest';
import { clearCachedRecipes, readCachedRecipes, writeCachedRecipes, type CacheOwner } from './offlineData';
import { parseRecommendations, readBasis, readRecommendations, type Recipe, type RecipeMode, type ShoppingBasis } from './recipeApi';
import type { ShellApp } from './Shell';

/** `basis`: the shopping list the answer was worked out with, which its matched shopping IDs hold only while unrenamed. */
type Shown = { data: { mode: RecipeMode; date: string; recipes: Recipe[] }; fetchedAt: number; basis: ShoppingBasis };
type Reads = { result: Shown | null; loading: boolean; failed: boolean; denied: boolean };
/** What the last request was sent with: anything different since is a reason to read again (§3.1). */
type Sent = { inventory: string; basis: Map<string, string>; today: string; done: number; retry: number };

/**
 * `shown`: recommendations to show; `old` when they were worked out for an earlier day, with the `removed` recipes that
 * use food expired since left out (§3.2); `stale` when reading them again failed. The others have nothing to show.
 */
export type RecipeView = { kind: 'loading' | 'error' | 'denied' | 'offline-nocache' | 'old-empty' } | {
  kind: 'shown'; mode: RecipeMode; date: string; fetchedAt: number; recipes: Recipe[]; old: boolean; removed: number; stale: boolean;
  basis: ShoppingBasis;
};

/** Unused food as the server would see it: any change in it changes what can be cooked. */
const signatureOf = (items: FoodItem[]) => items.filter((item) => item.status !== 'consumed')
  .map((item) => `${item.id}:${item.name}:${item.expiresAt}:${item.status}:${item.version}`).sort().join('\n');

function cachedResult(owner?: CacheOwner): Shown | null {
  const cached = owner && readCachedRecipes(owner);
  const data = cached && parseRecommendations(cached.data);
  return data ? { data, fetchedAt: cached.fetchedAt, basis: readBasis(cached.data) } : null;
}

/**
 * §3: the household's recommendations for the today page. One instance belongs to one account and household (the page
 * keys it so), so another one starts over and nothing of this one's answers can reach it.
 */
export function useRecipes({ lists, addGuard }: ShellApp) {
  const { connection, shopping, owner } = lists;
  const householdId = lists.scope.householdId!;
  const [today, setToday] = useState(localDate);
  const [reads, setReads] = useState<Reads>({ result: null, loading: false, failed: false, denied: false });
  const [retries, setRetries] = useState(0);
  const sent = useRef<Sent | null>(null);
  const controller = useRef(new AbortController());
  const done = useRef(0);
  const inventory = signatureOf(lists.inventory.entries);

  // The page may stay open past midnight in Taipei: the day then changes by itself (§3.2).
  useEffect(() => {
    const timer = setTimeout(() => setToday(localDate()), Date.parse(`${addDays(today, 1)}T00:00:00+08:00`) - Date.now());
    return () => clearTimeout(timer);
  }, [today]);
  // Each reconnect that brought the lists up to date reads the recommendations once more.
  useEffect(() => {
    if (connection.status === 'done') done.current++;
  }, [connection.status]);
  // A list refused since (a write, say, just before the network dropped) refuses its recommendations too: what was shown
  // goes and the request in flight is dropped, even offline, until one is allowed again (§3.2).
  const seenRefusals = useRef(lists.refused);
  useEffect(() => {
    if (lists.refused === seenRefusals.current) return;
    seenRefusals.current = lists.refused;
    controller.current.abort();
    setReads({ result: null, loading: false, failed: false, denied: true });
  }, [lists.refused]);
  useEffect(() => () => {
    controller.current.abort();
    // Mounted again (StrictMode), it reads afresh.
    sent.current = null;
  }, []);

  useEffect(() => {
    // Nothing is sent offline, while the shopping list is being written, or while an addition is being settled; once
    // that is over, the changes made meanwhile are compared with the last request, so they cost one request at most.
    if (connection.readOnly || shopping.pending || addGuard.busy) return;
    const last = sent.current;
    if (last && last.inventory === inventory && last.today === today && last.done === done.current && last.retry === retries
      && !shopping.entries.some((entry) => last.basis.get(entry.id) !== entry.name.trim())) return;
    // One request at a time: a newer one replaces the one in flight.
    controller.current.abort();
    const request = new AbortController();
    controller.current = request;
    const basis = new Map(shopping.entries.map((entry) => [entry.id, entry.name.trim()]));
    sent.current = { inventory, today, done: done.current, retry: retries, basis };
    setReads((current) => ({ ...current, loading: true }));
    const refusals = lists.refusals();
    // Refused after it was sent, its answer belongs to no one: the refusal above has not been rendered yet.
    const dropped = () => request.signal.aborted || lists.refusals() !== refusals;
    readRecommendations(householdId, request.signal).then((data) => {
      if (dropped()) return;
      const fetchedAt = Date.now();
      // A failed read later keeps this answer's basis: an entry renamed since never counts as matched (§4.3).
      setReads({ result: { data, fetchedAt, basis }, loading: false, failed: false, denied: false });
      if (owner) writeCachedRecipes(owner, { ...data, basis: Object.fromEntries(basis) }, fetchedAt);
    }, (error: unknown) => {
      if (dropped()) return;
      if (error instanceof ListRequestError && error.status === 403) {
        // Nothing of this household's recommendations stays, in memory or cached, until one is allowed again.
        setReads({ result: null, loading: false, failed: false, denied: true });
        if (owner) clearCachedRecipes(owner);
        lists.reload();
        return;
      }
      setReads((current) => ({ ...current, loading: false, failed: true }));
    });
  });

  const offline = connection.readOnly;
  // Offline, the recommendations shown last stay; without them, the cached copy. A refused household shows neither.
  const shown = reads.denied ? null : reads.result ?? (offline ? cachedResult(owner) : null);
  const nothing = (): RecipeView => ({ kind: reads.denied && !offline ? 'denied' : offline ? 'offline-nocache'
    : reads.failed && !reads.loading ? 'error' : 'loading' });
  let view = nothing();
  if (shown) {
    // Worked out for an earlier day: recipes using food that has expired since are left out (§3.2).
    const old = shown.data.mode !== 'none' && shown.data.date < today;
    const recipes = old ? shown.data.recipes.filter((recipe) => !recipe.uses.some((use) => (use.expiresAt ?? today) < today))
      : shown.data.recipes;
    // Online, today's recommendations are usually on their way by then; but an answer that came back already out of date
    // (the device's clock a little ahead of the server's around midnight) leaves nothing coming: it can be tried again.
    const coming = reads.loading || sent.current?.today !== today;
    if (old && !recipes.length) view = offline ? { kind: 'old-empty' } : coming ? view : { kind: 'error' };
    else view = { kind: 'shown', mode: shown.data.mode, date: shown.data.date, fetchedAt: shown.fetchedAt, recipes, old,
      removed: shown.data.recipes.length - recipes.length, stale: !offline && reads.failed, basis: shown.basis };
  }

  const retry = () => setRetries((count) => count + 1);
  return {
    view, today, offline, retry,
    /** After a refusal the household itself may be gone: both lists are read again too. */
    reload() {
      lists.reload();
      retry();
    },
  };
}
