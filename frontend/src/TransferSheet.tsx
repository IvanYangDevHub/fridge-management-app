import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject, type SyntheticEvent } from 'react';
import { addDays } from './expiryDates';
import { categoryNames, localDate, locationNames, units } from './food';
import { suggestInventory, type InventorySuggestion, type Location } from './inventoryApi';
import { ListRequestError } from './listRequest';
import { lockProps, useSheetLock } from './offline';
import type { Lists } from './Shell';
import { ConvertConflict, ConvertUnknown, convertToInventory, type ConvertItem, type ConvertResult, type ShoppingItem } from './shoppingApi';
import {
  amountOf, blankRow, buildDraft, chipLabels, dateText, edited, expiryPickFor, inventoryChange, judgeRecheck, labelOf, moveRow, quoted, reconcile,
  rowErrors, settlePending, shortList, summaryOf, toConvertItems, unsureIdsOf, withoutDeleted, type Attempt, type DraftRow, type Removed, type RowField,
} from './transferDraft';
import { icons, Sheet } from './ui';
import type { ListToken } from './useListSync';

/** What the shopping page hands over: the first bought items, as they were when the panel opened. */
export type TransferRequest = { key: string; householdId: string; householdName: string; items: ShoppingItem[] };
/** Batches sent without an answer, kept by the Shell so closing or replacing the panel never loses them (§3.9.5). */
export type UnresolvedTransfer = { householdId: string; householdName: string; attempts: Attempt[] };
/**
 * A batch that was written while a save was stuck: its food appears in the inventory once that save ends (§3.10).
 * Every batch is its own entry, so a second one never hides how many of the first are still on their way.
 */
export type TransferSyncing = { householdId: string; batch: string; count: number };

/** What the panel needs from the Shell. */
export type TransferHost = {
  lists: Lists;
  /** The Shell asks this before the back button closes the panel (true keeps it open). */
  guard: RefObject<() => boolean>;
  /** A close is already on its way (one history step per panel). */
  closing: RefObject<boolean>;
  /** Leaves the panel's history entry; `then` runs once the panel is gone. */
  close: (then?: () => void) => void;
  unresolved: UnresolvedTransfer | null;
  setAttempts: (attempts: Attempt[]) => void;
  hideShopping: (ids: string[]) => void;
  /** A batch starts waiting for a stuck save; `endSyncing` removes only that batch. */
  startSyncing: (syncing: TransferSyncing) => void;
  endSyncing: (batch: string) => void;
  showInventory: () => void;
  /**
   * Reads both lists again a few times in the background (a success while an older batch is still unresolved), for
   * the household the tokens belong to only.
   */
  resyncSoon: (tokens: { shopping: ListToken; inventory: ListToken }) => void;
};

type Phase = 'loading' | 'ready' | 'submitting' | 'refreshing' | 'committed';
type Notice =
  | { kind: 'conflict'; names: string[]; maybeSent: boolean; failed: boolean }
  | { kind: 'merged'; title: string; lines: string[]; next?: string; empty?: string; inventory: boolean; failed: boolean };
type SheetError = { kind: 'unknown'; network: boolean; reopened: boolean; failed: boolean } | { kind: 'rejected' | 'forbidden' };
type Focus = 'notice' | 'error' | 'stay' | 'after-stay' | 'done' | 'all' | 'first-error';
type State = {
  rows: DraftRow[]; phase: Phase; pending: Attempt[]; needsRecheck: boolean; showErrors: boolean;
  /** Closing asks first; `inventory` when "查看庫存" asked. */
  confirm: { to: 'inventory' | null } | null;
  notice: Notice | null; suggestFailed: boolean; error: SheetError | null;
  /** Sending has taken 15 s: "停止等待" is offered. */
  slow: boolean;
  /** The batch was written but a stuck save keeps a list from showing it yet. */
  late: boolean;
  /**
   * Said once when the suggestions first fill the draft (§3.2 point 3). `rows` is the draft as it was then: until it
   * changes, the footer's summary says the same thing, so it is left out of the live region.
   */
  ready: { note: string; rows: DraftRow[] } | null;
};

const suggestTimeout = 8000;
const slowAfter = 15_000;
const refreshTimeout = 10_000;
const syncDeadline = 8000;

const sourceTags = {
  history: ['is-history', icons.history, '依上次紀錄'],
  preset: ['is-preset', icons.preset, '系統建議'],
  none: ['is-none', icons.alert, '無法判斷，請補填或略過'],
} as const;
const Spinner = () => <span className="spinner" aria-hidden="true" />;
const isFrozen = (phase: Phase) => phase === 'submitting' || phase === 'refreshing' || phase === 'committed';
const pendingIdsOf = (pending: Attempt[]) => new Set(pending.flatMap((attempt) => attempt.ids));
const versionNotice = (): Notice => ({ kind: 'merged', title: '有項目暫時不能轉入', lines: [], inventory: false, failed: false });

/** The notice after the draft was brought up to the newest shopping list. */
function mergedNotice(title: string, removed: Removed[]): Notice {
  const gone = removed.filter((entry) => !entry.pending).map((entry) => entry.name);
  const maybe = removed.filter((entry) => entry.pending).map((entry) => entry.name);
  const lines = [gone.length ? `${quoted(gone)}已被家人移除或改回待買，這次不會轉入。` : '',
    maybe.length ? `${quoted(maybe)}可能已在上次轉入，請到「庫存」確認，避免重複加入。` : ''].filter(Boolean);
  return { kind: 'merged', title, lines, inventory: maybe.length > 0, failed: false };
}

/** The notice after checking again what a batch sent without an answer left behind; it only describes what is there now. */
function recheckNotice({ kind, gone }: ReturnType<typeof judgeRecheck>): Notice {
  if (kind === 'gone') return { kind: 'merged', title: '這些項目可能已在上次轉入', lines: [`${quoted(gone)}已不在採買清單，請到「庫存」確認，避免重複加入。`], inventory: true, failed: false };
  if (kind === 'present') return { kind: 'merged', title: '項目目前仍在採買清單', lines: ['上次入庫可能尚在處理，請先到「庫存」確認沒有新增，再按一次「確認入庫」。'], next: '', inventory: true, failed: false };
  return { kind: 'merged', title: '部分項目已不在已買清單', lines: [`${quoted(gone)}已不在已買清單，這次不會轉入。`], next: '已更新可轉入的項目，請確認後再試。',
    empty: '這些項目都已經不在已買清單了。', inventory: true, failed: false };
}

/**
 * §3: the bought items, prefilled with where they go and when they expire, checked before one batch moves them into
 * the inventory. Nothing is written until "確認入庫"; every failure keeps what the family changed here.
 */
export function TransferSheet({ request, host }: { request: TransferRequest; host: TransferHost }) {
  const { lists } = host;
  const { householdId, householdName } = request;
  const [baseDate] = useState(localDate);
  const [state, setState] = useState<State>(() => {
    const pending = host.unresolved?.householdId === householdId ? host.unresolved.attempts : [];
    const needsRecheck = pending.some((attempt) => !attempt.rechecked);
    const rows = request.items.map(blankRow);
    return {
      rows, phase: 'loading', pending, needsRecheck, showErrors: false, confirm: null,
      notice: rows.some((row) => row.conflict) ? versionNotice() : null, suggestFailed: false,
      error: needsRecheck ? { kind: 'unknown', network: false, reopened: true, failed: false } : null, slow: false, late: false, ready: null,
    };
  });
  const stateRef = useRef(state);
  stateRef.current = state;
  /** One per opening: answers for a closed panel (or another household) are dropped or only reported in a toast. */
  const session = useRef({ closed: false, committed: false, settled: false, toasted: false, count: 0, deleted: new Set<string>() });
  const suggestAbort = useRef<AbortController | null>(null);
  const convertAbort = useRef<AbortController | null>(null);
  const submitting = useRef(false);
  const focusNext = useRef<Focus | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [compact, setCompact] = useState(false);
  const ids = useId();
  // Offline everything can still be changed; only sending and reading again are locked (§3.9.8).
  const lock = useSheetLock();

  function update(change: (current: State) => Partial<State>, focus?: Focus) {
    if (focus) focusNext.current = focus;
    setState((current) => ({ ...current, ...change(current) }));
  }
  const patch = (next: Partial<State>, focus?: Focus) => update(() => next, focus);

  function toastSuccess(late: boolean) {
    const s = session.current;
    // Items this batch (or an earlier one) was confirmed to move are not unsure, even while their batch is still tracked.
    const unsure = new Set([...unsureIdsOf(stateRef.current.pending)].filter((id) => !s.deleted.has(id)));
    const left = lists.shopping.current().filter((item) => item.completed && !s.deleted.has(item.id) && !unsure.has(item.id)).length;
    lists.setToast({
      message: `已將 ${s.count} 件食材加入庫存${left ? `，還有 ${left} 件已買項目留在採買清單` : ''}`
        + `${unsure.size ? `。另有 ${unsure.size} 件上次送出的結果還無法確認，請到「庫存」查看` : ''}${late ? '。清單同步完成後會自動更新' : ''}`,
      duration: 6000,
      link: <button type="button" className="toast-action" onClick={host.showInventory}>查看庫存</button>,
    });
  }

  function loadSuggestions(again: boolean) {
    const s = session.current;
    suggestAbort.current?.abort();
    const controller = new AbortController();
    suggestAbort.current = controller;
    const timer = setTimeout(() => controller.abort(), suggestTimeout);
    const asked = stateRef.current.rows;
    const names = asked.map((row) => row.originalName.trim());
    const askedFor = asked.map((row) => row.shoppingItemId);
    const current = () => !s.closed && suggestAbort.current === controller;
    void suggestInventory(householdId, names, baseDate, controller.signal).then((suggestions: InventorySuggestion[] | null) => suggestions, () => null)
      .then((suggestions) => {
        clearTimeout(timer);
        if (!current()) return;
        const hold = holdHalfTyped(stateRef.current.rows);
        // Sending and reading again cancel this request first (stopSuggestions), so an answer never edits or unlocks a
        // frozen panel; an answer for rows that changed meanwhile is matched by item, never by position.
        if (suggestions) {
          update((st) => {
            const rows = buildDraft(hold(st.rows), suggestions, baseDate, askedFor);
            return { rows, phase: 'ready', suggestFailed: false, ready: st.phase === 'loading' ? { note: readyNote(rows), rows } : st.ready };
          }, again ? retryFocus() : undefined);
        } else if (!again) update((st) => ({ rows: buildDraft(hold(st.rows), null, baseDate), phase: 'ready', suggestFailed: true }));
      });
  }

  /**
   * A half-typed date keeps the input's value '' and fires no change event, so the row does not know it was typed in:
   * ask the browser before suggestions fill the draft, and keep such an entry as the family's own, still invalid (§3.7).
   */
  function holdHalfTyped(rows: DraftRow[]) {
    const half = new Set(rows.filter((_row, index) => halfTyped(index)).map((row) => row.shoppingItemId));
    return (current: DraftRow[]) => current.map((row) => half.has(row.shoppingItemId) ? keepHalfTyped(row) : row);
  }
  function halfTyped(index: number) {
    return Boolean((document.getElementById(`${ids}-${index}-date`) as HTMLInputElement | null)?.validity.badInput);
  }
  /** Closing asks first after any change, a half-typed date (which fires no change event) included. */
  function draftEdited(rows: DraftRow[]) {
    return rows.some((row, index) => edited(row) || halfTyped(index));
  }

  /**
   * The retry button goes once suggestions come back: only when it still holds focus does focus move on, to the
   * confirmation's "留下" while closing asks, otherwise to "全選" (§3.9.1). Focus the family put elsewhere stays there.
   */
  function retryFocus(): Focus | undefined {
    if (document.activeElement?.id !== 'transfer-suggest-retry') return undefined;
    return stateRef.current.confirm ? 'stay' : 'all';
  }
  function retrySuggestions(event: SyntheticEvent) {
    if (lock.block(event)) return;
    loadSuggestions(true);
  }

  useEffect(() => {
    const s = { closed: false, committed: false, settled: false, toasted: false, count: 0, deleted: new Set<string>() };
    session.current = s;
    loadSuggestions(false);
    return () => {
      s.closed = true;
      suggestAbort.current?.abort();
      // Closed after the batch was written but before it said so: the toast still tells (§3.10).
      if (s.committed && !s.toasted) { s.toasted = true; toastSuccess(!s.settled); }
    };
  }, []);

  // Another household: this draft can never be sent there (§3.9.10).
  useEffect(() => {
    if (lists.scope.householdId === householdId) return;
    const s = session.current;
    const { phase, pending } = stateRef.current;
    if (phase === 'committed') s.toasted = true;
    lists.setToast({ message: phase === 'submitting' ? `「${householdName}」的轉入正在送出，完成後會通知你`
      : phase === 'committed' ? `已將 ${s.count} 件食材加入「${householdName}」的庫存`
      : pending.length ? `無法確認「${householdName}」剛才的轉入是否完成，請回到該家庭查看庫存` : '已切換家庭，剛才的轉入清單沒有送出' });
    s.closed = true;
    host.close();
  }, [lists.scope.householdId]);

  // Back from the back-forward cache: the shopping list may have changed meanwhile (§3.9.11).
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      if (stateRef.current.phase === 'loading') loadSuggestions(false);
      else if (stateRef.current.phase === 'ready') void recheckQuietly();
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  // A very short window (320×568 at 200%): the title, list and buttons scroll together (§6).
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const dialog = titleRef.current!.closest('dialog')!;
    const parts = [dialog.querySelector<HTMLElement>('.sheet-head')!, dialog.querySelector<HTMLElement>('.sheet-foot')!];
    const observer = new ResizeObserver(() => setCompact(dialog.clientHeight - parts[0].offsetHeight - parts[1].offsetHeight < 160));
    for (const part of [dialog, ...parts]) observer.observe(part);
    return () => observer.disconnect();
  }, []);

  function holdOpen() {
    const { phase, confirm, rows } = stateRef.current;
    if (phase === 'submitting' || phase === 'refreshing') return true;
    if (phase === 'committed') return false;
    if (confirm) { focusTo('stay'); return true; }
    if (!draftEdited(rows)) return false;
    patch({ confirm: { to: null } }, 'stay');
    return true;
  }
  useLayoutEffect(() => {
    host.guard.current = holdOpen;
    return () => { host.guard.current = () => false; };
  });

  function focusTo(target: Focus) {
    focusNext.current = target;
    setState((current) => ({ ...current }));
  }
  useEffect(() => {
    const target = focusNext.current;
    focusNext.current = null;
    const button = (id: string) => document.getElementById(id) as HTMLButtonElement | null;
    const element = target === null ? null
      : target === 'first-error' ? document.querySelector<HTMLElement>('.transfer-list [aria-invalid="true"]')
      : target === 'after-stay' ? [button('transfer-submit'), button('transfer-all')].find((entry) => entry && !entry.disabled) ?? titleRef.current
      : document.getElementById(`transfer-${target}`) ?? titleRef.current;
    if (element) {
      element.focus();
      element.scrollIntoView?.({ block: 'nearest' });
    } else if ((document.activeElement as HTMLButtonElement | null)?.disabled && titleRef.current!.closest('dialog')!.contains(document.activeElement)) {
      // A focused control that became disabled (sending started) would drop focus to the page.
      titleRef.current!.focus();
    }
  });

  function requestClose(to: 'inventory' | null = null) {
    if (host.closing.current) return;
    const { phase, confirm, rows } = stateRef.current;
    if (phase === 'submitting' || phase === 'refreshing') return;
    if (phase === 'committed') { host.close(); return; }
    if (confirm) { focusTo('stay'); return; }
    if (draftEdited(rows)) { patch({ confirm: { to } }, 'stay'); return; }
    host.close(to ? host.showInventory : undefined);
  }

  /** A suggestion retry still on its way must never land on a draft that is being sent or whose rows may change. */
  function stopSuggestions() {
    suggestAbort.current?.abort();
    suggestAbort.current = null;
  }

  /** Reads the newest shopping list (and the inventory) for this household; null unless both are up to date in time. */
  async function refreshLatest(withInventory: boolean) {
    const s = session.current;
    let timer!: ReturnType<typeof setTimeout>;
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), refreshTimeout); });
    const reads = Promise.all([lists.shopping.syncLatest(lists.shopping.token()),
      withInventory ? lists.inventory.syncLatest(lists.inventory.token()) : 'applied' as const]);
    const results = await Promise.race([reads, timeout]);
    clearTimeout(timer);
    if (s.closed || !results?.every((result) => result === 'applied')) return null;
    return lists.shopping.current();
  }

  function keepAttempts(pending: Attempt[]) {
    host.setAttempts(pending);
    return pending;
  }

  /** "重新整理採買清單" after a 409 (or for rows without a version). */
  async function refreshList(event: SyntheticEvent) {
    if (lock.block(event) || stateRef.current.phase !== 'ready') return;
    const before = stateRef.current;
    stopSuggestions();
    patch({ phase: 'refreshing' });
    const latest = await refreshLatest(before.pending.length > 0);
    if (session.current.closed) return;
    if (!latest) {
      update((st) => ({ phase: 'ready', notice: st.notice && { ...st.notice, failed: true } }));
      return;
    }
    const merged = reconcile(before.rows, latest, pendingIdsOf(before.pending));
    const notice = mergedNotice('採買清單已更新，你的修改都保留了', merged.removed);
    if (!before.pending.length) { patch({ phase: 'ready', rows: merged.rows, notice }, 'notice'); return; }
    // Both lists were read, so every batch still tracked has been checked again: the lock and the unknown result end
    // like after "重新確認", without saying anything about how the earlier batch ended (§3.9.5).
    const pending = keepAttempts(settlePending(before.pending, latest));
    const needsRecheck = pending.some((attempt) => !attempt.rechecked);
    update((st) => ({ phase: 'ready', rows: merged.rows, pending, needsRecheck, notice,
      error: st.error?.kind === 'unknown' && !needsRecheck ? null : st.error }), 'notice');
  }

  /** "重新確認" after a batch got no clear answer: describe what the lists hold now (§3.9.5). */
  async function recheck(event: SyntheticEvent) {
    if (lock.block(event) || stateRef.current.phase !== 'ready') return;
    const before = stateRef.current;
    stopSuggestions();
    patch({ phase: 'refreshing' });
    const latest = await refreshLatest(true);
    if (session.current.closed) return;
    if (!latest) {
      update((st) => ({ phase: 'ready', error: st.error && { ...st.error, failed: true } }));
      return;
    }
    const judged = judgeRecheck(before.pending, latest);
    const merged = reconcile(before.rows, latest, pendingIdsOf(before.pending));
    const pending = keepAttempts(settlePending(before.pending, latest));
    patch({ phase: 'ready', rows: merged.rows, pending, needsRecheck: false, error: null, notice: recheckNotice(judged) }, 'notice');
  }

  async function recheckQuietly() {
    const latest = await refreshLatest(false);
    if (!latest || stateRef.current.phase !== 'ready') return;
    update((st) => {
      const merged = reconcile(st.rows, latest, pendingIdsOf(st.pending));
      return merged.changed ? { rows: merged.rows, notice: mergedNotice('採買清單已重新確認，你的修改都保留了', merged.removed) } : {};
    });
  }

  /** Only reachable while sending is possible: the button is disabled otherwise, and the ref stops a second press at once. */
  async function submit(event: SyntheticEvent) {
    if (submitting.current || lock.block(event)) return;
    // A half-typed date keeps the input's value '' and may never fire onChange, nor does clearing it again:
    // ask the browser itself, both ways (§3.7). A row whose input is not on screen keeps what it knew, and so does one whose
    // entry the browser dropped when the row was unchecked (the field shown again is empty, the entry still invalid).
    const rows = stateRef.current.rows.map((row, index) => {
      const input = row.checked ? document.getElementById(`${ids}-${index}-date`) as HTMLInputElement | null : null;
      return !input || row.heldDate || input.validity.badInput === row.badDate ? row : { ...row, badDate: input.validity.badInput };
    });
    if (rows.some((row) => Object.keys(rowErrors(row)).length)) {
      patch({ showErrors: true, rows: rows.map((row) => rowErrors(row).quantity ? { ...row, more: true } : row) }, 'first-error');
      return;
    }
    const st = stateRef.current;
    const items = toConvertItems(st.rows);
    submitting.current = true;
    stopSuggestions();
    const s = session.current;
    const tokens = { shopping: lists.shopping.token(), inventory: lists.inventory.token() };
    const controller = new AbortController();
    convertAbort.current = controller;
    patch({ phase: 'submitting', slow: false, error: null });
    const slowTimer = setTimeout(() => patch({ slow: true }), slowAfter);
    let result: ConvertResult | null = null;
    let failure: unknown = null;
    try {
      result = await convertToInventory(householdId, items, controller.signal);
    } catch (error) {
      failure = error;
    }
    clearTimeout(slowTimer);
    submitting.current = false;
    if (result) await succeeded(result, items, tokens);
    else failed(failure, items, s);
  }

  function failed(error: unknown, items: ConvertItem[], s: typeof session.current) {
    const status = error instanceof ListRequestError ? error.status : 0;
    if (s.closed) {
      lists.setToast({ message: error instanceof ConvertConflict || status
        ? `「${householdName}」剛才的轉入沒有完成，回到該家庭後可以再試一次` : `無法確認「${householdName}」剛才的轉入是否完成，請回到該家庭查看庫存` });
      return;
    }
    if (status === 401) { host.close(); return; }
    if (status) { patch({ phase: 'ready', error: { kind: status === 403 ? 'forbidden' : 'rejected' } }, 'error'); return; }
    const st = stateRef.current;
    const pendingIds = pendingIdsOf(st.pending);
    if (error instanceof ConvertConflict) {
      const conflicted = new Set(error.shoppingItemIds ?? items.map((item) => item.shoppingItemId));
      const rows = st.rows.map((row) => conflicted.has(row.shoppingItemId) ? { ...row, conflict: true } : row);
      const names = rows.filter((row) => conflicted.has(row.shoppingItemId)).map(labelOf);
      patch({ phase: 'ready', rows, notice: { kind: 'conflict', names, maybeSent: [...conflicted].some((id) => pendingIds.has(id)), failed: false } }, 'notice');
      return;
    }
    const sent = st.rows.filter((row) => row.checked);
    const attempt: Attempt = { attempt: st.pending.length + 1, householdId, ids: items.map((item) => item.shoppingItemId), names: sent.map((row) => row.name.trim()), rechecked: false, confirmed: [] };
    patch({ phase: 'ready', pending: keepAttempts([...st.pending, attempt]), needsRecheck: true,
      error: { kind: 'unknown', network: error instanceof ConvertUnknown && error.network, reopened: false, failed: false } }, 'error');
  }

  async function succeeded(result: ConvertResult, items: ConvertItem[], tokens: { shopping: ListToken; inventory: ListToken }) {
    const s = session.current;
    s.committed = true;
    s.count = items.length;
    s.deleted = new Set(result.deletedShoppingItemIds);
    if (s.closed) {
      // The household changed while sending: only a toast tells, and nothing touches the household open now.
      s.toasted = true;
      lists.setToast({ message: `已將 ${s.count} 件食材加入「${householdName}」的庫存` });
      return;
    }
    host.hideShopping(result.deletedShoppingItemIds);
    const pending = keepAttempts(withoutDeleted(stateRef.current.pending, s.deleted));
    // Older batches are still unsure: read both lists again in the background now, whatever a stuck save does (§3.9.5).
    if (pending.length) host.resyncSoon(tokens);
    patch({ phase: 'committed', pending, confirm: null }, 'done');
    const seqAt200 = tokens.inventory.readSeq;
    const deadline = Date.now() + syncDeadline;
    // Versions that cannot be compared keep the listed food; reading the list again corrects it (§3.10).
    const correct = () => queueMicrotask(() => void lists.inventory.syncLatest(tokens.inventory));
    const shopping = await lists.shopping.apply((current) => current.filter((item) => !s.deleted.has(item.id)), tokens.shopping, deadline);
    const inventory = shopping && await lists.inventory.apply(inventoryChange(result.createdInventoryItems, tokens.inventory, seqAt200, correct), tokens.inventory, deadline);
    if (!shopping || !inventory) return;
    const waits = [shopping, inventory].flatMap((applied) => typeof applied === 'object' ? [applied.settled] : []);
    if (waits.length) {
      if (!s.closed) patch({ late: true });
      const batch = crypto.randomUUID();
      if (typeof inventory === 'object') host.startSyncing({ householdId, batch, count: s.count });
      const settled = await Promise.all(waits);
      host.endSyncing(batch);
      if (settled.includes(false)) return;
    }
    s.settled = true;
    if (s.closed || host.closing.current) return;
    s.toasted = true;
    host.close(() => toastSuccess(false));
  }

  function stopWaiting() {
    convertAbort.current!.abort();
  }

  function editRow(id: string, change: Partial<DraftRow> | ((row: DraftRow) => DraftRow), field?: RowField) {
    if (isFrozen(stateRef.current.phase)) return;
    update((st) => ({ rows: st.rows.map((row) => row.shoppingItemId !== id ? row : typeof change === 'function' ? change(row)
      : { ...row, ...change, touched: field ? { ...row.touched, [field]: true } : row.touched }) }));
  }
  /** Disabled while loading or frozen. */
  function toggleAll() {
    const collapse = collapseHalfTyped(stateRef.current.rows);
    update((st) => {
      const all = st.rows.every((row) => row.checked);
      return { rows: st.rows.map((row) => all ? collapse(row) : { ...row, checked: true }) };
    });
  }
  function skipConflicts() {
    const collapse = collapseHalfTyped(stateRef.current.rows);
    update((st) => ({ rows: st.rows.map((row) => row.conflict ? collapse(row) : row) }));
  }
  /** Unchecking collapses a row's fields and the browser drops a half-typed date with them: ask it first (§3.4, §3.7). */
  function collapseHalfTyped(rows: DraftRow[]) {
    const half = new Set(rows.filter((row, index) => row.checked && halfTyped(index)).map((row) => row.shoppingItemId));
    return (row: DraftRow) => half.has(row.shoppingItemId) ? uncheckHalfTyped(row) : { ...row, checked: false };
  }

  const { rows, phase, pending, notice, error, confirm } = state;
  const loading = phase === 'loading';
  const frozen = isFrozen(phase);
  const checked = rows.filter((row) => row.checked);
  const invalid = checked.filter((row) => Object.keys(rowErrors(row)).length).length;
  const showErrors = state.showErrors && invalid > 0;
  const undated = checked.filter((row) => !row.expiresAt && row.pick !== 'none').length;
  const conflictChecked = checked.filter((row) => row.conflict).length;
  const conflictRows = rows.filter((row) => row.conflict);
  const pendingIds = pendingIdsOf(pending);
  const summary = undated ? `${undated} 件還沒設到期日，也可以直接入庫，之後再補。` : '';
  const footMessage = phase === 'committed' ? state.late ? '已成功加入庫存，清單仍在同步中。可以先關閉，不需要再送一次。' : '已成功加入庫存，正在更新清單…'
    : phase === 'submitting' ? state.slow ? '還在等待伺服器回應。可以按「停止等待」，修改都會保留。' : '正在加入庫存，請稍候…'
    : phase === 'refreshing' ? '正在重新讀取採買清單與庫存…'
    : loading ? '正在準備建議，品名已可先看…'
    : !rows.length ? ''
    : !checked.length ? '至少勾選 1 件才能入庫。沒勾選的會留在採買清單。'
    : state.needsRecheck ? '請先重新確認目前的清單，避免重複加入。'
    : conflictChecked ? '請先重新整理採買清單，或取消勾選標示的項目。'
    : showErrors ? `有 ${invalid} 件需要修正，已標在清單上。`
    : summary;
  // Right after the suggestions filled the draft, the ready note already says how many have no date.
  const quietSummary = Boolean(summary) && footMessage === summary && phase === 'ready' && state.ready?.rows === rows;
  const refreshButton = <button type="button" className="btn secondary" id="transfer-refresh" {...lockProps(lock, frozen || lists.shopping.pending, loading)}
    onClick={(event) => void refreshList(event)}>{phase === 'refreshing' ? <Spinner /> : icons.refresh}重新整理採買清單</button>;
  const refreshFailed = <p className="field-error">{icons.alert}<span>沒有更新成功，請檢查網路後再試一次。</span></p>;
  const noVersion = conflictRows.length && notice?.kind === 'merged'
    ? `${quoted(conflictRows.map(labelOf))}缺少版本資訊，暫時不能轉入，請取消勾選或稍後再重新整理。` : '';

  return <Sheet title="確認轉入庫存" subtitle={`${householdName} · 共 ${rows.length} 件已買`} titleRef={titleRef}
    className={`transfer-sheet${compact ? ' is-compact' : ''}`} onClose={() => requestClose()} closeDisabled={frozen && phase !== 'committed'}>
    <form className="sheet-form" noValidate onSubmit={(event) => event.preventDefault()}>
      <div className="sheet-body" id="transfer-body" aria-busy={loading || phase === 'refreshing'}>
        {phase === 'committed' && state.late && <div className="transfer-notice is-done" role="status">
          <strong>{icons.check}已成功加入 {session.current.count} 件到庫存</strong>
          <p>清單仍在同步中。可以先關閉，同步完成後採買清單與庫存會自動更新，不需要再送一次。</p>
        </div>}
        {error && <div className="sheet-error" role="alert" tabIndex={-1} id="transfer-error">
          {error.kind === 'unknown' ? <>
            <strong>無法確認是否已入庫</strong>
            <p>{error.reopened ? '上次送出的結果還無法確認。請先重新讀取採買清單與庫存，查看目前狀態後再決定是否送出。'
              : `${error.network ? '連線中斷了。' : '伺服器沒有正常回應。'}你的修改都還在。請重新讀取採買清單與庫存，查看目前狀態後再決定是否重試。`}</p>
            {error.failed && <p className="field-error">{icons.alert}<span>沒有讀取成功，請檢查網路後再試一次。</span></p>}
            <div className="sheet-error-actions"><button type="button" className="btn danger" id="transfer-recheck" {...lockProps(lock, frozen, loading)}
              onClick={(event) => void recheck(event)}>{phase === 'refreshing' ? <Spinner /> : icons.refresh}重新確認</button></div>
          </> : error.kind === 'rejected' ? <><strong>有資料沒有被接受</strong><p>請檢查品名、數量與日期後再試一次。</p></>
            : <><strong>你已經不是這個家庭的成員</strong><p>無法轉入庫存。</p>
              <div className="sheet-error-actions"><button type="button" className="btn secondary" onClick={() => host.close()}>關閉</button></div></>}
        </div>}
        {notice?.kind === 'conflict' && <div className="transfer-notice" role="alert" tabIndex={-1} id="transfer-notice">
          <strong>{icons.alert}{notice.maybeSent ? `有 ${notice.names.length} 件已有變動，這次沒有入庫` : `有 ${notice.names.length} 件剛被家人改過，這次沒有入庫`}</strong>
          <ul>{shortList(notice.names).map((name, index) => <li key={index}>{name}</li>)}</ul>
          <p>{notice.maybeSent ? '可能是家人改過，或上次的入庫剛完成。重新整理後會說明，你的修改都還在。'
            : '你做的修改都還在。重新整理採買清單後，會保留仍存在項目的修改，再按一次「確認入庫」。'}</p>
          {refreshButton}{notice.failed && refreshFailed}
        </div>}
        {notice?.kind === 'merged' && <div className="transfer-notice is-done" role="status" tabIndex={-1} id="transfer-notice">
          <strong>{icons.check}{notice.title}</strong>
          {notice.lines.map((line) => <p key={line}>{line}</p>)}
          {rows.length ? (noVersion || notice.next !== '') && <p>{noVersion || (notice.next ?? '確認無誤後，再按一次「確認入庫」。')}</p>
            : <p>{notice.empty ?? '這些項目都已經不在採買清單了。'}</p>}
          {notice.inventory && <button type="button" className="btn secondary" disabled={frozen} onClick={() => requestClose('inventory')}>查看庫存</button>}
          {conflictRows.length > 0 && <>{refreshButton}
            {conflictChecked > 0 && <button type="button" className="btn ghost" id="transfer-skip-conflict" disabled={frozen} onClick={skipConflicts}>略過這 {conflictChecked} 件，繼續確認</button>}
            {notice.failed && refreshFailed}</>}
        </div>}
        {/* Shown beside any other notice, so asking again stays possible whatever else is being said (§3.9.1). */}
        {state.suggestFailed && <div className="transfer-notice" role="status">
          <strong>{icons.alert}暫時拿不到建議</strong>
          <p>已先帶入「冷藏、不設到期日」，可以直接修改後入庫。</p>
          <button type="button" className="btn secondary" id="transfer-suggest-retry" {...lockProps(lock, frozen)} onClick={retrySuggestions}>{icons.refresh}重新取得建議</button>
        </div>}
        {rows.length > 0 && <>
          <div className="transfer-bar">
            <p id="transfer-count" aria-live="polite">已選 <strong>{checked.length}</strong>／{rows.length} 件{checked.length < rows.length ? `，${rows.length - checked.length} 件留在採買清單` : ''}</p>
            <button type="button" className="btn ghost" id="transfer-all" disabled={loading || frozen} onClick={toggleAll}>{checked.length === rows.length ? '全部取消勾選' : '全選'}</button>
          </div>
          <fieldset className="transfer-lock" disabled={frozen}>
            <ul className="transfer-list">{rows.map((row, index) => <TransferRow key={row.shoppingItemId} row={row} id={`${ids}-${index}`} baseDate={baseDate}
              loading={loading} showErrors={state.showErrors} unconfirmed={pendingIds.has(row.shoppingItemId)} edit={editRow} />)}</ul>
          </fieldset>
          <small>保存期限僅供建議，請依包裝與實際狀態確認。</small>
        </>}
      </div>
      <div className="sheet-foot">
        {lock.readOnly && <p className="sheet-offline-note" id="sheet-offline-note" role="status">{!lock.silent && '目前離線，內容已保留，連線後可轉入庫存。'}</p>}
        {confirm && <div className="sheet-confirm" role="alert">
          <p>{confirm.to ? '還有未入庫的修改。前往庫存後，這些修改會放棄。' : pending.length
            ? '關閉後將放棄目前的修改。上次送出的結果仍無法確認，請到「庫存」查看。' : '剛剛的修改還沒入庫，關閉就會放棄（採買清單不會變）。'}</p>
          <div className="sheet-foot-actions">
            <button type="button" className="btn danger" onClick={() => host.close(confirm.to ? host.showInventory : undefined)}>{confirm.to ? '放棄修改並查看庫存' : '放棄並關閉'}</button>
            <button type="button" className="btn primary" id="transfer-stay" onClick={() => patch({ confirm: null }, 'after-stay')}>留下</button>
          </div>
        </div>}
        <p className={`transfer-foot-msg${showErrors ? ' is-error' : ''}`} id="transfer-foot-msg" role={showErrors ? 'alert' : undefined}
          aria-live={showErrors ? undefined : 'polite'} hidden={Boolean(confirm)}>{quietSummary ? <span aria-hidden="true">{footMessage}</span> : footMessage}</p>
        <p className="sr-only" id="transfer-ready-live" aria-live="polite">{state.ready?.note}</p>
        {!confirm && <div className="sheet-foot-actions transfer-actions">
          {phase === 'committed' ? null : phase === 'submitting' && state.slow
            ? <button type="button" className="btn ghost" onClick={stopWaiting}>停止等待</button>
            : <button type="button" className="btn ghost" disabled={frozen} onClick={() => requestClose()}>{rows.length ? '取消' : '關閉'}</button>}
          {phase === 'committed' ? <button type="button" className="btn primary" id="transfer-done" onClick={() => requestClose()}>{icons.check}關閉</button>
            : rows.length > 0 && <button type="button" className="btn primary" id="transfer-submit" {...lockProps(lock, frozen, blocked(state), 'transfer-foot-msg')}
              onClick={(event) => void submit(event)}>{phase === 'submitting' ? <><Spinner />入庫中…</> : <>{icons.check}確認入庫（{checked.length} 件）</>}</button>}
        </div>}
      </div>
    </form>
  </Sheet>;
}

/** §3.2 point 3: "已帶入 N 件的建議，K 件還沒設到期日", also when every item has a date. */
function readyNote(rows: DraftRow[]) {
  const undated = rows.filter((row) => row.checked && !row.expiresAt && row.pick !== 'none').length;
  return `已帶入 ${rows.length} 件的建議，${undated} 件還沒設到期日`;
}

/** A date the browser holds half-typed is the family's own entry, still invalid (§3.7). */
function keepHalfTyped(row: DraftRow): DraftRow {
  return { ...row, badDate: true, touched: { ...row.touched, expiresAt: true } };
}
/**
 * Unchecked with a half-typed date: the entry goes with the collapsed field (whose value was '' then, not the date it held
 * before), but stays the family's own, still invalid.
 */
function uncheckHalfTyped(row: DraftRow): DraftRow {
  return { ...keepHalfTyped(row), expiresAt: '', pick: null, heldDate: true, checked: false };
}

/** Enter in a name field never sends the batch, but while an input method composes it picks the candidate (§7). */
function keepEnter(event: KeyboardEvent<HTMLInputElement>) {
  if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) event.preventDefault();
}

/** Sending is not possible now (the button is disabled for it). */
function blocked({ phase, rows, needsRecheck, error }: State) {
  const checked = rows.filter((row) => row.checked);
  return phase === 'loading' || !checked.length || needsRecheck || checked.some((row) => row.conflict) || error?.kind === 'forbidden';
}

function TransferRow({ row, id, baseDate, loading, showErrors, unconfirmed, edit }: {
  row: DraftRow; id: string; baseDate: string; loading: boolean; showErrors: boolean; unconfirmed: boolean;
  edit: (id: string, change: Partial<DraftRow> | ((row: DraftRow) => DraftRow), field?: RowField) => void;
}) {
  const label = labelOf(row);
  const set = (change: Partial<DraftRow>, field?: RowField) => edit(row.shoppingItemId, change, field);
  const dateRef = useRef<HTMLInputElement>(null);
  if (loading) return <li className="transfer-item is-loading">
    <div className="transfer-head">
      <label className="transfer-check"><input type="checkbox" checked disabled aria-label={`轉入 ${label}`} /></label>
      <div className="transfer-title"><strong>{row.name}</strong><span className="sk sk-tag" /></div>
    </div>
    <div className="transfer-fields" aria-hidden="true"><span className="sk sk-seg" /><span className="sk sk-chips" /></div>
  </li>;

  const errors = showErrors ? rowErrors(row) : {};
  const unknown = row.source === 'none' && !row.touched.expiresAt;
  const tag = row.source === 'unavailable' || row.source === 'loading' ? null : sourceTags[row.source];
  const amount = amountOf(row.quantity);
  const amountValid = Number.isFinite(amount) && amount > 0;
  const open = row.more || Boolean(errors.quantity);
  const named = <span className="sr-only">（{label}）</span>;
  const className = ['transfer-item', unknown && row.checked && 'is-unknown', row.conflict && 'is-conflict',
    Object.keys(errors).length && 'is-invalid', !row.checked && 'is-off', row.flash && 'is-flash'].filter(Boolean).join(' ');
  const error = (field: keyof typeof errors) => errors[field] && <p className="field-error" id={`${id}-${field}-error`}>{icons.alert}<span>{errors[field]}</span></p>;

  return <li className={className}>
    <div className="transfer-head">
      <label className="transfer-check"><input type="checkbox" checked={row.checked} aria-label={`轉入 ${label}`} aria-describedby={`${id}-src`}
        onChange={() => row.checked && dateRef.current!.validity.badInput ? edit(row.shoppingItemId, uncheckHalfTyped)
          : set({ checked: !row.checked })} /></label>
      <div className="transfer-title">
        <label className="sr-only" htmlFor={`${id}-name`}>品名</label>
        <input id={`${id}-name`} className="field" value={row.name} maxLength={60} autoComplete="off" enterKeyHint="next" hidden={!row.checked}
          aria-invalid={errors.name ? true : undefined} aria-describedby={errors.name ? `${id}-name-error` : undefined}
          onKeyDown={keepEnter}
          onChange={(event) => set({ name: event.target.value }, 'name')} />
        {!row.checked && <strong>{row.name}</strong>}
        {error('name')}
        <div className="transfer-tags" id={`${id}-src`}>
          {!row.checked ? <span className="transfer-off-note">不轉入，留在採買清單</span>
            : tag && <span className={`source-tag ${tag[0]}`}>{tag[1]}{tag[2]}</span>}
          {row.conflict && <span className="row-note">家人剛改過這筆</span>}
          {unconfirmed && <span className="row-note">上次送出的結果未確認</span>}
        </div>
      </div>
    </div>
    {row.checked && <div className="transfer-fields">
      {unknown && <p className="transfer-hint" id={`${id}-hint`}>{icons.alert}<span>點一個大概的天數，或按「不設效期」；不想現在入庫就取消勾選。</span></p>}
      <fieldset className="segmented">
        <legend>儲存區{named}</legend>
        {(Object.keys(locationNames) as Location[]).map((value) => <label key={value} className={row.location === value ? 'selected' : undefined}>
          <input type="radio" name={`${id}-location`} value={value} checked={row.location === value} onChange={() => {
            // A half-typed date fires no change event: it is still the family's own entry, so moving keeps it (and it stays invalid).
            const half = dateRef.current!.validity.badInput;
            edit(row.shoppingItemId, (current) => moveRow(half ? keepHalfTyped(current) : current, value, baseDate));
          }} />
          <span>{locationNames[value]}</span>
        </label>)}
      </fieldset>
      <div className="field-block">
        <div className="field-head"><label id={`${id}-expiry`} htmlFor={`${id}-date`}>到期日{named}</label></div>
        <div className="expiry-chips" role="group" aria-labelledby={`${id}-expiry`} aria-describedby={unknown ? `${id}-hint` : undefined}>
          {chipLabels.map(([pick, text]) => <button type="button" key={pick} className="quick" aria-pressed={row.pick === pick}
            onClick={() => {
              // A half-typed date leaves the value '' with badInput set; React skips writing '' again, so clear the native entry itself.
              dateRef.current!.value = '';
              set(pick === 'none' ? { pick, expiresAt: '', badDate: false, heldDate: false }
                : { pick, expiresAt: addDays(baseDate, Number(pick)), badDate: false, heldDate: false }, 'expiresAt');
            }}>{text}</button>)}
        </div>
        <div className="transfer-date">
          <input ref={dateRef} id={`${id}-date`} className="field" type="date" min="2000-01-01" max="2099-12-31" value={row.expiresAt}
            aria-invalid={errors.expiresAt ? true : undefined} aria-describedby={`${id}-date-text${errors.expiresAt ? ` ${id}-expiresAt-error` : ''}`}
            onChange={(event) => set({ expiresAt: event.target.value, badDate: event.target.validity.badInput, heldDate: false, pick: expiryPickFor(event.target.value, baseDate) }, 'expiresAt')} />
          <p className="date-text" id={`${id}-date-text`}>{dateText(row, baseDate)}</p>
        </div>
        {error('expiresAt')}
      </div>
      <button type="button" className="more-toggle transfer-more" aria-expanded={open} aria-controls={`${id}-more`} onClick={() => set({ more: !open })}>
        <strong>數量與分類{named}</strong><span className="muted">{summaryOf(row)}</span>{icons.down}
      </button>
      <div className="transfer-pair" id={`${id}-more`} hidden={!open}>
        <div className="field-block">
          <div className="field-head"><label htmlFor={`${id}-quantity`}>數量與單位{named}</label></div>
          <div className="transfer-qty">
            <div className={`mini-quantity${row.quantity !== '1' || row.unit !== '份' ? ' changed' : ''}`}>
              <button type="button" className="step" aria-label={`減少 ${label} 的數量`} disabled={!(amount - 1 > 0)}
                onClick={() => set({ quantity: String(amount - 1) }, 'quantity')}>{icons.minus}</button>
              <input id={`${id}-quantity`} className="quantity" type="number" inputMode="decimal" min="0" step="any" value={row.quantity}
                style={{ width: `${Math.max(2, row.quantity.length) + 1}ch` }} aria-invalid={errors.quantity ? true : undefined}
                aria-describedby={errors.quantity ? `${id}-quantity-error` : undefined} onChange={(event) => set({ quantity: event.target.value }, 'quantity')} />
              <button type="button" className="step" aria-label={`增加 ${label} 的數量`}
                onClick={() => set({ quantity: String((amountValid ? amount : 0) + 1) }, 'quantity')}>{icons.plus}</button>
            </div>
            <label className="sr-only" htmlFor={`${id}-unit`}>單位{named}</label>
            <select id={`${id}-unit`} className="field" value={row.unit} onChange={(event) => set({ unit: event.target.value }, 'unit')}>
              {[...new Set([...units, row.unit])].map((value) => <option key={value}>{value}</option>)}
            </select>
          </div>
          {error('quantity')}
        </div>
        <div className="field-block">
          <div className="field-head"><label htmlFor={`${id}-category`}>分類{named}</label></div>
          <select id={`${id}-category`} className="field" value={row.category} onChange={(event) => set({ category: event.target.value }, 'category')}>
            {Object.entries(categoryNames).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
          </select>
        </div>
      </div>
    </div>}
  </li>;
}
