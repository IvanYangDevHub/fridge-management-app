import { useLayoutEffect, useRef, useState } from 'react';
import { icon } from './icons';
import { actionLabel, targetLabel, normQ, type UserRow, type HouseholdRow, type AuditLog, type Page } from './api';
import { dt, shortId, n, when } from './format';

export function Audit({items, caption}: {items: AuditLog[]; caption: string}) {
  const rows = items.map(l => {
    const label = actionLabel(l.action);
    return {...l, tag: label ? <span className="admin-tag admin-tag-action">{label}</span>
      : <span className="admin-tag admin-tag-unknown admin-mono">{l.action}</span>,
      target: <>{targetLabel(l.targetType) ?? l.targetType} <span className="admin-mono admin-null" title={l.targetId}>{shortId(l.targetId)}</span></>};
  });
  return <><div className="admin-table-wrap"><table className="admin-table"><caption className="admin-sr">{caption}</caption>
    <thead><tr><th>時間</th><th>操作者</th><th>動作</th><th>目標</th><th>摘要</th></tr></thead>
    <tbody>{rows.map(l => <tr key={l.id}><td className="is-time">{dt(l.createdAt)}</td>
      <td>{l.actorEmail}{!l.actorUserId && <small className="admin-log-gone">帳號已刪除</small>}</td>
      <td>{l.tag}</td><td>{l.target}</td><td className="admin-log-summary">{l.summary}</td></tr>)}</tbody>
  </table></div>
  <ol className="admin-cards" aria-label={caption}>{rows.map(l => <li key={l.id} className="admin-logcard">
    <div className="admin-log-top">{l.tag}<span className="admin-log-time">{dt(l.createdAt)}</span></div>
    <p className="admin-log-summary">{l.summary}</p><p className="admin-log-actor">{l.actorEmail}{!l.actorUserId && '（帳號已刪除）'} · {l.target}</p>
  </li>)}</ol></>;
}

export const nouns = {users: '使用者', households: '家庭', 'audit-logs': '稽核紀錄'};
export type ListView = keyof typeof nouns;
export type Listing = Page<UserRow | HouseholdRow | AuditLog>;
export type Query = {q: string; page: number; view: ListView|'overview'};
export type Change = (q: string, page: number, replace: boolean) => void;

export function Search({query: {view, q, page}, change, clear, drawerOpen, resetId}: {resetId: number; query: Query; change: Change; clear: () => void; drawerOpen: boolean}) {
  const [value, set] = useState(q);
  const timer = useRef<number>(0);
  const composing = useRef(false);
  // Skip only the URL update produced by this draft, never a reset or drawer change.
  const pending = useRef<string | null>(null);
  const syncKey = (query: string, currentPage: number) => JSON.stringify([query,currentPage,drawerOpen,resetId]);
  const cancel = () => clearTimeout(timer.current);
  useLayoutEffect(() => {
    composing.current = false;
    if (pending.current !== syncKey(q,page)) set(q);
    pending.current = null;
    return cancel;
  }, [page, q, drawerOpen, resetId]);
  function commit(raw: string, explicit = true) {
    cancel();
    const normalized = normQ(raw);
    if (explicit) set(normalized);
    if (normalized !== q) {
      if (!explicit) pending.current = syncKey(normalized,1);
      change(normalized,1,true);
    }
  }
  function edit(raw: string) {
    set(raw);
    cancel();
    if (!composing.current) timer.current = window.setTimeout(() => commit(raw,false),300);
  }
  return <div className="admin-toolbar"><form role="search" className="admin-search" onSubmit={e => {
    e.preventDefault();
    if (!composing.current) commit(value);
  }}>
    {icon('search')}<label className="admin-sr" htmlFor="admin-q">搜尋{view === 'users' ? '使用者' : '家庭'}</label>
    <input id="admin-q" type="search" maxLength={100} autoComplete="off" enterKeyHint="search"
      placeholder={view === 'users' ? '搜尋 email 或顯示名稱' : '搜尋家庭名稱'} value={value}
      onCompositionStart={() => { composing.current = true; cancel(); }}
      onCompositionEnd={e => { composing.current = false; edit(e.currentTarget.value); }}
      onKeyDown={e => {
        if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) e.preventDefault();
      }}
      onChange={e => edit(e.target.value)}/>
    {value && <button type="button" className="admin-iconbtn" aria-label="清除搜尋" onClick={clear}>{icon('x')}</button>}
  </form></div>;
}

const headings = {
  users: ['使用者','建立時間','最後活躍','家庭','Session','MCP','OAuth'],
  households: ['家庭','成員','有效庫存','即期','過期','待買','LINE','邀請','最後活躍'],
};
type DirectoryProps = {rows: (UserRow|HouseholdRow)[]; view: keyof typeof headings; selected: string; open: (id: string) => void; page: number;
  stale: boolean};
function Directory({rows, view, selected, open, page, stale}: DirectoryProps) {
  // The requested directory, never a response field, picks the row layout: a household row with an extra `email` is
  // still a household row.
  const user = (_r: UserRow|HouseholdRow): _r is UserRow => view === 'users';
  // aria-disabled keeps a focused row focusable while an earlier query's rows wait to be replaced.
  const row = (id: string) => ({'data-id': id, 'aria-haspopup': 'dialog' as const, 'aria-disabled': stale || undefined,
    onClick: () => { if (!stale) open(id); }});
  const caption = nouns[view]+'清單';
  const numeric = (label: string) => ['成員','有效庫存','即期','過期','待買','邀請','Session','MCP','OAuth'].includes(label)
    || (view === 'users' && label === '家庭');
  return <>
    <div className="admin-table-wrap"><table className="admin-table">
      <caption className="admin-sr">{caption}，第 {page} 頁</caption>
      <thead><tr>{headings[view].map(label => label === '建立時間'
        ? <th key={label} aria-sort="descending">{label}<span className="admin-sort" aria-hidden="true">↓</span></th>
        : <th key={label} className={numeric(label) ? 'is-num' : ''}>{label}</th>)}</tr></thead>
      <tbody>{rows.map(r => <tr key={r.id} className={selected === r.id ? 'is-open' : ''}>
        <td><button className="admin-rowbtn" {...row(r.id)}>
          <span className="admin-rowbtn-title">{user(r) ? r.displayName : r.name}</span>
          <span className="admin-rowbtn-sub">{user(r) ? r.email : <>建立 {r.createdAt ? dt(r.createdAt).slice(0,10) : when(null,'created')}</>}</span>
        </button></td>
        {user(r) ? <><td className="is-time">{when(r.createdAt,'created')}</td><td className="is-time">{when(r.lastActiveAt,'active',true)}</td>
          <td className="is-num">{r.householdCount}</td><td className="is-num">{r.activeSessionCount}</td>
          <td className="is-num">{r.activeMcpTokenCount}</td><td className="is-num">{r.activeOAuthGrantCount}</td></>
          : <><td className="is-num">{r.memberCount}</td><td className="is-num">{n(r.activeInventoryCount)}</td>
            <td className="is-num">{r.expiringSoonCount}</td><td className="is-num">{r.expiredCount}</td><td className="is-num">{r.pendingShoppingCount}</td>
            <td>{r.lineBound ? <span className="admin-tag admin-tag-bound">已綁定</span> : <span className="admin-null">未綁定</span>}</td>
            <td className="is-num">{r.pendingInvitationCount}</td><td className="is-time">{when(r.lastActiveAt,'active',true)}</td></>}
      </tr>)}</tbody>
    </table></div>
    <ul className="admin-cards" aria-label={caption}>{rows.map(r => <li key={r.id}>
      <button className="admin-mcard" {...row(r.id)}>
        <span className="admin-mcard-top"><span><span className="admin-mcard-title">{user(r) ? r.displayName : r.name}</span>
          <span className="admin-mcard-sub">{user(r) ? r.email : <>{r.memberCount} 位成員 · LINE {r.lineBound ? '已綁定' : '未綁定'}</>}</span>
        </span>{icon('chev')}</span>
        <span className="admin-mcard-stats">{user(r)
          ? <>家庭 {r.householdCount} · Session {r.activeSessionCount} · MCP {r.activeMcpTokenCount} · OAuth {r.activeOAuthGrantCount}</>
          : <>庫存 {n(r.activeInventoryCount)} · 即期 {r.expiringSoonCount} · 過期 {r.expiredCount} · 待買 {r.pendingShoppingCount} · 邀請 {r.pendingInvitationCount}</>}</span>
        <span className="admin-mcard-stats">最後活躍 {when(r.lastActiveAt,'active')}</span>
      </button></li>)}</ul>
    <p className="admin-footnote"><b>排序</b>：依建立時間新到舊；上線前建立（沒有時間紀錄）的資料排在最後。<b>上線前</b>：資料在後台統計上線前建立，未記錄時間。<b>—</b>／<b>尚無活動紀錄</b>：上線後尚未偵測到登入或操作。</p>
  </>;
}

export function List({data,view,q,change,selected,open,stale,clear}: {data: Listing; view: ListView; q: string; change: Change; clear: () => void}
  & Pick<DirectoryProps,'selected'|'open'|'stale'>) {
  const {page,items,total,pageSize} = data;
  const pages = Math.ceil(total/pageSize), start = (page-1)*pageSize+1;
  const noun = nouns[view];
  if (!total) return <div className="admin-empty admin-wrap" role="status">{q ? <>
    {icon('search')}<strong>找不到符合「{q}」的{noun}</strong>
    <p>可用{view === 'users' ? ' email 或顯示名稱' : '家庭名稱'}的一部分搜尋，不分大小寫。</p>
    {/* An earlier query's empty result must not clear the query now loading or that failed to load (MF-9). */}
    <button className="admin-btn admin-btn-secondary" aria-disabled={stale || undefined} onClick={() => { if (!stale) clear(); }}>清除搜尋</button></>
    : <><strong>目前沒有{noun}</strong>
    <p>{view === 'audit-logs' ? '管理員執行強制登出或撤銷後，會在這裡留下紀錄。' : '有新的'+noun+'建立後會出現在這裡。'}</p></>}</div>;
  return <><p className="admin-sr" role="status">共 {total} {view === 'users' ? '位' : '筆'}{noun}</p>
    {view === 'audit-logs' ? <Audit items={items as AuditLog[]} caption={'稽核紀錄，第 '+page+' 頁'}/>
      : <Directory view={view} rows={items as DirectoryProps['rows']} selected={selected} open={open} page={page} stale={stale}/>}
    <nav className="admin-pager" aria-label="分頁"><span className="admin-pager-info">第 {n(start)}–{n(start+items.length-1)} 筆，共 {n(total)} 筆</span>
      <div className="admin-pager-btns">
        <button className="admin-btn admin-btn-secondary" disabled={page <= 1} aria-disabled={stale || undefined} aria-label="上一頁"
          onClick={() => { if (!stale) change(q,page-1,false); }}>{icon('prev')}</button>
        <span className="admin-pager-page" aria-current="page">{page} / {pages}</span>
        <button className="admin-btn admin-btn-secondary" disabled={page >= pages} aria-disabled={stale || undefined} aria-label="下一頁"
          onClick={() => { if (!stale) change(q,page+1,false); }}>{icon('chev')}</button>
      </div></nav></>;
}
