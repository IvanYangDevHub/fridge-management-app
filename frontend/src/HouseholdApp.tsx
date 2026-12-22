import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import HouseholdInvitations from './HouseholdInvitations';
import HouseholdMembership from './HouseholdMembership';
import HouseholdLineBinding from './HouseholdLineBinding';
import HouseholdMcpTokens from './HouseholdMcpTokens';
import HouseholdOAuthGrants from './HouseholdOAuthGrants';
import { appFetch, isNetworkError } from './network';
import { OfflineRetry } from './offline';
import { clearListCaches, clearOfflineData, readOfflineHint, writeOfflineHint } from './offlineData';
import { Shell, useLists } from './Shell';
import { Banner, Empty, icons, Section, Skeleton } from './ui';

type Household = { id: string; name: string; role: 'owner' | 'member' };

/** Phase-two app shell for a signed-in account and its households. */
export default function HouseholdApp({ preferredHouseholdId, email, notice, account, legacy, userId, offlineHousehold, startOffline = false, revalidate }: {
  preferredHouseholdId: string; email?: string; notice?: ReactNode; account?: ReactNode; legacy?: ReactNode;
  /** The signed-in account: its lists are cached for opening offline, and the offline hint follows the open household. */
  userId?: string;
  /** The household in the offline hint: the lists use it while the household list cannot be read (§3.2, §3.3). */
  offlineHousehold?: { id: string; name: string };
  /** Opened offline from the offline hint (§3.3): the household list is only requested once the connection returns. */
  startOffline?: boolean;
  /** Checks the session again first when the connection returns to an app opened offline. */
  revalidate?: () => Promise<boolean>;
}) {
  const [households, setHouseholds] = useState<Household[]>([]);
  const [selectedId, setSelectedId] = useState('');
  /** The household list has been read in this run of the app. */
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(!startOffline);
  const [loadFailed, setLoadFailed] = useState(false);
  /** Since the last time offline the household list has not been read again, so the household page stays closed (§3.2). */
  const [stale, setStale] = useState(startOffline);
  /** The household list could not be reached before it was ever read: the lists use the hinted household. */
  const [useHint, setUseHint] = useState(startOffline);
  const [attempt, setAttempt] = useState(0);
  const [mcpReload, setMcpReload] = useState(0);
  const [name, setName] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createFailed, setCreateFailed] = useState(false);

  /**
   * Reads the household list. Resolves to false only when the network could not be reached; a server error shows
   * the "無法載入家庭" banner instead.
   */
  async function loadHouseholds(signal?: AbortSignal) {
    try {
      const response = await appFetch('/api/households', { signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const result: Household[] = await response.json();
      if (signal?.aborted) return false;
      const hint = userId ? readOfflineHint() : null;
      // No longer in the hinted household: nothing of it stays on this device (§3.3).
      if (hint && !result.some((household) => household.id === hint.householdId)) clearOfflineData();
      setHouseholds(result);
      // The household open before going offline stays open when it is still there.
      const initial = result.find((household) => household.id === preferredHouseholdId)
        ?? result.find((household) => household.id === listHouseholdNow.current) ?? result[0];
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
      if (!signal?.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    // Opened offline: the household list waits for the connection to return.
    if (startOffline && attempt === 0) return;
    const controller = new AbortController();
    void loadHouseholds(controller.signal);
    return () => controller.abort();
  }, [attempt, preferredHouseholdId]);

  function reloadHouseholds() {
    setLoading(true);
    setAttempt((value) => value + 1);
    setMcpReload((value) => value + 1);
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCreating(true);
    setCreateFailed(false);
    try {
      const response = await appFetch('/api/households', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim() }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const household: Household = await response.json();
      setHouseholds((current) => [...current, household]);
      setSelectedId(household.id);
      setName('');
      setCreateOpen(false);
    } catch {
      setCreateFailed(true);
    } finally {
      setCreating(false);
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
      return !stale || loadHouseholds();
    },
  });
  const { connection } = lists;
  useEffect(() => {
    if (connection.status === 'offline') setStale(true);
  }, [connection.status]);

  // The offline hint follows the open household; switching households keeps no other household's lists (§3.3).
  const hintedHousehold = useRef(offlineHousehold?.id);
  useEffect(() => {
    if (!userId || !loaded) return;
    if (hintedHousehold.current !== selected?.id) clearListCaches();
    hintedHousehold.current = selected?.id;
    if (selected) writeOfflineHint(userId, selected);
    else clearOfflineData();
  }, [userId, loaded, selected?.id, selected?.name]);

  const status = loading ? <Skeleton rows={2} label="正在載入家庭…" />
    : loadFailed && <Banner className="banner" title="無法載入家庭" text="請確認網路連線後再試一次。">
      <button type="button" className="btn danger" onClick={() => {
        setLoadFailed(false);
        setLoading(true);
        setAttempt(attempt + 1);
      }}>重試</button>
    </Banner>;

  // §3.2: offline, nothing of the household page stays mounted (members, invitations, LINE codes, the account).
  const offline = connection.status === 'offline' || stale;
  const showedPage = useRef(false);
  const tookFocusFromPage = showedPage.current;
  showedPage.current = !offline && !loading;
  const guide = <OfflineRetry icon={icons.household} title="家庭設定需要網路連線" text="家庭設定與邀請需連線使用，為保護帳號安全不提供離線瀏覽。"
    retry={connection.reconnect} hint="可以先到「今天」「庫存」「採買」瀏覽上次的清單。" takeFocus={tookFocusFromPage} />;

  const page = status || <>
    <Section title="目前家庭" className="card">
      {selected
        ? <label><span className="sr-only">目前家庭</span>
          <select className="field" value={selected.id} onChange={(event) => setSelectedId(event.target.value)}>
            {households.map((household) => <option value={household.id} key={household.id}>
              {household.name}（{household.role === 'owner' ? '擁有者' : '成員'}）
            </option>)}
          </select>
        </label>
        : <p className="muted">建立一個家庭，或請家人傳邀請連結給你。</p>}
      {selected && !createOpen
        ? <button type="button" className="disclosure link" onClick={() => setCreateOpen(true)}>{icons.plus}建立新家庭</button>
        : <form className="form-grid inline-form" onSubmit={create}>
          <label className="full">家庭名稱<input className="field" value={name} onChange={(event) => setName(event.target.value)} maxLength={100} required /></label>
          <button className="btn primary" disabled={creating || !name.trim()}>建立家庭</button>
        </form>}
      {createFailed && <p className="field-error" role="alert">無法建立家庭，請再試一次。</p>}
    </Section>
    {selected && <>
      <Section title="成員" className="card">
        <HouseholdMembership key={'members-' + selected.id}
          householdId={selected.id} householdName={selected.name} role={selected.role}
          onRemove={(id) => setHouseholds((current) => current.filter((household) => household.id !== id))}
          onTransfer={(id) => setHouseholds((current) => current.map((household) =>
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

  return <Shell lists={lists} householdName={listHousehold?.name ?? '尚未建立家庭'} email={email} notice={notice}
    unset={status || (loaded ? <Empty icon={icons.household} title="還沒有家庭" text="到家庭頁建立家庭，或接受家人的邀請。">
      <Link className="btn primary" to="/household">前往家庭頁</Link>
    </Empty> : <OfflineRetry icon={icons.wifiOff} title="目前沒有網路" text="本機還沒有可以瀏覽的清單資料。連線後會自動載入。" retry={connection.reconnect} />)}
    household={offline ? guide : <>
      {page}
      {account && <Section title="帳號" className="card">{account}</Section>}
      {legacy && <Section title="舊版家庭（配對碼）" className="card legacy">{legacy}</Section>}
    </>} />;
}
