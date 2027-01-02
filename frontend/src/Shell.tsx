import { CaptureSheet } from './CaptureSheet';
import type { Availability } from './captureDraft';
import { useCallback, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link, matchPath, Navigate, NavLink, Route, Routes, ScrollRestoration, useLocation, useNavigate } from 'react-router';
import { useAddQueue, type QueuedFood } from './addQueue';
import { FoodSheet, type SheetRequest } from './FoodSheet';
import { UseFoodSheet } from './UseFoodSheet';
import { readInventory, saveInventory, type FoodItem, type Location } from './inventoryApi';
import { ListConflict, ListRequestError, type ListScope } from './listRequest';
import InventoryPage from './InventoryPage';
import { appFetch, isNetworkError } from './network';
import { lockProps, OfflineBar, OfflineContext, useAnnouncer, useConnection, useHeightVariable, useWriteLock, type WriteLock } from './offline';
import { clearCachedRecipes, type CacheOwner } from './offlineData';
import { readShopping, saveShopping } from './shoppingApi';
import ShoppingPage from './ShoppingPage';
import TodayPage from './TodayPage';
import { useAddGuard, type AddGuard } from './useAddGuard';
import { TransferSheet, type TransferHost, type TransferRequest, type TransferSyncing, type UnresolvedTransfer } from './TransferSheet';
import { MAX_TRANSFER, unsureIdsOf, type Attempt } from './transferDraft';
import type { ShoppingItem } from './shoppingApi';
import { Banner, icons, PageHeader } from './ui';
import { UpdateContext, UpdatePrompt } from './UpdatePrompt';
import { useListSync, type ListFeedback, type ListToken } from './useListSync';
import type { SaveOutcome } from './useListSync';

/** `deleteId` marks the undo toast of a delayed deletion, so it can be taken away once that deletion is sent. */
type Toast = { message: string; link?: ReactNode; duration?: number; pause?: boolean; deleteId?: string };
type PendingDelete = { item: FoodItem; scope: ListScope; nextId: string | null; timer?: ReturnType<typeof setTimeout>; startedAt: number; remaining: number };
/** A deletion sent without an answer (§2.4): the food is shown again, marked, until the next sync settles it. */
type UnconfirmedDelete = { id: string; name: string };

export type ListsOptions = {
  /** Where the lists are cached for opening offline; phase one (pairing codes) never caches. */
  userId?: string;
  /** The app was opened offline from the offline hint (§3.3). */
  startOffline?: boolean;
  /**
   * Runs first when the connection comes back, for example to check the session; false stops the sync. `live()` turns
   * false once the network drops again during this sync, so nothing it reads may reopen a page closed since.
   */
  beforeSync?: (live: () => boolean) => Promise<boolean>;
};

/** Both family lists, read once for the whole app so every page shares them. */
export function useLists(scope: ListScope, options: ListsOptions = {}) {
  const [toast, setToast] = useState<Toast | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  function report(feedback: ListFeedback) {
    if (feedback.saved) {
      setToast({ message: feedback.message });
      setError(null);
    } else if (feedback.conflict) setConflict(feedback.message);
    else setError(feedback.message);
  }
  const owner: CacheOwner | undefined = options.userId && scope.householdId ? { userId: options.userId, householdId: scope.householdId } : undefined;
  // A read that succeeds while offline or failed to sync shows the server is reachable, so everything is read again (§1.4).
  const onFetched = () => void connection.reconnect();
  // Counted as it happens, so an answer to a recommendation request sent before can tell straight away (§3.2).
  const refusals = useRef(0);
  const [refused, setRefused] = useState(0);
  const onRefused = () => setRefused(++refusals.current);
  const scopeNow = useRef(scope);
  scopeNow.current = scope;
  const inventory = useListSync(scope, readInventory, saveInventory, '庫存已儲存', report, { list: 'inventory', owner, onFetched, onRefused });
  const shopping = useListSync(scope, readShopping, saveShopping, '採買清單已儲存', report, { list: 'shopping', owner, onFetched, onRefused });
  const beforeSync = useRef(options.beforeSync);
  beforeSync.current = options.beforeSync;
  const connection = useConnection(async (live) => {
    // Gone again while it ran: nothing is synced for a connection that dropped.
    if (beforeSync.current && (!await beforeSync.current(live) || !live())) return false;
    // Its reads carry `live`: a later failure of a superseded run tells the newer connection nothing.
    const [inventorySynced, shoppingSynced] = await Promise.all([inventory.sync(live), shopping.sync(live)]);
    return inventorySynced && shoppingSynced;
  }, options.startOffline);
  const fetchedAt = [inventory.fetchedAt, shopping.fetchedAt].filter((time) => time !== null);

  useEffect(() => {
    setConflict(null);
    setError(null);
  }, [scope.householdId, scope.code]);
  useEffect(() => {
    if (!toast || toast.pause) return;
    // Only this toast goes: one shown at the very moment it expires (a deletion's countdown ending) stays.
    const timer = setTimeout(() => setToast((current) => current === toast ? null : current), toast.duration ?? 3000);
    return () => clearTimeout(timer);
  }, [toast]);

  return {
    scope, inventory, shopping, toast, setToast, conflict, setConflict, error, setError, connection,
    /** The account and household this device caches for, when there are both. */
    owner,
    configured: Boolean(scope.householdId || scope.code),
    // Offline, a list without a cached copy does not hold back the other one (§3.3).
    ready: (inventory.ready || shopping.ready) && (inventory.ready || inventory.unreachable) && (shopping.ready || shopping.unreachable),
    /** When the shown lists were last read from the server: the older of the two (§1.3). */
    updatedAt: fetchedAt.length ? Math.min(...fetchedAt) : null,
    loadError: inventory.loadError || shopping.loadError,
    /** How many times a list was refused (403); `refusals()` already counts one not yet rendered. */
    refused,
    refusals: () => refusals.current,
    /**
     * A write outside the two lists (moving bought items, #59) refused (403) for `householdId`: its recommendations go
     * as a refused list's do (§3.2), cached and, while it is still the one open, shown.
     */
    refuse(householdId: string) {
      if (options.userId) clearCachedRecipes({ userId: options.userId, householdId });
      if (householdId === scopeNow.current.householdId) onRefused();
    },
    reload() {
      inventory.reload();
      shopping.reload();
    },
  };
}

export type Lists = ReturnType<typeof useLists>;
export type ShellApp = {
  lists: Lists; unset: ReactNode; lastPage: RefObject<string | null>;
  /** Opens the add panel on the current page; `trigger` gets focus back when it closes. */
  openAdd: (trigger?: HTMLElement | null, name?: string) => void;
  openEdit: (item: FoodItem, trigger: HTMLElement | null) => void;
  /** The inventory page's location filter, which new food starts in. */
  inventoryFilter: RefObject<'all' | Location>;
  openUse: (item: FoodItem, trigger: HTMLElement | null) => void;
  deleteFood: (item: FoodItem, focusUndo?: boolean) => void;
  hiddenDeleteIds: string[];
  /** Food whose deletion was sent but never answered (§2.4): shown again and marked until the next sync. */
  unconfirmedDeleteIds: string[];
  conflictFoodId: string | null;
  clearFoodConflict: () => void;
  /** A row's "⋯" menu is open; the "+" hides meanwhile so it cannot cover that row. */
  setFoodMenuOpen: (open: boolean) => void;
  /** #59: opens the panel that moves these bought items (at most 50) into the inventory. */
  openTransfer: (items: ShoppingItem[], trigger: HTMLElement | null) => void;
  /** Bought items already moved into the inventory while the shopping list has not caught up yet (§3.10). */
  transferHiddenIds: string[];
  /** Bought items in a batch sent without a clear answer, in the household open now (§3.9.5). */
  unresolvedTransferIds: string[];
  /** A moved batch the inventory does not show yet (§3.10 point 6). */
  /** One entry per batch still waiting; the inventory page shows them all together. */
  transferSyncing: TransferSyncing[];
  /** #78: adding recipe ingredients to the shopping list, kept while the today page is left (§5.5). */
  addGuard: AddGuard;
};

type PanelKind = SheetRequest['mode'] | 'use' | 'transfer';

const tabs = [
  { to: '/today', label: '今天', icon: icons.today },
  { to: '/inventory', label: '庫存', icon: icons.inventory },
  { to: '/shopping', label: '採買', icon: icons.shopping },
  { to: '/household', label: '家庭', icon: icons.household },
];

/** A toast button that writes, so it follows the offline lock however long the toast stays. */
function WriteAction({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  const lock = useWriteLock();
  return <button type="button" className="toast-action" {...lockProps(lock)} onClick={(event) => {
    if (lock.block(event)) return;
    onClick();
  }}>{children}</button>;
}

function Redirect() {
  const { search, hash } = useLocation();
  return <Navigate to={{ pathname: '/today', search, hash }} replace />;
}

/**
 * Whether `pathname` shows the page routed at `path`, matched the way <Routes> matches it (a trailing slash or another
 * letter case still opens the same page), so page rules never miss a page the router shows.
 */
export const onPage = (pathname: string, path: string) => matchPath(path, pathname) !== null;

export function Shell({ lists, householdName, email, unset, notice, household }: {
  lists: Lists; householdName: string; email?: string; unset: ReactNode; notice?: ReactNode; household: ReactNode;
}) {
  const here = useLocation();
  const { pathname } = here;
  const { connection } = lists;
  const updateAvailable = useContext(UpdateContext).available;
  const [silent, announceOffline] = useAnnouncer();
  const lock: WriteLock = {
    readOnly: connection.readOnly,
    describedBy: 'offline-status',
    block(event) {
      if (!connection.readOnly) return false;
      event?.preventDefault();
      announceOffline();
      return true;
    },
  };
  const readOnlyNow = useRef(lock.readOnly);
  readOnlyNow.current = lock.readOnly;
  const [unconfirmedDeletes, setUnconfirmedDeletes] = useState<UnconfirmedDelete[]>([]);
  const toastHeight = useHeightVariable('--toast-h');
  const toastRef = useCallback((element: HTMLDivElement | null) => {
    toastElement.current = element;
    toastHeight(element);
  }, [toastHeight]);
  const navigate = useNavigate();
  const lastPage = useRef<string>(null);
  const inventoryFilter = useRef<'all' | Location>('all');
  const [capture, setCapture] = useState(false);
  const [recognitionStatus, setRecognitionStatus] = useState<Availability>({});
  useEffect(() => setRecognitionStatus({}), [lists.scope.householdId, lists.owner?.userId, lists.refused]);
  const [sheet, setSheet] = useState<SheetRequest | null>(null);
  const [useItem, setUseItem] = useState<{ item: FoodItem; trigger: HTMLElement | null } | null>(null);
  const [transfer, setTransfer] = useState<TransferRequest | null>(null);
  const [transferHidden, setTransferHidden] = useState<string[]>([]);
  const [unresolvedTransfer, setUnresolvedTransfer] = useState<UnresolvedTransfer | null>(null);
  const [transferSyncing, setTransferSyncing] = useState<TransferSyncing[]>([]);
  const addGuard = useAddGuard(lists);
  const resyncTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const useReturnFocus = useRef<HTMLElement | null>(null);
  const [hiddenDeletes, setHiddenDeletes] = useState<string[]>([]);
  const [conflictFoodId, setConflictFoodId] = useState<string | null>(null);
  const [foodMenuOpen, setFoodMenuOpen] = useState(false);
  const pendingDelete = useRef<PendingDelete | null>(null);
  const toastHovered = useRef(false);
  const toastFocused = useRef(false);
  const toastElement = useRef<HTMLDivElement>(null);
  const undoDeleteButton = useRef<HTMLButtonElement>(null);
  const householdScope = lists.scope.householdId || lists.scope.code;
  const householdRef = useRef(householdScope);
  const sheetOpen = useRef(false);
  const panel = sheet !== null || useItem !== null || transfer !== null;
  sheetOpen.current = panel;
  const sheetEntry = useRef<string | null>(null);
  const closing = useRef(false);
  /** Runs once the closed panel's history entry is gone (one navigation at a time). */
  const afterClose = useRef<(() => void) | null>(null);
  /** The panel's trigger may be gone when it closes (the last bought items moved): focus goes to the page heading. */
  const headingFallback = useRef(false);
  // Nothing to keep until an open panel sets its own (`Boolean()` is false).
  const guard = useRef<() => boolean>(Boolean);
  const moreOpen = useRef(false);
  const returnFocus = useRef<HTMLElement | null>(null);
  const listsNow = useRef(lists);
  listsNow.current = lists;
  const queue = useAddQueue(() => listsNow.current.inventory, announce);

  /** Added food reports into the open panel; once the panel is closed it reports in a toast. */
  function announce({ item, status }: QueuedFood) {
    if (sheetOpen.current) return;
    lists.setToast(status === 'added' ? { message: `已加入 ${item.name}` } : {
      message: `「${item.name}」沒有加入`,
      link: <button type="button" className="toast-action" onClick={() => openAdd(null)}>開啟</button>,
    });
  }

  const sameAddress = { pathname, search: here.search, hash: here.hash };
  /**
   * Where <dialog> is not modal, a panel can be opened over another one; the new panel replaces it.
   * Replacing the add panel or the transfer panel throws its work away, so it asks first, exactly as closing it would (§5.5).
   */
  function keepsCurrentPanel(next: PanelKind) {
    if (closing.current) return true;
    if (capture || transfer !== null) return guard.current();
    return sheet?.mode === 'add' && next !== 'add' && guard.current();
  }
  function openSheet(request: SheetRequest) {
    if (keepsCurrentPanel(request.mode)) return;
    setCapture(false);
    setTransfer(null);
    headingFallback.current = false;
    returnFocus.current = request.trigger;
    if (request.mode === 'add') queue.forgetAdded();
    setSheet(request);
    // The replaced use panel must not pull focus back to its own trigger.
    useReturnFocus.current = null;
    setUseItem(null);
    // A panel opened over another one takes over its history entry, so one back press closes it.
    navigate(sameAddress, { replace: sheetEntry.current !== null, state: { sheet: request.mode } });
  }
  function openAdd(trigger: HTMLElement | null = null, name?: string) {
    const filter = inventoryFilter.current;
    openSheet({ mode: 'add', name, trigger, location: onPage(pathname, '/inventory') && filter !== 'all' ? filter : 'fridge' });
  }
  const openEdit = (item: FoodItem, trigger: HTMLElement | null) => openSheet({ mode: 'edit', item, trigger });
  function openUse(item: FoodItem, trigger: HTMLElement | null) {
    if (keepsCurrentPanel('use')) return;
    setCapture(false);
    setTransfer(null);
    useReturnFocus.current = trigger;
    setUseItem({ item, trigger });
    // The replaced add or edit panel must not pull focus back to its own trigger.
    returnFocus.current = null;
    setSheet(null);
    navigate(sameAddress, { replace: sheetEntry.current !== null, state: { sheet: 'use' } });
  }
  function openTransfer(items: ShoppingItem[], trigger: HTMLElement | null) {
    if (keepsCurrentPanel('transfer')) return;
    returnFocus.current = trigger;
    setCapture(false);
    headingFallback.current = true;
    useReturnFocus.current = null;
    setSheet(null);
    setUseItem(null);
    // The entry only exists with a household (§D10).
    setTransfer({ key: crypto.randomUUID(), householdId: lists.scope.householdId!, householdName, items: items.slice(0, MAX_TRANSFER) });
    navigate(sameAddress, { replace: sheetEntry.current !== null, state: { sheet: 'transfer' } });
  }
  /** The inventory page, with focus on its heading; the closed panel's trigger does not take focus back. */
  function showInventory() {
    returnFocus.current = null;
    navigate('/inventory');
    requestAnimationFrame(() => document.querySelector<HTMLElement>('main h1')?.focus());
  }
  /**
   * §3.9.5 point 6: reads both lists 5, 15 and 30 s after a success while older batches are unresolved. The reads use
   * the tokens of the household the batch went to, so they never touch another one; switching households cancels them.
   */
  function resyncSoon(tokens: { shopping: ListToken; inventory: ListToken }) {
    for (const delay of [5000, 15_000, 30_000]) resyncTimers.current.push(setTimeout(() => {
      const { shopping, inventory } = listsNow.current;
      void shopping.syncLatest(tokens.shopping);
      void inventory.syncLatest(tokens.inventory);
    }, delay));
  }
  function focusFoodAction(id: string | null) {
    requestAnimationFrame(() => {
      const row = id ? [...document.querySelectorAll<HTMLElement>('[data-food-id]')].find((entry) => entry.dataset.foodId === id) : null;
      const action = row?.querySelector<HTMLElement>('[aria-label^="用掉 "]');
      (action ?? document.querySelector<HTMLElement>('#inventory-search'))?.focus();
    });
  }
  function clearPendingDelete(send: boolean, focusNext = false) {
    const pending = pendingDelete.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingDelete.current = null;
    if (send) {
      // Once the deletion is on its way to the server, its undo could only pretend to restore the food.
      listsNow.current.setToast((toast) => toast?.deleteId === pending.item.id ? null : toast);
      const currentScope = listsNow.current.scope;
      const changedHousehold = currentScope.householdId !== pending.scope.householdId || currentScope.code !== pending.scope.code;
      // The food stays hidden until the server answers (§2.4).
      const reveal = () => setHiddenDeletes((hidden) => hidden.filter((id) => id !== pending.item.id));
      if (changedHousehold) {
        void appFetch(`/api/${pending.scope.householdId ? `households/${pending.scope.householdId}/` : ''}inventory/item?id=${encodeURIComponent(pending.item.id)}${pending.item.version === undefined ? '' : `&version=${pending.item.version}`}`, {
          method: 'DELETE', ...(pending.scope.code ? { headers: { 'x-household-code': pending.scope.code } } : {}),
        }).then((response) => {
          if (response.status === 409) throw new ListConflict();
          if (!response.ok) throw new ListRequestError(response.status, `伺服器錯誤 ${response.status}`);
          reveal();
          const activeScope = listsNow.current.scope;
          if (activeScope.householdId === pending.scope.householdId && activeScope.code === pending.scope.code) {
            void listsNow.current.inventory.reload();
          }
        }).catch((error: unknown) => {
          reveal();
          if (isNetworkError(error)) listsNow.current.setToast({ message: `無法確認「${pending.item.name}」是否已刪除，請稍後到原本的家庭確認`, duration: 5000 });
          else if (error instanceof ListConflict) listsNow.current.setConflict(`「${pending.item.name}」被家人改過，所以沒有刪除。`);
          else listsNow.current.setError('沒有刪除成功，請再試一次。');
        });
      } else void listsNow.current.inventory.update((current) => current.filter((item) => item.id !== pending.item.id), { wait: true, silent: true, ownConflict: true }).then((outcome) => {
        reveal();
        if (focusNext && outcome === 'saved') focusFoodAction(pending.nextId);
        if (outcome === 'failed') listsNow.current.setError('沒有刪除成功，請再試一次。');
        if (outcome === 'unreachable') {
          // The server may or may not have deleted it: show it again, marked, and settle it after the next sync.
          setUnconfirmedDeletes((entries) => [...entries, { id: pending.item.id, name: pending.item.name }]);
          listsNow.current.setToast({ message: `無法確認「${pending.item.name}」是否已刪除，連線後會重新整理清單`, duration: 5000 });
        }
        if (outcome === 'conflict') {
          if (!listsNow.current.inventory.current().some((item) => item.id === pending.item.id)) listsNow.current.setToast({ message: `「${pending.item.name}」已經被家人刪除了` });
          else { listsNow.current.setConflict(`「${pending.item.name}」被家人改過，所以沒有刪除。`); setConflictFoodId(pending.item.id); }
        }
      });
    }
  }
  /** A deletion whose countdown ends offline is not sent; the food comes back where it was (§2.4). */
  function abandonPendingDelete() {
    const pending = pendingDelete.current;
    if (!pending) return;
    clearPendingDelete(false);
    setHiddenDeletes((hidden) => hidden.filter((id) => id !== pending.item.id));
    listsNow.current.setToast({ message: `目前離線，「${pending.item.name}」沒有刪除` });
  }
  function pausePendingDelete() {
    const pending = pendingDelete.current;
    if (!pending || pending.startedAt === 0) return;
    pending.remaining = Math.max(0, pending.remaining - (Date.now() - pending.startedAt));
    clearTimeout(pending.timer);
    pending.startedAt = 0;
  }
  /** Sends the pending deletion when its remaining time runs out; a replaced or cleared deletion has already cleared this timer. */
  function startPendingDeleteTimer(pending: PendingDelete) {
    pending.startedAt = Date.now();
    pending.timer = setTimeout(() => {
      if (readOnlyNow.current) abandonPendingDelete();
      else clearPendingDelete(true, true);
    }, pending.remaining);
  }
  function resumePendingDelete() {
    const pending = pendingDelete.current;
    if (!pending || pending.startedAt !== 0) return;
    startPendingDeleteTimer(pending);
  }
  function syncToastInteraction() {
    const pause = toastHovered.current || toastFocused.current;
    lists.setToast((toast) => toast ? { ...toast, pause } : toast);
    if (pause) pausePendingDelete(); else resumePendingDelete();
  }
  useEffect(() => {
    // The toast region is always rendered, so it exists once effects run.
    const toastNode = toastElement.current!;
    function reconcileFocus() {
      if (toastFocused.current && !toastNode.contains(document.activeElement)) {
        toastFocused.current = false;
        syncToastInteraction();
      }
    }
    const observer = new MutationObserver(() => {
      // Removing a focused descendant does not reliably dispatch blur.
      reconcileFocus();
    });
    observer.observe(toastNode, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [lists.toast?.message]);
  function deleteFood(item: FoodItem, focusUndo = true) {
    if (pendingDelete.current) clearPendingDelete(true);
    setHiddenDeletes((hidden) => [...hidden, item.id]);
    const rows = lists.inventory.current().filter((entry) => entry.status !== 'consumed');
    const index = rows.findIndex((entry) => entry.id === item.id);
    const nextId = rows[index + 1]?.id ?? rows[index - 1]?.id ?? null;
    const pending: PendingDelete = { item, scope: lists.scope, nextId, startedAt: 0, remaining: 5000 };
    pendingDelete.current = pending;
    startPendingDeleteTimer(pending);
    lists.setToast({ message: `已刪除 ${item.name}`, duration: 5000, deleteId: item.id, link: <button ref={undoDeleteButton} type="button" className="toast-action" onClick={() => {
      if (pendingDelete.current?.item.id === item.id) clearPendingDelete(false);
      setHiddenDeletes((hidden) => hidden.filter((id) => id !== item.id));
      lists.setToast({ message: `已復原 ${item.name}` });
      focusFoodAction(item.id);
    }}>復原</button> });
    if (focusUndo) requestAnimationFrame(() => undoDeleteButton.current?.focus());
  }
  async function useFood(item: FoodItem, quantity?: number): Promise<SaveOutcome> {
    if (pendingDelete.current) clearPendingDelete(true);
    // Read the food from the list the save is computed from, so a family deletion seen by polling is not reported as used.
    let original = undefined as FoodItem | undefined;
    const outcome = await lists.inventory.update((current) => {
      original = current.find((entry) => entry.id === item.id);
      return current.map((entry) => entry.id === item.id
        ? quantity === undefined ? { ...entry, status: 'consumed' as const } : { ...entry, quantity }
        : entry);
    }, { wait: true, silent: true, ownConflict: true });
    if (outcome === 'saved') {
      if (!original) {
        lists.setToast({ message: `「${item.name}」已經被家人刪除了` });
        return 'conflict';
      }
      const before = original;
      lists.setToast({ message: quantity === undefined ? `${item.name} 已用完` : `${item.name} 剩 ${quantity} ${item.unit}`, duration: 5000,
          link: <WriteAction onClick={() => {
            void lists.inventory.update((latest) => latest.map((entry) => entry.id === before.id
              ? { ...entry, quantity: before.quantity, status: before.status, version: entry.version } : entry), { wait: true, silent: true, ownConflict: true }).then((restored) => {
              if (restored === 'saved') { lists.setToast({ message: `已復原 ${item.name}` }); focusFoodAction(item.id); }
              else if (restored === 'conflict') {
                if (!lists.inventory.current().some((entry) => entry.id === item.id)) lists.setToast({ message: `「${item.name}」已經被家人刪除了` });
                else { lists.setConflict(`「${item.name}」已經換成最新內容，剛剛的「用掉」沒有存。`); setConflictFoodId(item.id); }
              } else lists.setError('沒有復原成功，請再試一次。');
            });
          }}>復原</WriteAction> });
      return 'saved';
    } else if (outcome === 'conflict') {
      if (!lists.inventory.current().some((entry) => entry.id === item.id)) lists.setToast({ message: `「${item.name}」已經被家人刪除了` });
      else { lists.setConflict(`「${item.name}」已經換成最新內容，剛剛的「用掉」沒有存。`); setConflictFoodId(item.id); }
    } else if (outcome === 'failed' || outcome === 'unreachable') lists.setError('沒有儲存成功，請再試一次。');
    return outcome;
  }
  useEffect(() => {
    if (householdRef.current === householdScope) return;
    if (readOnlyNow.current) abandonPendingDelete();
    else clearPendingDelete(true);
    householdRef.current = householdScope;
    setUnconfirmedDeletes([]);
    setTransferHidden([]);
    setTransferSyncing([]);
    resyncTimers.current.forEach(clearTimeout);
    resyncTimers.current = [];
    // An open transfer panel tells about its own batches as it closes (§3.9.10).
    if (unresolvedTransfer && !transfer) lists.setToast({ message: `無法確認「${unresolvedTransfer.householdName}」剛才的轉入是否完成，請回到該家庭查看庫存` });
    setUnresolvedTransfer(null);
  }, [householdScope]);
  // Moved items stay hidden only until the shopping list no longer has them.
  useEffect(() => {
    if (!transferHidden.length) return;
    const ids = new Set(lists.shopping.entries.map((item) => item.id));
    if (transferHidden.some((id) => !ids.has(id))) setTransferHidden((hidden) => hidden.filter((id) => ids.has(id)));
  }, [lists.shopping.entries, transferHidden]);
  // With the panel closed, every shopping list read settles the batches none of whose items is left (§3.9.5 point 6).
  useEffect(() => {
    if (!unresolvedTransfer || transfer) return;
    const ids = new Set(lists.shopping.entries.map((item) => item.id));
    const attempts = unresolvedTransfer.attempts.filter((attempt) => attempt.ids.some((id) => ids.has(id)));
    if (attempts.length < unresolvedTransfer.attempts.length) setUnresolvedTransfer(attempts.length ? { ...unresolvedTransfer, attempts } : null);
  }, [lists.shopping.fetchedAt, transfer]);
  // Once the lists are up to date again, every unanswered deletion is settled by what the server still has (§2.4).
  useEffect(() => {
    if (connection.status !== 'done' || !unconfirmedDeletes.length) return;
    const [only] = unconfirmedDeletes;
    const kept = lists.inventory.current().some((item) => item.id === only.id);
    lists.setToast({ message: unconfirmedDeletes.length > 1 ? '已重新整理清單，請確認剛才的刪除結果'
      : kept ? `「${only.name}」沒有刪除，需要的話請再刪除一次` : `「${only.name}」已刪除` });
    setUnconfirmedDeletes([]);
  }, [connection.status]);
  useEffect(() => {
    const abandon = () => clearPendingDelete(false);
    window.addEventListener('pagehide', abandon);
    return () => {
      window.removeEventListener('pagehide', abandon);
      clearPendingDelete(false);
      resyncTimers.current.forEach(clearTimeout);
    };
  }, []);
  /**
   * Leaves the open panel's history entry; the location effect below then closes the panel and runs `then`.
   * One step back per panel: closes asked for before that step lands (a second press, a sync finishing) are ignored.
   */
  function closeSheetEntry(then?: () => void) {
    if (closing.current) return;
    closing.current = true;
    afterClose.current = then ?? null;
    navigate(-1);
  }

  // The open panel owns one history entry, so the phone's back button closes the panel before leaving the page.
  useEffect(() => {
    const marked = Boolean((here.state as { sheet?: string } | null)?.sheet);
    if (panel && marked) sheetEntry.current = here.key;
    else if (marked) navigate(sameAddress, { replace: true, state: null });
    else if (panel && sheetEntry.current) {
      sheetEntry.current = null;
      // Only the add, edit or transfer panel can hold the back press; a use panel on its own always closes.
      const ask = !closing.current && (sheet !== null || transfer !== null) && guard.current();
      closing.current = false;
      if (ask) {
        // Keep the back guard armed immediately; a second pop can arrive before the pushed entry renders.
        sheetEntry.current = 'pending';
        navigate(sameAddress, { state: { sheet: transfer ? 'transfer' : sheet!.mode } });
      }
      else {
        setSheet(null); setUseItem(null); setTransfer(null); setCapture(false);
        const then = afterClose.current;
        afterClose.current = null;
        then?.();
      }
    }
  }, [here.key]);
  useEffect(() => {
    if (sheet || transfer || !returnFocus.current) return;
    if (returnFocus.current.isConnected) returnFocus.current.focus();
    else if (headingFallback.current) document.querySelector<HTMLElement>('main h1')?.focus();
    returnFocus.current = null;
  }, [sheet, transfer]);
  useEffect(() => {
    if (useItem || !useReturnFocus.current) return;
    const target = useReturnFocus.current;
    requestAnimationFrame(() => { if (target.isConnected) target.focus(); });
    useReturnFocus.current = null;
  }, [useItem]);

  const app = { lists, unset, lastPage, openAdd, openEdit, inventoryFilter, openUse, deleteFood,
    hiddenDeleteIds: hiddenDeletes, unconfirmedDeleteIds: unconfirmedDeletes.map((entry) => entry.id),
    conflictFoodId, clearFoodConflict: () => { setConflictFoodId(null); lists.setConflict(null); }, setFoodMenuOpen,
    openTransfer, transferHiddenIds: transferHidden, transferSyncing, addGuard,
    unresolvedTransferIds: unresolvedTransfer && unresolvedTransfer.householdId === lists.scope.householdId ? Array.from(unsureIdsOf(unresolvedTransfer.attempts)) : [] };
  const transferHost: TransferHost = {
    lists, guard, closing, close: closeSheetEntry, unresolved: unresolvedTransfer, showInventory, resyncSoon,
    setAttempts: (attempts: Attempt[]) => setUnresolvedTransfer(attempts.length && transfer
      ? { householdId: transfer.householdId, householdName: transfer.householdName, attempts } : null),
    hideShopping: (ids) => setTransferHidden((hidden) => [...new Set([...hidden, ...ids])]),
    startSyncing: (entry) => setTransferSyncing((entries) => [...entries, entry]),
    endSyncing: (batch) => setTransferSyncing((entries) => entries.filter((entry) => entry.batch !== batch)),
  };
  const fab = lists.ready && lists.inventory.ready && (onPage(pathname, '/today') || onPage(pathname, '/inventory'));
  // §1.5: the household page and a list page without any copy to show explain being offline themselves.
  const pageList = onPage(pathname, '/shopping') ? lists.shopping : lists.inventory;
  const offlineBar = !onPage(pathname, '/household') && !pageList.unreachable;
  // Classes rather than :has(), which the stylesheet does not use: the "+" and the inventory tools make room for these.
  const shellState = (lists.toast ? ' toast-visible' : '') + (offlineBar && connection.status !== 'online' ? ' offline-visible' : '')
    + (updateAvailable ? ' update-visible' : '');

  return <OfflineContext.Provider value={lock}><div className={`shell${shellState}`}>
    <a className="skip-link" href="#main">跳到主要內容</a>
    <header className="topbar"><Link className="household-chip" to="/household">{icons.household}{householdName}</Link></header>
    <main id="main" className={fab ? 'main has-fab' : 'main'}>
      {offlineBar && <OfflineBar connection={connection} updatedAt={lists.updatedAt} silent={silent} />}
      {notice}
      <Routes>
        <Route path="/today" element={<TodayPage app={app} />} />
        <Route path="/inventory" element={<InventoryPage app={app} />} />
        <Route path="/shopping" element={<ShoppingPage app={app} />} />
        <Route path="/household" element={<>
          <PageHeader app={app} title="家庭" sub="成員、邀請與通知設定" />
          <div className="narrow">{household}</div>
        </>} />
        <Route path="*" element={<Redirect />} />
      </Routes>
    </main>
    {fab && <button type="button" className="fab" aria-label="加入食材" hidden={sheet !== null || foodMenuOpen} {...lockProps(lock)}
      onClick={(event) => {
        if (lock.block(event)) return;
        openAdd(event.currentTarget);
      }}>{icons.plus}</button>}
    {capture && <CaptureSheet householdName={householdName} host={{ lists, guard, close: closeSheetEntry, showInventory }}
      status={recognitionStatus} cache={setRecognitionStatus} manual={() => setCapture(false)} />}
    {sheet && !capture && <FoodSheet capture={() => {
      setSheet({ mode: 'add', trigger: returnFocus.current, location: 'fridge' });
      setCapture(true);
    }} status={recognitionStatus} key={sheet.mode === 'edit' ? `edit:${sheet.item.id}` : 'add'} request={sheet} lists={lists} queue={queue}
      moreOpen={moreOpen} guard={guard} close={() => closeSheetEntry()} />}
    {useItem && <UseFoodSheet item={useItem.item} close={() => closeSheetEntry()} submit={(quantity) => useFood(useItem.item, quantity)} />}
    {transfer && <TransferSheet key={transfer.key} request={transfer} host={transferHost} />}
    <aside className="sidebar">
      <p className="brand">鮮日子</p>
      <nav className="tabbar" aria-label="主要導覽">
        {tabs.map((tab) => <NavLink key={tab.to} to={tab.to} className="tab">
          <span className="tab-icon">{tab.icon}</span><span>{tab.label}</span>
        </NavLink>)}
      </nav>
      <p className="side-foot"><strong>{householdName}</strong>{email}</p>
    </aside>
    <UpdatePrompt />
    <div ref={toastRef} className="toast" role="status" onMouseEnter={() => {
      toastHovered.current = true;
      syncToastInteraction();
    }} onMouseLeave={() => {
      toastHovered.current = false;
      syncToastInteraction();
    }} onFocus={() => {
      toastFocused.current = true;
      syncToastInteraction();
    }} onBlur={(event) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
      toastFocused.current = false;
      syncToastInteraction();
    }}>{lists.toast && <><span>{lists.toast.message}</span>{lists.toast.link}</>}</div>
    {lists.conflict !== null && <Banner className="banner conflict-notice" title={conflictFoodId ? '家人剛更新了這筆，請重新確認' : '儲存衝突'} text={lists.conflict}>
      <button type="button" className="btn danger" aria-label="關閉儲存衝突提示" onClick={() => { lists.setConflict(null); setConflictFoodId(null); }}>關閉</button>
    </Banner>}
    <ScrollRestoration />
  </div></OfflineContext.Provider>;
}
