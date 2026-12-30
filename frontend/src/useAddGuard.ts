import { createElement, useEffect, useRef, useState, type RefObject } from 'react';
import { Link } from 'react-router';
import { listedAs, type Recipe, type RecipeMissing, type ShoppingBasis } from './recipeApi';
import type { Lists } from './Shell';
import { NETWORK_ERROR_EVENT } from './network';
import type { ListToken } from './useListSync';

/**
 * How adding a recipe's missing ingredients ended (§5.4). `saved`: every wanted ingredient is on the list now;
 * `failed`: none is (`message` says why, or null when a refresh found that out); `partial`: only `names` are;
 * `unreachable`: the network went while writing, so some may be; `unknown`: the list could not be read to tell (§5.5).
 */
export type AddResult = { kind: 'saved'; count: number } | { kind: 'failed'; message: string | null }
  | { kind: 'partial'; names: string[] } | { kind: 'unreachable' } | { kind: 'unknown' };
export type AddBusy = { recipeId: string; phase: 'adding' | 'confirming' };
/** A batch whose result is not known yet: its names may already be on the list, so none of them is sent again. */
export type UnconfirmedBatch = { recipeId: string; title: string; wanted: RecipeMissing[]; basis: ShoppingBasis; names: string[]; retried: boolean };
export type AddGuard = {
  busy: AddBusy | null;
  unconfirmed: UnconfirmedBatch[];
  /** Missing ingredient not on the list whose name an unconfirmed batch holds: it waits for a refresh. */
  waiting: (missing: RecipeMissing, basis: ShoppingBasis) => boolean;
  /** `basis`: the shopping list the recipe was recommended with, which its matched shopping IDs hold for (§4.3). */
  add: (recipe: Recipe, wanted: RecipeMissing[], basis: ShoppingBasis) => Promise<void>;
  /** Reads the shopping list again and settles every unconfirmed batch with what it holds. */
  resync: (recipeId: string) => Promise<void>;
  /**
   * Set by the today page while it is shown: results go there, otherwise into a toast (§5.5). It answers whether the
   * recipe's details are still shown; closed or gone from the recommendations meanwhile, the result goes into a toast too.
   */
  onResult: RefObject<((recipeId: string, result: AddResult) => boolean) | null>;
};

const CONFLICT_MESSAGE = '清單已被其他成員更新';

/**
 * §5: adds recipe ingredients to the shopping list and guards against sending again what may already be there. It
 * lives with the shell, so leaving the today page neither stops a write nor forgets an unconfirmed one; another
 * household starts over (`epoch`), and late answers for the one before are dropped.
 */
export function useAddGuard(lists: Lists): AddGuard {
  const [busy, setBusy] = useState<AddBusy | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<UnconfirmedBatch[]>([]);
  // Refs as well, so two presses in the same render cannot both start and a settling write sees the newest batches.
  const busyNow = useRef<AddBusy | null>(null);
  const unconfirmedNow = useRef(unconfirmed);
  const token = useRef<ListToken | null>(null);
  const epoch = useRef(0);
  const listsNow = useRef(lists);
  listsNow.current = lists;
  const onResult = useRef<((recipeId: string, result: AddResult) => boolean) | null>(null);
  const household = useRef(lists.scope.householdId);

  function begin(recipeId: string, phase: AddBusy['phase']) {
    busyNow.current = { recipeId, phase };
    setBusy(busyNow.current);
  }
  function end() {
    busyNow.current = null;
    setBusy(null);
  }
  function keep(batches: UnconfirmedBatch[]) {
    unconfirmedNow.current = batches;
    setUnconfirmed(batches);
  }

  useEffect(() => {
    if (household.current === lists.scope.householdId) return;
    household.current = lists.scope.householdId;
    epoch.current++;
    end();
    keep([]);
    token.current = null;
  }, [lists.scope.householdId]);

  const waiting = (missing: RecipeMissing, basis: ShoppingBasis) => !listedAs(missing, listsNow.current.shopping.entries, basis)
    && unconfirmedNow.current.some((batch) => batch.names.includes(missing.name.trim()));

  function toastSaved(count: number) {
    listsNow.current.setToast({ message: `已把 ${count} 項加入採買清單`, link: createElement(Link, { to: '/shopping' }, '查看') });
  }

  /** Successes are told in a toast; anything else goes to the recipe's details, or into a toast while they are not shown. */
  function report(recipeId: string, title: string, result: AddResult) {
    const { setToast } = listsNow.current;
    if (result.kind === 'saved') toastSaved(result.count);
    if (onResult.current?.(recipeId, result)) return;
    if (result.kind === 'partial') setToast({ message: `「${title}」只加入了 ${result.names.length} 項，回到「今天」可以加入其餘的` });
    else if (result.kind === 'failed') setToast({ message: `「${title}」的缺料沒有加入，回到「今天」可以再試一次` });
    else if (result.kind === 'unknown') setToast({ message: `無法確認「${title}」的缺料是否已加入，請回到「今天」重新整理採買清單` });
  }

  /** What the list read last says about `wanted`. */
  function resultOf(wanted: RecipeMissing[], basis: ShoppingBasis, message: string | null): AddResult {
    const current = listsNow.current.shopping.current();
    const added = wanted.filter((missing) => listedAs(missing, current, basis));
    if (added.length === wanted.length) return { kind: 'saved', count: added.length };
    return added.length ? { kind: 'partial', names: added.map((missing) => missing.name) } : { kind: 'failed', message };
  }

  async function add(recipe: Recipe, wanted: RecipeMissing[], basis: ShoppingBasis) {
    const { connection, shopping } = listsNow.current;
    if (connection.readOnly || busyNow.current || !wanted.length || recipe.missing.some((missing) => waiting(missing, basis))) return;
    const started = epoch.current;
    const batchToken = shopping.token();
    let message = '';
    // A request that never reached the server (or the browser going offline) locks the app; one whose answer was cut
    // off while being read does not, so the app stays writable and the batch must be confirmed like any other failure.
    let wentOffline = false;
    const lost = () => { wentOffline = true; };
    window.addEventListener(NETWORK_ERROR_EVENT, lost);
    window.addEventListener('offline', lost);
    begin(recipe.id, 'adding');
    try {
      const outcome = await shopping.update((current) => [...current, ...wanted.filter((missing) => !listedAs(missing, current, basis))
        .map((missing) => ({ id: crypto.randomUUID(), name: missing.name, completed: false }))],
      { silent: true, onError: (reason) => { message = reason; } }).finally(() => {
        window.removeEventListener(NETWORK_ERROR_EVENT, lost);
        window.removeEventListener('offline', lost);
      });
      if (started !== epoch.current || outcome === 'skipped') return;
      if (outcome === 'saved') return report(recipe.id, recipe.title, { kind: 'saved', count: wanted.length });
      // Offline, the reconnect reads the list again (§5.5); still writable, the batch is confirmed below.
      if (outcome === 'unreachable' && wentOffline) return report(recipe.id, recipe.title, { kind: 'unreachable' });
      // The answer is in (or lost on the way), but whether the list holds the batch is not: nothing may be sent until it is read.
      begin(recipe.id, 'confirming');
      const read = await listsNow.current.shopping.syncLatest(batchToken);
      if (read === 'closed' || started !== epoch.current) return;
      if (read !== 'applied') {
        token.current = batchToken;
        keep([...unconfirmedNow.current, { recipeId: recipe.id, title: recipe.title, wanted, basis,
          names: wanted.map((missing) => missing.name.trim()), retried: false }]);
        return report(recipe.id, recipe.title, { kind: 'unknown' });
      }
      report(recipe.id, recipe.title, resultOf(wanted, basis,
        outcome === 'conflict' ? CONFLICT_MESSAGE : outcome === 'unreachable' ? null : message));
    } finally {
      if (started === epoch.current) end();
    }
  }

  async function resync(recipeId: string) {
    if (listsNow.current.connection.readOnly || busyNow.current) return;
    const started = epoch.current;
    begin(recipeId, 'confirming');
    try {
      const read = await listsNow.current.shopping.syncLatest(token.current!);
      if (read === 'closed' || started !== epoch.current) return;
      const batches = unconfirmedNow.current;
      if (read !== 'applied') {
        keep(batches.map((batch) => ({ ...batch, retried: true })));
        onResult.current?.(recipeId, { kind: 'unknown' });
        return;
      }
      keep([]);
      token.current = null;
      if (batches.length < 2) {
        for (const batch of batches) report(batch.recipeId, batch.title, resultOf(batch.wanted, batch.basis, null));
        return;
      }
      // Several batches share one toast, so a later result cannot replace an earlier one: anything the today page cannot
      // show in a recipe's details (or with the page not shown at all) sends back there; otherwise successes are counted together.
      let saved = 0;
      let hidden = !onResult.current;
      for (const batch of batches) {
        const result = resultOf(batch.wanted, batch.basis, null);
        if (result.kind === 'saved') saved += result.count;
        if (!onResult.current?.(batch.recipeId, result) && result.kind !== 'saved') hidden = true;
      }
      if (hidden) listsNow.current.setToast({ message: '已重新整理採買清單，請回到「今天」確認剛才的加入結果' });
      else if (saved) toastSaved(saved);
    } finally {
      if (started === epoch.current) end();
    }
  }

  return { busy, unconfirmed, waiting, add, resync, onResult };
}
