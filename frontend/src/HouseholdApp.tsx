import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { Link, useBlocker } from 'react-router';
import { FoodAvatar } from './FoodAvatar';
import { DISCARD_PROMPT, HouseholdNameEditor, ProfileEditor, saveJson, type ProfileBase, type SaveResult } from './HouseholdEditors';
import HouseholdInvitations from './HouseholdInvitations';
import HouseholdMembership, { useFocusLater, type EditorKind, type HouseholdPage, type Member, type RosterState } from './HouseholdMembership';
import HouseholdLineBinding from './HouseholdLineBinding';
import HouseholdMcpTokens from './HouseholdMcpTokens';
import HouseholdOAuthGrants from './HouseholdOAuthGrants';
import { appFetch, isNetworkError, NETWORK_ERROR_EVENT } from './network';
import { OfflineRetry } from './offline';
import { clearListCaches, clearOfflineData, readOfflineHint, writeOfflineHint } from './offlineData';
import { HOUSEHOLD_NAME, isAvatarId, isDisplayName, isHouseholdName, textError, utf16Room, type AvatarId } from './profile';
import { onPage, Shell, useLists } from './Shell';
import { Banner, Empty, icons, Section, Skeleton } from './ui';
import { LeaveContext } from './UpdatePrompt';

type Household = { id: string; name: string; role: 'owner' | 'member' };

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
  /** Unsaved edits are discarded (asking first); false when the family keeps them or a household write is in flight. */
  leave: () => boolean;
};

const PERMISSION_CHANGED = '權限已變更，請重新載入家庭。';

/** Phase-two app shell for a signed-in account and its households. */
export default function HouseholdApp({ preferredHouseholdId, email, notice, account, legacy, userId, offlineHousehold, startOffline = false, revalidate,
  guard, authBusy = false, onOffline, onWriting }: {
  preferredHouseholdId: string; email?: string; legacy?: ReactNode;
  /** Shell notices; `ready` is false while the household list is not current (offline, loading or failed). */
  notice?: (ready: boolean) => ReactNode;
  /** The account card: the global profile and AuthApp's sign-out and deletion controls. */
  account?: { profile: AccountProfile; actions: ReactNode };
  /** The signed-in account: its lists are cached for opening offline, and the offline hint follows the open household. */
  userId?: string;
  /** The household in the offline hint: the lists use it while the household list cannot be read (§3.2, §3.3). */
  offlineHousehold?: { id: string; name: string };
  /** Opened offline from the offline hint (§3.3): the household list is only requested once the connection returns. */
  startOffline?: boolean;
  /** Checks the session again first when the connection returns to an app opened offline. */
  revalidate?: () => Promise<boolean>;
  /** Filled in while this page is mounted, for AuthApp's own writes. */
  guard?: RefObject<HouseholdGuard | null>;
  /** AuthApp is claiming, joining, signing out or deleting the account: household writes wait. */
  authBusy?: boolean;
  /** The household page went offline: private notices that may name a household are cleared. */
  onOffline?: () => void;
  /** A household write starts or ends: AuthApp's claim, join, sign-out and deletion wait meanwhile. */
  onWriting?: (writing: boolean) => void;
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
  const [mcpReload, setMcpReload] = useState(0);
  const [name, setName] = useState('');
  const [createError, setCreateError] = useState('');
  /** One editor at a time (§由上往下): creating, renaming, the role label or the profile. */
  const [editing, setEditing] = useState<EditorKind | null>(null);
  const editingNow = useRef(editing);
  editingNow.current = editing;
  const [success, setSuccess] = useState<HouseholdPage['success']>(null);
  const [permission, setPermission] = useState('');
  const [writing, setWriting] = useState(false);
  const [roster, setRoster] = useState<{ state: RosterState; mine?: Member }>({ state: 'loading' });
  /** Bumped when a member write lands after its roster left with the household page: the roster now shown is read again. */
  const [membersReread, setMembersReread] = useState(0);
  const writingNow = useRef(false);
  const dirty = useRef(false);
  const lastField = useRef<HTMLElement | null>(null);
  const nameNow = useRef(name);
  nameNow.current = name;
  const focusLater = useFocusLater();
  const byId = (id: string) => () => document.getElementById(id);

  /** Bumped by every write that changes the household list here, so an older read of it cannot undo the write. */
  const summaryRevision = useRef(0);
  const consumedPreferred = useRef(false);
  /** Applies a write to the household list. */
  function changeHouseholds(update: (current: Household[]) => Household[]) {
    summaryRevision.current++;
    setHouseholds(update);
  }

  /**
   * Reads the household list. Resolves to false only when the network could not be reached; a server error shows
   * the "無法載入家庭" banner instead.
   */
  async function loadHouseholds(signal?: AbortSignal): Promise<boolean> {
    const revision = summaryRevision.current;
    try {
      const response = await appFetch('/api/households', { signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const result: Household[] = await response.json();
      if (signal?.aborted) return false;
      // A household was created, renamed, transferred or left meanwhile: this answer may predate it, so read again.
      if (revision !== summaryRevision.current) return await loadHouseholds(signal);
      const hint = userId ? readOfflineHint() : null;
      // No longer in the hinted household: nothing of it stays on this device (§3.3).
      if (hint && !result.some((household) => household.id === hint.householdId)) clearOfflineData();
      setHouseholds(result);
      // A household just joined opens once; after that the open household (or the one open before going offline)
      // stays open while it is still there.
      const preferred = consumedPreferred.current ? undefined : result.find((household) => household.id === preferredHouseholdId);
      consumedPreferred.current = true;
      const initial = preferred ?? result.find((household) => household.id === listHouseholdNow.current) ?? result[0];
      setSelectedId(initial?.id ?? '');
      setLoaded(true);
      setStale(false);
      setLoadFailed(false);
      return true;
    } catch (error) {
      if (signal?.aborted) return false;
      if (!isNetworkError(error)) {
        setLoadFailed(true);
        setStale(false);
        return true;
      }
      setStale(true);
      setUseHint(true);
      return false;
    } finally {
      if (!signal?.aborted) {
        setLoading(false);
        setChecking(false);
      }
    }
  }

  useEffect(() => {
    // Opened offline: the household list waits for the connection to return.
    if (startOffline && attempt === 0) return;
    const controller = new AbortController();
    void loadHouseholds(controller.signal);
    return () => controller.abort();
  }, [attempt, preferredHouseholdId]);

  /** Unsaved work that the next step would throw away; `keepCreate` when the household name being created stays. */
  function confirmDiscard(keepCreate: boolean) {
    if (!dirty.current && (keepCreate || !nameNow.current.trim())) return true;
    if (window.confirm(DISCARD_PROMPT)) return true;
    // Kept: back to the control edited last, with its value, caret and selection untouched.
    lastField.current?.focus();
    return false;
  }

  /** Puts every editor away; the name being created goes too unless there is no household (its form always shows). */
  function closeEditors(clearCreate: boolean) {
    setEditing(null);
    dirty.current = false;
    lastField.current = null;
    if (clearCreate) {
      setName('');
      setCreateError('');
    }
  }

  /** Bumped by going offline (or stale): a write answered after that lands, but its cleared message stays cleared. */
  const away = useRef(0);
  /** The value of `away` when the write holding the page began. */
  const writeAway = useRef(0);
  /** Household writes hold the page one at a time; their controls are disabled meanwhile. */
  function setWritingNow(value: boolean) {
    if (value) writeAway.current = away.current;
    writingNow.current = value;
    setWriting(value);
  }
  useEffect(() => onWriting?.(writing), [writing]);

  /**
   * The household list was already read again for a permission change that nothing has settled since: neither the
   * family (opening an editor, switching households, reading the household list) nor a roster whose own row agrees
   * with the household list.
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
    if (editingNow.current === 'rename' || editingNow.current === 'role') closeEditors(false);
    setSuccess(null);
    setPermission(PERMISSION_CHANGED);
    focusLater(byId('household-permission'));
    if (cause === 'read' && recheckedPermission.current) return 'gone';
    recheckedPermission.current = true;
    setChecking(true);
    setAttempt((value) => value + 1);
    return 'gone';
  }

  /** The OAuth or MCP card asked for the household list again: unsaved edits are only dropped once confirmed. */
  function reloadHouseholds() {
    if (writingNow.current || !confirmDiscard(false)) return;
    closeEditors(true);
    recheckedPermission.current = false;
    setLoading(true);
    setAttempt((value) => value + 1);
    setMcpReload((value) => value + 1);
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const problem = textError(name, HOUSEHOLD_NAME);
    // Permissions are being checked: the name being created waits with the rest of the page.
    if (checking) return;
    if (problem) {
      setCreateError(problem);
      focusLater(byId('household-create-name'));
      return;
    }
    // Without a household the form stays beside the profile editor, whose draft creating would close.
    if (editing === 'profile' && !confirmDiscard(true)) return;
    setWritingNow(true);
    setCreateError('');
    try {
      const response = await appFetch('/api/households', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim() }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const household: Household = await response.json();
      // A household list read meanwhile may already have it: it is listed once, as the server answered it.
      changeHouseholds((current) => current.some((entry) => entry.id === household.id)
        ? current.map((entry) => entry.id === household.id ? household : entry) : [...current, household]);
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
  const listHousehold = loaded ? selected : useHint ? offlineHousehold : undefined;
  const listHouseholdNow = useRef(listHousehold?.id);
  listHouseholdNow.current = listHousehold?.id;
  const lists = useLists({ householdId: listHousehold?.id, code: '' }, {
    userId, startOffline,
    async beforeSync() {
      if (revalidate && !await revalidate()) return false;
      return !staleNow.current || loadHouseholds();
    },
  });
  const { connection } = lists;
  useEffect(() => {
    if (connection.status === 'offline') setStale(true);
  }, [connection.status]);
  useEffect(() => {
    const lost = () => { staleNow.current = true; };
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

  // The page goes with the account (AuthApp keys it by user): a save answered after that belongs to nobody here.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const locked = writing || authBusy;
  const page: HouseholdPage = {
    editing, locked, success, lastField,
    open(kind) {
      if (writingNow.current || !confirmDiscard(!selected)) return false;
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
    onSaving: setWritingNow,
    manage() {
      if (!confirmDiscard(!selected)) return false;
      closeEditors(Boolean(selected));
      return true;
    },
    onWriting: setWritingNow,
  };

  const hasDraft = () => dirty.current || nameNow.current.trim() !== '';
  /** Leaving the household page, reloading for an update or AuthApp's own writes: drafts are kept unless discarded. */
  function leave() {
    if (writingNow.current || !confirmDiscard(false)) return false;
    closeEditors(true);
    return true;
  }
  /**
   * Leaving the household page for another tab, which keeps this page mounted: like switching households, every
   * editor goes, a clean one too. Without a draft nothing is asked, and a write in flight closes its own editor; a member
   * write answered after leaving has the roster shown by then read again (onMissed).
   */
  function leavePage() {
    if (hasDraft()) return leave();
    if (!writingNow.current) closeEditors(true);
    return true;
  }
  const summaryReady = loaded && !loading && !checking && !loadFailed && !offline;
  const ownGuard = useRef<HouseholdGuard>(null);
  const guardRef = guard ?? ownGuard;
  useLayoutEffect(() => {
    guardRef.current = { leave };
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

  const status = loading ? <Skeleton rows={2} label="正在載入家庭…" />
    : loadFailed && <Banner className="banner" title="無法載入家庭" text="請確認網路連線後再試一次。">
      <button type="button" className="btn danger" onClick={() => {
        setLoadFailed(false);
        setLoading(true);
        setAttempt(attempt + 1);
      }}>重試</button>
    </Banner>;

  const showedPage = useRef(false);
  const tookFocusFromPage = showedPage.current;
  showedPage.current = !offline && !loading;
  const guide = <OfflineRetry icon={icons.household} title="家庭設定需要網路連線" text="家庭設定與邀請需連線使用，為保護帳號安全不提供離線瀏覽。"
    retry={connection.reconnect} hint="可以先到「今天」「庫存」「採買」瀏覽上次的清單。" takeFocus={tookFocusFromPage} />;

  const renameHousehold = (household: Household) => (newName: string) => saveJson<Household>(`/api/households/${household.id}`, { name: newName },
    (saved) => {
      // Another household's row, or a name the backend would not keep, is not this one renamed: the draft stays.
      if (saved.id !== household.id || !isHouseholdName(saved.name)) return 'failed';
      changeHouseholds((current) => current.map((entry) => entry.id === saved.id ? { ...entry, name: saved.name } : entry));
      page.saved('rename', '家庭名稱已儲存。');
      focusLater(byId('household-rename-entry'));
    }, () => permissionChanged('write'), page.current);

  const createForm = <form className="stack inline-form create-form" onSubmit={(event) => void create(event)}>
    <label htmlFor="household-create-name">家庭名稱</label>
    <input id="household-create-name" className="field" value={name} maxLength={utf16Room(HOUSEHOLD_NAME.max)} required disabled={locked}
      aria-invalid={Boolean(createError) || undefined} aria-describedby={createError ? 'household-create-error' : undefined}
      onChange={(event) => {
        lastField.current = event.currentTarget;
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
    <Section title="目前家庭" className="card stack">
      {selected
        ? <>
          {/* Checking permissions: the switcher and owner controls wait, while a household being created keeps its form. */}
          {checking ? <Skeleton rows={2} label="正在載入家庭…" /> : <label><span className="sr-only">目前家庭</span>
            <select id="household-switcher" className="field" value={selected.id} disabled={locked} onChange={(event) => {
              if (!leave()) return;
              setSuccess(null);
              setPermission('');
              recheckedPermission.current = false;
              setSelectedId(event.target.value);
            }}>
              {households.map((household) => <option value={household.id} key={household.id}>
                {household.name}（{household.role === 'owner' ? '擁有者' : '成員'}）
              </option>)}
            </select>
          </label>}
          {checking ? null : editing === 'rename'
            ? <HouseholdNameEditor name={selected.name} onSave={renameHousehold(selected)} onDirty={page.onDirty} locked={locked}
              lastField={lastField} onSaving={page.onSaving} onCancel={() => {
                page.close();
                focusLater(byId('household-rename-entry'));
              }} />
            : <div className="wrap split">
              <strong className="home">{selected.name}</strong>
              {selected.role === 'owner'
                ? <button id="household-rename-entry" type="button" className="btn secondary" disabled={locked}
                  onClick={() => page.open('rename')}>編輯家庭名稱</button>
                : <span className="badge">成員</span>}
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
          onForbidden={permissionChanged}
          onAgreed={() => { recheckedPermission.current = false; }}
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
      {selected.role === 'owner' && <Section title="邀請家人" className="card">
        <HouseholdInvitations key={'invitations-' + selected.id} householdId={selected.id} householdName={selected.name} />
      </Section>}
      <Section title="LINE 到期提醒" className="card">
        <HouseholdLineBinding key={'line-' + selected.id} householdId={selected.id} householdName={selected.name} />
      </Section>
      <Section title="已授權的 AI 應用程式" className="card">
        <HouseholdOAuthGrants userId={userId} key={`oauth-${selected.id}-${mcpReload}`} householdId={selected.id} householdName={selected.name}
          onForbidden={reloadHouseholds} />
      </Section>
      <Section title="AI Agent 連線（MCP Token）" className="card">
        <HouseholdMcpTokens key={`mcp-${selected.id}-${mcpReload}`} householdId={selected.id} householdName={selected.name}
          onForbidden={reloadHouseholds} />
      </Section>
    </>}
  </>;

  /**
   * The open household's roster as the account card sees it: until the household list has been read it is not known
   * whether there is a household at all, so its own row is still on the way; only a household list read without
   * households means there is no roster. Once reading the household list fails (before it was ever read, or read
   * again for a permission check, a reload or the connection returning) the roster is not shown, so a row still on
   * the way never arrives: it is unknown until the list is read again.
   */
  const accountRoster: { state: RosterState; mine?: Member } = loaded && !selected ? { state: 'empty' }
    : loadFailed && roster.state === 'loading' ? { state: 'failed' } : roster;

  // Before the household list is read, no household is not yet known: the chip names none rather than "none yet".
  return <LeaveContext.Provider value={leave}><Shell lists={lists} householdName={listHousehold?.name ?? (loaded ? '尚未建立家庭' : '家庭')} email={email} notice={notice?.(summaryReady)}
    unset={status || (loaded ? <Empty icon={icons.household} title="還沒有家庭" text="到家庭頁建立家庭，或接受家人的邀請。">
      <Link className="btn primary" to="/household">前往家庭頁</Link>
    </Empty> : <OfflineRetry icon={icons.wifiOff} title="目前沒有網路" text="本機還沒有可以瀏覽的清單資料。連線後會自動載入。" retry={connection.reconnect} />)}
    household={<div className="household-settings">{offline ? guide : <>
      {permission && <p id="household-permission" className="field-error" role="alert" tabIndex={-1}>{permission}</p>}
      {/* One polite region for every saved message, outside the busy forms; opening an editor empties it first. */}
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{success?.message}</p>
      {content}
      {account && <AccountCard account={account} email={email!} page={page} roster={accountRoster}
        focusLater={focusLater} />}
      {legacy && <Section title="舊版家庭（配對碼）" className="card legacy">{legacy}</Section>}
    </>}</div>} /></LeaveContext.Provider>;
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
function AccountCard({ account, email, page, roster, focusLater }: {
  account: { profile: AccountProfile; actions: ReactNode }; email: string; page: HouseholdPage;
  roster: { state: RosterState; mine?: Member }; focusLater: (find: () => HTMLElement | null) => void;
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
  return <Section title="帳號" className="card stack account">
    {profile.status === 'ready' ? <>
      <div className="identity">
        <FoodAvatar id={base.avatarId} />
        <div className="bio"><strong>{shownName}</strong><p>{email}</p><p>Google 帳號</p></div>
      </div>
      {page.editing === 'profile'
        ? <ProfileEditor base={base} shownName={shownName} checking={roster.state === 'loading'} onDirty={page.onDirty} locked={page.locked}
          lastField={page.lastField} onSaving={page.onSaving} onCancel={() => {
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
          <div><button id="profile-entry" type="button" className="btn secondary" disabled={page.locked}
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
    {account.actions}
  </Section>;
}
