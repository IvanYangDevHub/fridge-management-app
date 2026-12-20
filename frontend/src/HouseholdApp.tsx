import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import HouseholdInvitations from './HouseholdInvitations';
import HouseholdMembership from './HouseholdMembership';
import HouseholdLineBinding from './HouseholdLineBinding';
import { Shell, useLists } from './Shell';
import { Banner, Empty, icons, Section, Skeleton } from './ui';

type Household = { id: string; name: string; role: 'owner' | 'member' };

/** Phase-two app shell for a signed-in account and its households. */
export default function HouseholdApp({ preferredHouseholdId, email, notice, account, legacy }: {
  preferredHouseholdId: string; email?: string; notice?: ReactNode; account?: ReactNode; legacy?: ReactNode;
}) {
  const [households, setHouseholds] = useState<Household[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [name, setName] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createFailed, setCreateFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch('/api/households', { signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const result: Household[] = await response.json();
        if (controller.signal.aborted) return;
        setHouseholds(result);
        const initial = result.find((household) => household.id === preferredHouseholdId) ?? result[0];
        setSelectedId(initial?.id ?? '');
      } catch {
        if (!controller.signal.aborted) setLoadFailed(true);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [attempt, preferredHouseholdId]);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCreating(true);
    setCreateFailed(false);
    try {
      const response = await fetch('/api/households', {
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
  const lists = useLists({ householdId: selected?.id, code: '' });
  const status = loading ? <Skeleton rows={2} label="正在載入家庭…" />
    : loadFailed && <Banner className="banner" title="無法載入家庭" text="請確認網路連線後再試一次。">
      <button type="button" className="btn danger" onClick={() => {
        setLoadFailed(false);
        setLoading(true);
        setAttempt(attempt + 1);
      }}>重試</button>
    </Banner>;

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
    </>}
  </>;

  return <Shell lists={lists} householdName={selected?.name ?? '尚未建立家庭'} email={email} notice={notice}
    unset={status || <Empty icon={icons.household} title="還沒有家庭" text="到家庭頁建立家庭，或接受家人的邀請。">
      <Link className="btn primary" to="/household">前往家庭頁</Link>
    </Empty>}
    household={<>
      {page}
      {account && <Section title="帳號" className="card">{account}</Section>}
      {legacy && <Section title="舊版家庭（配對碼）" className="card legacy">{legacy}</Section>}
    </>} />;
}
