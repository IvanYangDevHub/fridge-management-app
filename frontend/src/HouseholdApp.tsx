import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode, type RefObject } from 'react';
import { Link, useBlocker } from 'react-router';
import { FoodAvatar } from './FoodAvatar';
import { DISCARD_PROMPT, HouseholdNameEditor, ProfileEditor, readBack, saveJson, type ProfileBase, type SaveResult } from './HouseholdEditors';
import HouseholdInvitations from './HouseholdInvitations';
import HouseholdMembership, { useFocusLater, type EditorKind, type HouseholdPage, type Member, type RosterState } from './HouseholdMembership';
import HouseholdLineBinding from './HouseholdLineBinding';
import HouseholdMcpTokens from './HouseholdMcpTokens';
import HouseholdOAuthGrants from './HouseholdOAuthGrants';
import { createOperationLock, HouseholdScopeContext, type Draft, type HouseholdScope, type Release } from './householdScope';
import { currentFetch, forRun, isNetworkError, NETWORK_ERROR_EVENT } from './network';
import { OfflineRetry } from './offline';
import { clearListCaches, clearOfflineData, readOfflineHint, writeOfflineHint } from './offlineData';
import { HOUSEHOLD_NAME, isAvatarId, isDisplayName, isHouseholdName, isRole, textError, utf16Room, type AvatarId } from './profile';
import { onPage, Shell, useLists } from './Shell';
import { Banner, Empty, icons, Section, Skeleton } from './ui';
import { LeaveContext } from './UpdatePrompt';

type DraftKind = 'editor' | 'create' | Draft['section'];
type Household = { id: string; name: string; role: 'owner' | 'member' };
/** A household as the backend must answer it: an id, a name it would keep and a role (§家庭摘要 4). */
const isHousehold = (value: unknown): value is Household => typeof value === 'object' && value !== null
  && typeof (value as Household).id === 'string' && (value as Household).id !== ''
  && isHouseholdName((value as Household).name) && isRole((value as Household).role);
/** A household list that can be applied: an array of valid households, each listed once. */
const isSummary = (value: unknown): value is Household[] => Array.isArray(value) && value.every(isHousehold)
  && new Set(value.map((household) => household.id)).size === value.length;

/**
 * Focus is in an editor a permission check keeps open (the global profile, a household being created) and that is still
 * on the page: not on the progress, a control that went, or the body.
 */
const inKeptEditor = () => document.activeElement!.closest('.account form, .create-form') !== null;

/** The account's global profile as AuthApp knows it (§登入與個人資料就緒條件). */
export type AccountProfile = {
  displayName?: string;
  avatarId?: string;
  /** `pending`: the name or portrait is still being read after signing in; `failed`: that read failed. */
  status: 'ready' | 'pending' | 'failed';
  retry: () => void;
  save: (profile: { displayName: string; avatarId: AvatarId }) => Promise<SaveResult>;
};

/** What AuthApp asks the household page before claiming, joining, signing out or deleting the account. */
export type HouseholdGuard = {
  /**
   * Every draft the step would lose (every section's included) is discarded, asking once; false when the family keeps
   * them or something holds the page's operation lock.
   */
  leave: () => boolean;
  /** The household list is read, verified and current (online, not being read again or checked). */
  ready: () => boolean;
  /** Takes the page's operation lock for AuthApp's own step; null when something else holds it. */
  take: () => Release | null;
};

/** What Shell notices may know about the household page right now. */
export type NoticeState = {
  /** The household list is verified and current; private notices and invitations show only then. */
  ready: boolean;
  /** The open household while `ready`. */
  householdId?: string;
};

const PERMISSION_CHANGED = '權限已變更，請重新載入家庭。';

/** A household list read never hangs on "正在載入家庭…": after this long it fails, shows the banner and can be retried. */
export const SUMMARY_TIMEOUT = 15_000;

/** Households whose permissions are unresolved, and how to change them (one account's, kept across remounts). */
export type Unresolved = {
  ids: ReadonlySet<string>;
  update: (change: (current: ReadonlySet<string>) => ReadonlySet<string>) => void;
};

/** Phase-two app shell for a signed-in account and its households. */
export default function HouseholdApp({ preferredHouseholdId, email, notice, account, legacy, userId, offlineHousehold, startOffline = false, revalidate,
  guard, authBusy = false, onOffline, onWriting, onLeftHousehold, unresolved, onPreferredUsed, focusOnMount = false }: {
  /** A household just joined: the first household list read opens it once (§家庭摘要 4). */
  preferredHouseholdId: string; email?: string;
  /** Claiming an old household; `ready` while the household list is verified and current, as claiming needs. */
  legacy?: false | ((ready: boolean) => ReactNode);
  /** The first household list read has used `preferredHouseholdId`: a later mount (claiming, joining again) must not. */
  onPreferredUsed?: () => void;
  /**
   * A claim or join mounted this instance (§版本變更後): its first household list read moves focus to the switcher, the
   * household name to create or the retry, or on another page to its heading. Read once, when the page mounts.
   */
  focusOnMount?: boolean;
  /** Shell notices; not `ready` while the household list is not current (offline, loading or failed). */
  notice?: (state: NoticeState) => ReactNode;
  /**
   * The account card: the global profile and AuthApp's sign-out and deletion controls, drawn usable only while the
   * household list is verified and current (`ready`).
   */
  account?: { profile: AccountProfile; actions: (ready: boolean) => ReactNode };
  /** The signed-in account: its lists are cached for opening offline, and the offline hint follows the open household. */
  userId?: string;
  /** The household in the offline hint: the lists use it while the household list cannot be read (§3.2, §3.3). */
  offlineHousehold?: { id: string; name: string };
  /** Opened offline from the offline hint (§3.3): the household list is only requested once the connection returns. */
  startOffline?: boolean;
  /** Checks the session again first when the connection returns to an app opened offline. */
  revalidate?: (live: () => boolean) => Promise<boolean>;
  /** Filled in while this page is mounted, for AuthApp's own writes. */
  guard?: RefObject<HouseholdGuard | null>;
  /** AuthApp is claiming, joining, signing out or deleting the account: household writes wait. */
  authBusy?: boolean;
  /** The household page went offline: private notices that may name a household are cleared. */
  onOffline?: () => void;
  /** Something takes or gives back the page's operation lock: AuthApp's claim, join, sign-out and deletion wait meanwhile. */
  onWriting?: (writing: boolean) => void;
  /**
   * The household open before is no longer the one open as it was: another one, none, or the same one with another
   * role (switching, leaving, deleting, a transfer). Notices and confirmations bound to it go (§Shell 家庭邀請).
   */
  onLeftHousehold?: () => void;
  /**
   * The signed-in account's households whose permissions are still unresolved (§403), kept by AuthApp so reading the
   * households again after claiming or joining (which remounts this page) does not trust them again. Without it the
   * page keeps them itself.
   */
  unresolved?: Unresolved;
}) {
  const [households, setHouseholds] = useState<Household[]>([]);
  const [selectedId, setSelectedId] = useState('');
  /** The household list has been read in this run of the app. */
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(!startOffline);
  const [loadFailed, setLoadFailed] = useState(false);
  /**
   * The household list is read again only to check this account's permissions (§強制失效): the open household's
   * controls wait behind a skeleton while the account card and a household being created stay as they are.
   */
  const [checking, setChecking] = useState(false);
  /** Since the last time offline the household list has not been read again, so the household page stays closed (§3.2). */
  const [stale, setStaleState] = useState(startOffline);
  /**
   * The same, known at once: a request that cannot reach the server marks it before React renders again, so a list
   * read that happens to succeed right after cannot reopen the page without reading the household list (§3.2).
   */
  const staleNow = useRef(startOffline);
  function setStale(value: boolean) {
    staleNow.current = value;
    setStaleState(value);
  }
  /** The household list could not be reached before it was ever read: the lists use the hinted household. */
  const [useHint, setUseHint] = useState(startOffline);
  const [attempt, setAttempt] = useState(0);
  const [oauthReload, setOauthReload] = useState(0);
  const [tokenRevision, setTokenRevision] = useState<Record<string, number>>({});
  const [mcpReload, setMcpReload] = useState(0);
  const [name, setName] = useState('');
  const [createError, setCreateError] = useState('');
  /** One editor at a time (§由上往下): creating, renaming, the role label or the profile. */
  const [editing, setEditing] = useState<EditorKind | null>(null);
  const editingNow = useRef(editing);
  editingNow.current = editing;
  const [success, setSuccess] = useState<HouseholdPage['success']>(null);
  /** Bumped once AuthApp's own step (or an update) is agreed to lose the page's drafts: open confirmations go too. */
  const [dismissed, setDismissed] = useState(0);
  const [permission, setPermission] = useState('');
  /**
   * Every household whose permissions are still unresolved after its roster kept contradicting them (§403): its owner
   * controls stay away until a roster of that household agrees, and the family can ask for another check. One per
   * household, so another household found unresolved meanwhile does not make this one trusted again.
   */
  const [ownSuspects, setOwnSuspects] = useState<ReadonlySet<string>>(() => new Set());
  const suspects = unresolved?.ids ?? ownSuspects;
  const setSuspects = unresolved?.update ?? setOwnSuspects;
  /** The same, known at once: a household found unresolved stops its writes before React renders again. */
  const suspectsNow = useRef(suspects);
  suspectsNow.current = suspects;
  /** The one operation lock for this page, shared with every section and with AuthApp (§互斥). */
  const [lock] = useState(createOperationLock);
  const lockState = useSyncExternalStore(lock.subscribe, lock.state);
  const writing = lockState !== 'free';
  const [roster, setRoster] = useState<{ state: RosterState; mine?: Member }>({ state: 'loading' });
  /** Bumped when a member write lands after its roster left with the household page: the roster now shown is read again. */
  const [membersReread, setMembersReread] = useState(0);
  /** The lock held by this page's own write (creating, a #64 PUT, a member write). */
  const ownWrite = useRef<{ release: Release; editor: boolean } | null>(null);
  const dirty = useRef(false);
  // Keep the last control per draft in edit order. A newer edit may survive the proposed action.
  const fields = useRef(new Map<DraftKind, HTMLElement>());
  function remember(kind: DraftKind, field: HTMLElement) {
    fields.current.delete(kind);
    fields.current.set(kind, field);
  }
  const onEdit = (field: HTMLElement) => remember('editor', field);
  const nameNow = useRef(name);
  nameNow.current = name;
  const focusLater = useFocusLater();
  const byId = (id: string) => () => document.getElementById(id);

  // The page goes with the account (AuthApp keys it by user): a save answered after that belongs to nobody here, and a
  // household list read still in flight is aborted.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      summaryAbort.current?.abort();
    };
  }, []);

  /** Bumped by every write that changes the household list here, so an older read of it cannot undo the write. */
  const summaryRevision = useRef(0);
  const consumedPreferred = useRef(false);
  /** Applies a write to the household list. */
  /** Counts the household lists applied as read: a write answered after one may predate what it shows. */
  const listRead = useRef(0);
  function changeHouseholds(update: (current: Household[]) => Household[]) {
    summaryRevision.current++;
    setHouseholds(update);
  }

  /** Numbers every household list read: only the latest one may apply, fail, unlock or tell the app anything. */
  const summaryRequest = useRef(0);
  /**
   * Bumped by every lost connection (an offline event, a request that never reached the server) before the read in
   * flight is aborted: a read begun on the connection that dropped may then neither apply, fail nor unlock anything.
   */
  const disconnects = useRef(0);
  /**
   * The family asked for the household list (a reload, a retry, a permission check), or a claim or join mounted this
   * page: the read that settles next moves focus to what replaced the progress (§家庭摘要 4, §版本變更後).
   */
  const focusRead = useRef(focusOnMount);
  const summaryLatest = useRef<Promise<boolean> | null>(null);
  const summaryAbort = useRef<AbortController | null>(null);

  /**
   * Reads the household list, replacing (and aborting) any read still in flight. Resolves to true only once the list is
   * read and verified; a read replaced meanwhile resolves as the newer one does, so a reconnect waiting on an older
   * read never counts as done before the list is. A server error, or a list that is not valid, shows the "無法載入家庭"
   * banner and leaves the page unverified, as does no answer within SUMMARY_TIMEOUT while still online. `valid()` is
   * the reconnect's own lifetime: once the network drops again during it, the read says nothing.
   */
  function loadHouseholds(signal?: AbortSignal, valid: () => boolean = () => true): Promise<boolean> {
    const id = ++summaryRequest.current;
    summaryAbort.current?.abort();
    const controller = new AbortController();
    summaryAbort.current = controller;
    signal?.addEventListener('abort', () => controller.abort());
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, SUMMARY_TIMEOUT);
    const promise = readHouseholds(id, controller.signal, () => timedOut, valid);
    void promise.then(() => clearTimeout(timer));
    summaryLatest.current = promise;
    return promise;
  }

  async function readHouseholds(id: number, signal: AbortSignal, timedOut: () => boolean, valid: () => boolean): Promise<boolean> {
    const revision = summaryRevision.current;
    const connection = disconnects.current;
    /**
     * Still the latest read of a page still mounted, on the connection it began on, and neither cancelled nor gone with
     * its reconnect; one that timed out is still the latest, to fail.
     */
    // Marked as the reconnect's own (`valid`), so its network error fails that reconnect rather than ending it offline.
    const latest = forRun(valid, () => id === summaryRequest.current && mounted.current && connection === disconnects.current && valid()
      && (!signal.aborted || timedOut()));
    const replaced = async () => mounted.current && id !== summaryRequest.current ? summaryLatest.current! : false;
    try {
      const response = await currentFetch(latest, '/api/households', { signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const result: unknown = await response.json();
      if (!latest()) return await replaced();
      if (!isSummary(result)) throw new Error('invalid household list');
      // A household was created, renamed, transferred or left meanwhile: this answer may predate it, so read again.
      if (revision !== summaryRevision.current) return await loadHouseholds(undefined, valid);
      const hint = userId ? readOfflineHint() : null;
      // No longer in the hinted household: nothing of it stays on this device (§3.3).
      if (hint && !result.some((household) => household.id === hint.householdId)) clearOfflineData();
      setHouseholds(result);
      listRead.current++;
      // A household just joined opens once; after that the open household (or the one open before going offline)
      // stays open while it is still there.
      const preferred = consumedPreferred.current ? undefined : result.find((household) => household.id === preferredHouseholdId);
      consumedPreferred.current = true;
      onPreferredUsed?.();
      const initial = preferred ?? result.find((household) => household.id === listHouseholdNow.current) ?? result[0];
      setSelectedId(initial?.id ?? '');
      setLoaded(true);
      setStale(false);
      setLoadFailed(false);
      settleFocus('household-switcher');
      return true;
    } catch (error) {
      if (!latest()) return await replaced();
      if (!isNetworkError(error)) {
        // The server answered (or, still online, did not in time), so the failure banner replaces the offline guide; but
        // the list is not verified: the page stays unverified (the next reconnect reads it first) and a reconnect waiting
        // here has failed.
        setLoadFailed(true);
        staleNow.current = true;
        setStaleState(false);
        settleFocus('household-retry');
        return false;
      }
      setStale(true);
      setUseHint(true);
      return false;
    } finally {
      if (latest()) {
        setLoading(false);
        setChecking(false);
      }
    }
  }

  /**
   * The read the family asked for (or the one a claim or join remounted for) settled: focus goes where it landed, once
   * React has drawn it. On another page that is the page's heading.
   */
  function settleFocus(id: 'household-switcher' | 'household-retry') {
    if (!focusRead.current) return;
    focusRead.current = false;
    focusLater(() => !onPage(location.pathname, '/household') ? document.querySelector<HTMLElement>('main h1')
      // The family went back into an editor the check kept (the profile, a household being created) and is still there
      // once React has drawn the result: focus stays with them (§家庭摘要 4). A failure takes those editors down with
      // the page, so its banner always takes focus.
      : id === 'household-switcher' && inKeptEditor() ? null
        : document.getElementById(id) ?? document.getElementById('household-create-name'));
  }
  /** The family asked for the household list: its progress takes focus from the control that goes with the page. */
  function focusProgress() {
    focusRead.current = true;
    focusLater(byId('household-loading'));
  }

  // The household just joined changes only with a remount (joining bumps AuthApp's version), so it is not a dependency:
  // using it up (onPreferredUsed) reads nothing again.
  useEffect(() => {
    // Opened offline: the household list waits for the connection to return.
    if (startOffline && attempt === 0) return;
    const controller = new AbortController();
    void loadHouseholds(controller.signal);
    return () => controller.abort();
  }, [attempt]);

  /** Every section's unsaved input (an invitation e-mail, a token name), registered by each section instance. */
  const drafts = useRef(new Set<Draft>());
  const sectionDrafts = (sections = [...drafts.current]) => sections.filter((draft) => draft.dirty());
  /** The sections go (switching, reading the household list again, leaving): their drafts go with them. */
  const clearSections = () => drafts.current.forEach((draft) => draft.clear());

  /**
   * Unsaved work that the next step would throw away, asked about once for all of it; `keepCreate` when the household
   * name being created stays, `sections` when the sections' drafts go too, `keepEditor` when the open editor stays.
   * Asking clears nothing: the caller does, once it is agreed.
   */
  function confirmDiscard(keepCreate: boolean, sections: Draft[], keepEditor: boolean) {
    const lost = sectionDrafts(sections);
    const loseEditor = !keepEditor && dirty.current;
    const loseCreate = !keepCreate && !!nameNow.current.trim();
    if (!loseEditor && !loseCreate && !lost.length) return true;
    if (window.confirm(DISCARD_PROMPT)) return true;
    // Focus returns to the draft edited last that would be lost. A disabled one (a token name once the list is full, an
    // editor while a token is generated) cannot take it: the next one does, or else the heading of its card.
    let fallback: HTMLElement | null = null;
    for (const [kind, field] of [...fields.current].reverse()) {
      const affected = kind === 'editor' ? loseEditor : kind === 'create' ? loseCreate
        : lost.some((draft) => draft.field() === field);
      if (!affected || !field.isConnected) continue;
      if (!field.matches(':disabled')) {
        field.focus();
        return false;
      }
      fallback ??= field.closest('section')!.querySelector<HTMLElement>('h2[tabindex]');
    }
    fallback?.focus();
    return false;
  }
  const unlocked = () => lock.state() === 'free';
  /**
   * The open household may still be written to as its controls were drawn (§強制失效): the household list is verified
   * and current, and this household's permissions are not unresolved, known before React renders again.
   */
  const trusted = () => readyNow.current && !staleNow.current && !suspectsNow.current.has(selectedNow.current!);
  /** Only a cancellable write (an MCP token being generated) holds the page, which switching households may abort. */
  const unblocked = () => lock.state() !== 'blocking';
  /**
   * The one gate before a step that may lose drafts (§草稿的生命週期): `allowed()` is checked before asking and again
   * once the discard is agreed, since the lock may have been taken meanwhile.
   */
  function discardWhile(allowed: () => boolean, keepCreate: boolean, sections: Draft[] = [], keepEditor = false) {
    return allowed() && confirmDiscard(keepCreate, sections, keepEditor) && allowed();
  }

  /** Puts every editor away; the name being created goes too unless there is no household (its form always shows). */
  function closeEditors(clearCreate: boolean) {
    setEditing(null);
    dirty.current = false;
    fields.current.delete('editor');
    if (clearCreate) {
      fields.current.delete('create');
      setName('');
      setCreateError('');
    }
  }

  /** Bumped by going offline (or stale): a write answered after that lands, but its cleared message stays cleared. */
  const away = useRef(0);
  /** The value of `away` when the write holding the page began. */
  const writeAway = useRef(0);
  /**
   * Household writes hold the page one at a time through the operation lock; their controls are disabled meanwhile.
   * False when the lock is already held: the write is then not sent.
   */
  function setWritingNow(value: boolean, editor = false) {
    if (!value) {
      ownWrite.current?.release();
      ownWrite.current = null;
      return true;
    }
    // Every caller has already checked, at once, that the household list is verified and current (offline or stale
    // included); only the lock may still be held, by a section's write the editors' Enter can be submitted beside.
    const release = lock.take();
    if (!release) return false;
    ownWrite.current = { release, editor };
    writeAway.current = away.current;
    return true;
  }
  useEffect(() => onWriting?.(writing), [writing]);

  /**
   * The household list was already read again for a permission change that nothing has settled since: neither the
   * family (opening an editor, reading the household list), another household opening (switched to, or opened by itself)
   * nor a roster whose own row agrees with the household list.
   */
  const recheckedPermission = useRef(false);
  /**
   * A 403 or a contradiction about this account's role (§403). Only this household's drafts go (its name and the
   * role label); the global profile and a household being created belong to the account and stay open. The household
   * list is read again for every write the family sent (`write`), but for the roster's own read (`read`) only once
   * until something settles it, so a roster that keeps disagreeing never reads in a loop.
   */
  function permissionChanged(cause: 'read' | 'write'): SaveResult {
    // A write the page went offline during: its refusal lands nowhere, neither the cleared notice nor another read.
    if (cause === 'write' && writeAway.current !== away.current) return 'gone';
    closeHouseholdEditors();
    setSuccess(null);
    setPermission(PERMISSION_CHANGED);
    focusLater(byId('household-permission'));
    // Already read again and the roster still disagrees: no automatic read in a loop, and the owner controls the
    // household list still offers stay away until a roster agrees or the family asks for another check.
    if (cause === 'read' && recheckedPermission.current) {
      suspectsNow.current = new Set(suspectsNow.current).add(selectedNow.current!);
      setSuspects((current) => new Set(current).add(selectedNow.current!));
      return 'gone';
    }
    recheckedPermission.current = true;
    checkHouseholds();
    return 'gone';
  }

  /**
   * Reads the household list again behind the permission check's skeleton (§強制失效): the open household's controls, its
   * switcher and its editors wait, and nothing is written to it, until the list is read and verified.
   */
  function checkHouseholds() {
    readyNow.current = false;
    setChecking(true);
    setAttempt((value) => value + 1);
  }

  /** This household's own editors (its name, the role label) close; the profile and a household being created stay. */
  function closeHouseholdEditors() {
    if (editingNow.current === 'rename' || editingNow.current === 'role') closeEditors(false);
  }

  /** A roster of `id` agrees with the household list: a later 403 is a new change, and that household is trusted again. */
  function agreed(id: string) {
    recheckedPermission.current = false;
    setSuspects((current) => {
      if (!current.has(id)) return current;
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  }

  /**
   * The family asks to check permissions again after they stayed unresolved: the household list is read once more,
   * and a roster that still disagrees keeps the owner controls away without reading again by itself.
   */
  function recheckPermission() {
    // Neither renaming nor the role label can be open meanwhile; the profile and a household being created stay, and
    // only the sections, which go with the check, may lose a draft.
    if (!discardWhile(unlocked, true, [...drafts.current], true)) return;
    clearSections();
    recheckedPermission.current = true;
    checkHouseholds();
    focusProgress();
  }

  /** The OAuth or MCP card asked for the household list again: unsaved edits are only dropped once confirmed. */
  function reloadHouseholds() {
    if (!discardWhile(unlocked, false, [...drafts.current])) return;
    closeEditors(true);
    clearSections();
    recheckedPermission.current = false;
    readyNow.current = false;
    setLoading(true);
    setAttempt((value) => value + 1);
    setMcpReload((value) => value + 1);
    focusProgress();
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const problem = textError(name, HOUSEHOLD_NAME);
    // Permissions are being checked, or the household list is otherwise not verified and current (known before React
    // renders again): the name being created waits with the rest of the page.
    if (!summaryNow()) return;
    if (problem) {
      setCreateError(problem);
      focusLater(byId('household-create-name'));
      return;
    }
    // Without a household the form stays beside the profile editor, whose draft creating would close; with one, the
    // new household opens and every section's draft goes.
    if (!discardWhile(() => unlocked() && summaryNow(), true, [...drafts.current]) || !setWritingNow(true)) return;
    clearSections();
    setCreateError('');
    try {
      const response = await currentFetch(page.current, '/api/households', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim() }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const household: unknown = await response.json();
      if (!isHousehold(household)) throw new Error('invalid household');
      // A household list read meanwhile may already have it, read after it was created and so at least as new as this
      // answer (renamed, or transferred, since): that row stays as it is, and the household is listed once.
      changeHouseholds((current) => current.some((entry) => entry.id === household.id) ? current : [...current, household]);
      // A roster is reset by its own lifecycle (a household that changes remounts it), never by an answer here: a
      // permission check meanwhile may already show this household with its roster read.
      setSelectedId(household.id);
      closeEditors(true);
      setSuccess(null);
      focusLater(byId('household-switcher'));
    } catch {
      // Gone offline meanwhile: the cleared form does not get a failure back.
      if (writeAway.current === away.current) setCreateError('無法建立家庭，請再試一次。');
    } finally {
      setWritingNow(false);
    }
  }

  const selected = households.find((household) => household.id === selectedId) ?? households[0];
  const selectedNow = useRef(selected?.id);
  selectedNow.current = selected?.id;
  // Another household opened, by the family or by itself (the one checked is no longer listed, a household was created,
  // left, deleted or removed): what was checked for the household before says nothing about this one, whose first
  // contradiction reads the household list again.
  useEffect(() => { recheckedPermission.current = false; }, [selected?.id]);
  // Another household opened by itself, or this one with another role: an editor opened for the one before (its name,
  // the role label) goes before paint, so neither its draft nor its save reaches the household open now.
  const editedHousehold = useRef<string>(undefined);
  useLayoutEffect(() => {
    const shown = selected ? `${selected.id}:${selected.role}` : '';
    if (editedHousehold.current !== undefined && editedHousehold.current !== shown) closeHouseholdEditors();
    editedHousehold.current = shown;
  }, [selected?.id, selected?.role]);
  const restricted = Boolean(selected) && suspects.has(selected.id);
  const listHousehold = loaded ? selected : useHint ? offlineHousehold : undefined;
  const listHouseholdNow = useRef(listHousehold?.id);
  listHouseholdNow.current = listHousehold?.id;
  const lists = useLists({ householdId: listHousehold?.id, code: '' }, {
    userId, startOffline,
    async beforeSync(live) {
      // The check is bound to this reconnect: once the network drops again it says nothing, and the household list read
      // (bound to it too) is not even sent; the sync itself stops there (Shell checks live() again).
      if (revalidate && !await revalidate(live)) return false;
      // A request that could not reach the server since the check ended this reconnect: no household list is read for it.
      return live() && (!staleNow.current || loadHouseholds(undefined, live));
    },
  });
  const { connection } = lists;
  useEffect(() => {
    if (connection.status === 'offline') setStale(true);
  }, [connection.status]);
  useEffect(() => {
    // A request that cannot reach the server closes the page for good, also during a reconnect, which turns that
    // failure into "failed" rather than "offline": the page shows the guide and its retry instead of controls whose
    // writes would be refused (§3.2).
    const lost = () => {
      // The household list read on the connection that dropped says nothing any more: it is dropped first, then aborted,
      // so neither its answer nor its failure reopens the page or moves focus (§其他掛載邊界).
      disconnects.current++;
      summaryAbort.current?.abort();
      focusRead.current = false;
      setStale(true);
      setUseHint(true);
      // Nothing is being read any more: the guide (or, without a hint, "目前沒有網路") replaces the progress.
      setLoading(false);
      setChecking(false);
    };
    window.addEventListener(NETWORK_ERROR_EVENT, lost);
    window.addEventListener('offline', lost);
    return () => {
      window.removeEventListener(NETWORK_ERROR_EVENT, lost);
      window.removeEventListener('offline', lost);
    };
  }, []);

  // The offline hint follows the open household; switching households keeps no other household's lists (§3.3).
  const hintedHousehold = useRef(offlineHousehold?.id);
  useEffect(() => {
    if (!userId || !loaded) return;
    if (hintedHousehold.current !== selected?.id) clearListCaches();
    hintedHousehold.current = selected?.id;
    if (selected) writeOfflineHint(userId, selected);
    else clearOfflineData();
  }, [userId, loaded, selected?.id, selected?.name]);

  // §3.2: offline, nothing of the household page stays mounted (members, invitations, LINE codes, the account).
  const offline = connection.status === 'offline' || stale;
  // Leaving for good: unsaved drafts are dropped without asking, and notices naming a household go with them.
  useEffect(() => {
    if (!offline) return;
    away.current++;
    closeEditors(true);
    setSuccess(null);
    setPermission('');
    onOffline?.();
  }, [offline]);

  // The household list failed: the page, the account card and claiming are hidden, so every editor goes with them
  // (its draft cannot be kept on a page that is not shown, §強制失效).
  useEffect(() => {
    if (loadFailed) closeEditors(true);
  }, [loadFailed]);

  const locked = writing || authBusy;
  /** The household list is verified and current, known before React renders again (§互斥): editors open and saves go only then. */
  const summaryNow = () => readyNow.current && !staleNow.current;
  const page: HouseholdPage = {
    editing, locked, success, onEdit, dismissed,
    open(kind) {
      if (!discardWhile(() => unlocked() && summaryNow(), !selected)) return false;
      closeEditors(Boolean(selected));
      setEditing(kind);
      setSuccess(null);
      setPermission('');
      recheckedPermission.current = false;
      return true;
    },
    close: () => closeEditors(Boolean(selected)),
    saved(kind, message) {
      closeEditors(Boolean(selected));
      if (writeAway.current === away.current) setSuccess({ kind, message });
    },
    onDirty: (value) => { dirty.current = value; },
    current: () => mounted.current,
    // A household's save also needs its permissions resolved; the profile needs the household list current, as every write.
    onSaving: (saving, household) => !saving ? setWritingNow(false) : (household ? trusted() : summaryNow()) && setWritingNow(true, true),
    manage(affected) {
      const sections = [...drafts.current].filter((draft) => affected === 'all' || draft.section === affected);
      // Only while this household may still be written to, checked before asking and again once the discard is agreed.
      if (!discardWhile(() => unlocked() && trusted(), !selected, sections)) return false;
      sections.forEach((draft) => draft.clear());
      closeEditors(Boolean(selected));
      return true;
    },
    onWriting: (value) => !value ? setWritingNow(false) : trusted() && setWritingNow(true),
  };

  /** What every section inside the page borrows: the lock, the page's scope for requests and the draft registry. */
  const scope: HouseholdScope = {
    locked,
    // The household list verified, and not gone offline since (known before React renders the guide).
    ready: summaryNow,
    begin: (cancellable) => scope.ready() ? lock.take(cancellable) : null,
    current: page.current,
    register(draft) {
      drafts.current.add(draft);
      return () => {
        drafts.current.delete(draft);
        fields.current.delete(draft.section);
      };
    },
    edited: remember,
  };

  // The household open before changed (another one, none, or another role): notices bound to it go before paint.
  const shownHousehold = useRef<string>(undefined);
  useLayoutEffect(() => {
    if (!loaded) return;
    const shown = selected ? `${selected.id}:${selected.role}` : '';
    if (shownHousehold.current !== undefined && shownHousehold.current !== shown) onLeftHousehold?.();
    shownHousehold.current = shown;
  }, [loaded, selected?.id, selected?.role]);

  const hasDraft = () => dirty.current || nameNow.current.trim() !== '' || sectionDrafts().length > 0;
  /**
   * Leaving the household page, reloading for an update or AuthApp's own writes: every draft is kept unless discarded,
   * and nothing may hold the operation lock, checked again once the discard is agreed.
   */
  function leave() {
    if (!discardWhile(unlocked, false, [...drafts.current])) return false;
    closeEditors(true);
    clearSections();
    setDismissed((value) => value + 1);
    return true;
  }
  /**
   * Leaving the household page for another tab, which keeps this page mounted: like switching households, every
   * editor goes, a clean one too. Without a draft nothing is asked, and a write in flight closes its own editor; a member
   * write answered after leaving has the roster shown by then read again (onMissed).
   */
  function leavePage() {
    if (hasDraft()) return leave();
    if (!ownWrite.current?.editor) closeEditors(true);
    return true;
  }
  const summaryReady = loaded && !loading && !checking && !loadFailed && !offline;
  /** The same, known at once: a read starting (a reload, a permission check) closes it before React renders again. */
  const readyNow = useRef(summaryReady);
  readyNow.current = summaryReady;
  const ownGuard = useRef<HouseholdGuard>(null);
  const guardRef = guard ?? ownGuard;
  useLayoutEffect(() => {
    guardRef.current = { leave, ready: scope.ready, take: () => lock.take() };
  });
  useLayoutEffect(() => () => { guardRef.current = null; }, []);

  // Links, the tab bar, back and forward: leaving the household page asks before unsaved edits are lost.
  const blocker = useBlocker(({ currentLocation, nextLocation }) => onPage(currentLocation.pathname, '/household')
    && !onPage(nextLocation.pathname, '/household') && !leavePage());
  useEffect(() => {
    if (blocker.state === 'blocked') blocker.reset();
  }, [blocker.state]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (hasDraft()) event.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);

  const status = loading ? <Skeleton rows={2} label="正在載入家庭…" id="household-loading" />
    : loadFailed && <Banner className="banner" title="無法載入家庭" text="請確認網路連線後再試一次。">
      {/* Announced as unavailable while a write holds the page; the click itself is ignored then (§互斥). */}
      <button id="household-retry" type="button" className="btn danger" aria-disabled={locked} onClick={() => {
        if (lock.state() !== 'free') return;
        setLoadFailed(false);
        setLoading(true);
        focusProgress();
        // A reconnect that failed on this list reads it again itself, and only then counts as done.
        if (connection.status === 'failed') void connection.reconnect();
        else setAttempt(attempt + 1);
      }}>重試</button>
    </Banner>;

  const showedPage = useRef(false);
  const tookFocusFromPage = showedPage.current;
  showedPage.current = !offline && !loading;
  const guide = <OfflineRetry icon={icons.household} title="家庭設定需要網路連線" text="家庭設定與邀請需連線使用，為保護帳號安全不提供離線瀏覽。"
    retry={connection.reconnect} hint="可以先到「今天」「庫存」「採買」瀏覽上次的清單。" takeFocus={tookFocusFromPage} />;

  const renameHousehold = (household: Household) => (newName: string) => {
    const read = listRead.current;
    return saveJson<Household>(`/api/households/${household.id}`, { name: newName }, (saved) => {
      // Another household's row, or a name or role the backend would not answer, does not say whether this one was
      // renamed: the household list is read back first.
      if (saved.id !== household.id || !isHouseholdName(saved.name) || !isRole(saved.role)) return 'unclear';
      // A household list was read while it was saved (going offline and back, a permission check): its role may predate
      // that list's, so the list is read again rather than given a role, or permissions, it may no longer hold. Still
      // offline, the reconnect reads it anyway.
      if (listRead.current !== read) {
        // Read behind the permission check's skeleton, as a permission check is: until it is verified no editor of this
        // household opens and nothing is written to it.
        if (mounted.current && !staleNow.current) {
          closeHouseholdEditors();
          checkHouseholds();
        }
        return 'gone';
      }
      changeHouseholds((current) => current.map((entry) => entry.id === saved.id ? { ...entry, name: saved.name, role: saved.role } : entry));
      // Saved, but this account's role changed meanwhile: the new role shows at once and permissions are checked again.
      if (saved.role !== household.role) return permissionChanged('write');
      page.saved('rename', '家庭名稱已儲存。');
      focusLater(byId('household-rename-entry'));
    }, () => permissionChanged('write'), page.current,
    // No clear answer: only a household list that could be applied as it is (every row valid, each household once)
    // vouches for anything. One that no longer lists this household, or gives this account another role, says the
    // permissions the name was sent with are gone (§強制失效); only then does the name itself count.
    () => readBack('/api/households', page.current, (data) => {
      if (!isSummary(data)) return undefined;
      const row = data.find((entry) => entry.id === household.id);
      if (row?.role !== household.role) return 'forbidden';
      return row.name === newName ? row : undefined;
    }));
  };

  const createForm = <form className="stack inline-form create-form" onSubmit={(event) => void create(event)}>
    <label htmlFor="household-create-name">家庭名稱</label>
    <input id="household-create-name" className="field" value={name} maxLength={utf16Room(HOUSEHOLD_NAME.max)} required disabled={locked}
      aria-invalid={Boolean(createError) || undefined} aria-describedby={createError ? 'household-create-error' : undefined}
      onChange={(event) => {
        remember('create', event.currentTarget);
        setCreateError('');
        setName(event.target.value);
      }} />
    <div className="wrap">
      <button className="btn primary" disabled={locked || checking || !name.trim()}>建立家庭</button>
      {selected && <button type="button" className="btn secondary" disabled={locked} onClick={() => {
        closeEditors(true);
        focusLater(byId('household-create-entry'));
      }}>取消</button>}
    </div>
    {createError && <p className="field-error" role="alert" id="household-create-error">{createError}</p>}
  </form>;

  const content = status || <>
    <Section title="目前家庭" className="card stack" headingId="household-current-title">
      {selected
        ? <>
          {/* Checking permissions: the switcher and owner controls wait, while a household being created keeps its form. */}
          {checking ? <Skeleton rows={2} label="正在載入家庭…" id="household-loading" /> : <label><span className="sr-only">目前家庭</span>
            <select id="household-switcher" className="field" value={selected.id} disabled={lockState === 'blocking' || authBusy} onChange={(event) => {
              // Only an MCP token being generated may be cut short by switching (it aborts and its secret goes).
              if (!discardWhile(unblocked, false, [...drafts.current])) return;
              closeEditors(true);
              clearSections();
              setSuccess(null);
              setPermission('');
              setSelectedId(event.target.value);
            }}>
              {households.map((household) => <option value={household.id} key={household.id}>
                {household.name}（{household.role === 'owner' ? '擁有者' : '成員'}）
              </option>)}
            </select>
          </label>}
          {checking ? null : editing === 'rename'
            ? <HouseholdNameEditor key={'rename-' + selected.id} name={selected.name} onSave={renameHousehold(selected)} onDirty={page.onDirty} locked={locked}
              onEdit={onEdit} onSaving={(saving) => page.onSaving(saving, true)} onCancel={() => {
                page.close();
                focusLater(byId('household-rename-entry'));
              }} />
            : <div className="wrap split">
              <strong className="home">{selected.name}</strong>
              {selected.role === 'owner'
                ? !restricted && <button id="household-rename-entry" type="button" className="btn secondary" disabled={locked}
                  onClick={() => page.open('rename')}>編輯家庭名稱</button>
                : <span className="badge">成員</span>}
            </div>}
          {restricted && !checking && <div className="wrap">
            <p className="hint">無法確認你在這個家庭的權限，管理功能已暫停。</p>
            <button type="button" className="btn secondary" disabled={locked} onClick={recheckPermission}>重新驗證權限</button>
          </div>}
          {success?.kind === 'rename' && <p className="hint">{success.message}</p>}
          {editing === 'create' ? createForm
            : <div><button id="household-create-entry" type="button" className="disclosure link" disabled={locked || checking} onClick={() => {
              if (page.open('create')) focusLater(byId('household-create-name'));
            }}>{icons.plus}建立新家庭</button></div>}
        </>
        : <>
          <p className="muted">建立一個家庭，或請家人傳邀請連結給你。</p>
          {createForm}
        </>}
    </Section>
    {selected && !checking && <>
      <Section title="成員" className="card" headingId="household-members-title">
        <HouseholdMembership key={'members-' + selected.id} userId={userId} page={page}
          householdId={selected.id} householdName={selected.name} role={selected.role}
          self={account?.profile.status === 'ready' ? globalProfile(account.profile) : {}}
          onForbidden={permissionChanged} restricted={restricted}
          onAgreed={() => agreed(selected.id)}
          onRoster={(state, mine) => setRoster({ state, mine })}
          reread={membersReread} onMissed={() => setMembersReread((value) => value + 1)}
          onRemove={(id) => {
            // From the household list as it is now, which a permission check may have read again during the write;
            // with nothing selected the first household left in that list opens. The roster is not reset here: that
            // household may already be open with its roster read, and a household that does change remounts its own.
            changeHouseholds((current) => current.filter((household) => household.id !== id));
            setSelectedId('');
            setSuccess(null);
            focusLater(() => document.getElementById('household-switcher') ?? document.getElementById('household-create-name'));
          }}
          onTransfer={(id) => changeHouseholds((current) => current.map((household) =>
            household.id === id ? { ...household, role: 'member' } : household))} />
      </Section>
      {selected.role === 'owner' && !restricted && <Section title="邀請家人" className="card" headingId="household-invitations-title">
        <HouseholdInvitations key={'invitations-' + selected.id} householdId={selected.id} householdName={selected.name} />
      </Section>}
      <Section title="LINE 到期提醒" className="card">
        <HouseholdLineBinding key={'line-' + selected.id} householdId={selected.id} householdName={selected.name} />
      </Section>
      <Section title="已授權的 AI 應用程式" className="card">
        <HouseholdOAuthGrants userId={userId} key={`oauth-${selected.id}-${mcpReload}-${oauthReload}`} householdId={selected.id} householdName={selected.name}
          onMissed={() => setOauthReload((value) => value + 1)} onForbidden={reloadHouseholds} />
      </Section>
      <Section title="AI Agent 連線（MCP Token）" className="card" headingId="household-mcp-title">
        <HouseholdMcpTokens key={`mcp-${selected.id}-${mcpReload}`} householdId={selected.id} householdName={selected.name}
          revision={tokenRevision[selected.id]}
          onMissed={() => setTokenRevision((previous) => ({ ...previous, [selected.id]: (previous[selected.id] ?? 0) + 1 }))}
          onForbidden={reloadHouseholds} />
      </Section>
    </>}
  </>;

  /**
   * The open household's roster as the account card sees it: the card only shows once the household list is read, and
   * only a household list read without households means there is no roster.
   */
  const accountRoster: { state: RosterState; mine?: Member } = !selected ? { state: 'empty' } : roster;

  // Before the household list is read, no household is not yet known: the chip names none rather than "none yet".
  return <LeaveContext.Provider value={leave}><HouseholdScopeContext.Provider value={scope}><Shell lists={lists}
    householdName={listHousehold?.name ?? (loaded ? '尚未建立家庭' : '家庭')} email={email}
    notice={notice?.({ ready: summaryReady, householdId: summaryReady ? selected?.id : undefined })}
    unset={status || (loaded ? <Empty icon={icons.household} title="還沒有家庭" text="到家庭頁建立家庭，或接受家人的邀請。">
      <Link className="btn primary" to="/household">前往家庭頁</Link>
    </Empty> : <OfflineRetry icon={icons.wifiOff} title="目前沒有網路" text="本機還沒有可以瀏覽的清單資料。連線後會自動載入。" retry={connection.reconnect} />)}
    household={<div className="household-settings">{offline ? guide : <>
      {permission && <p id="household-permission" className="field-error" role="alert" tabIndex={-1}>{permission}</p>}
      {/* One polite region for every saved message, outside the busy forms; opening an editor empties it first. */}
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{success?.message}</p>
      {content}
      {/* The account and claiming wait with the household list: hidden while it is read or after it failed (§互斥). */}
      {/* While permissions are checked they stay, but only drawn usable once the household list is verified (§強制失效). */}
      {!status && account && <AccountCard account={account} email={email!} page={page} roster={accountRoster}
        focusLater={focusLater} ready={summaryReady} />}
      {!status && legacy && <Section title="舊版家庭（配對碼）" className="card legacy">{legacy(summaryReady)}</Section>}
    </>}</div>} /></HouseholdScopeContext.Provider></LeaveContext.Provider>;
}

/** The fields of the global profile the backend would accept as they are. */
function globalProfile(profile: AccountProfile): ProfileBase {
  return {
    displayName: isDisplayName(profile.displayName) ? profile.displayName : undefined,
    avatarId: isAvatarId(profile.avatarId) ? profile.avatarId : undefined,
  };
}

/**
 * §帳號: the portrait, display name and read-only e-mail, and the profile editor. A field the session does not confirm
 * falls back to the account's own row in the open household; only when neither has it is a stand-in shown.
 */
function AccountCard({ account, email, page, roster, focusLater, ready }: {
  account: { profile: AccountProfile; actions: (ready: boolean) => ReactNode }; email: string; page: HouseholdPage;
  roster: { state: RosterState; mine?: Member }; focusLater: (find: () => HTMLElement | null) => void;
  /** The household list is verified and current: while it is checked an open draft stays, but nothing new starts or saves. */
  ready: boolean;
}) {
  const { profile } = account;
  const global = globalProfile(profile);
  const mine = roster.mine;
  const base: ProfileBase = {
    displayName: global.displayName ?? (isDisplayName(mine?.displayName) ? mine.displayName : undefined),
    avatarId: global.avatarId ?? (isAvatarId(mine?.avatarId) ? mine.avatarId : undefined),
  };
  const shownName = base.displayName ?? email.split('@')[0];
  const entry = () => document.getElementById('profile-entry');
  return <Section title="帳號" className="card stack account" headingId="account-title">
    {profile.status === 'ready' ? <>
      <div className="identity">
        <FoodAvatar id={base.avatarId} />
        <div className="bio"><strong>{shownName}</strong><p>{email}</p><p>Google 帳號</p></div>
      </div>
      {page.editing === 'profile'
        ? <ProfileEditor base={base} shownName={shownName} checking={roster.state === 'loading'} onDirty={page.onDirty} locked={page.locked} paused={!ready}
          onEdit={page.onEdit} onSaving={page.onSaving} onCancel={() => {
            page.close();
            focusLater(entry);
          }} onSave={async (value) => {
            const result = await profile.save(value);
            if (result === 'saved') {
              page.saved('profile', '個人資料已儲存，已套用到所有家庭。');
              focusLater(entry);
            }
            return result;
          }} />
        : <>
          <p className="hint">名稱和大頭貼會套用到所有家庭。</p>
          <div><button id="profile-entry" type="button" className="btn secondary" disabled={page.locked || !ready}
            onClick={() => page.open('profile')}>編輯個人資料</button></div>
        </>}
      {page.success?.kind === 'profile' && <p className="hint">{page.success.message}</p>}
    </> : <>
      <div className="bio"><p>{email}</p><p>Google 帳號</p></div>
      {profile.status === 'pending' ? <p role="status">正在載入個人資料…</p> : <>
        <p role="alert">無法載入個人資料，請再試一次。</p>
        <div><button type="button" className="btn secondary" onClick={profile.retry}>重試</button></div>
      </>}
    </>}
    {account.actions(ready)}
  </Section>;
}
