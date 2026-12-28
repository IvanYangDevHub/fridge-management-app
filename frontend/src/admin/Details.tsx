import type { ReactNode } from 'react';
import type { Detail } from './api';
import { tokenAction, grantAction, inviteAction, sessionAction, type Action } from './actions';
import { dt, when, PRE, PRE_HELP, n, shortId } from './format';

function section(title: string, children: ReactNode, count?: number) {
  return <section className="admin-dsec" aria-label={title}>
    <div className="admin-dsec-head"><h3>{title}</h3>
      {count !== undefined && <span className="admin-dsec-count">{count} 筆</span>}</div>
    {children}
  </section>;
}
function item(id: string, title: ReactNode, meta: ReactNode, control?: ReactNode) {
  return <li key={id}><div className="admin-item-main"><span className="admin-item-title">{title}</span>
    <p className="admin-item-meta">{meta}</p></div>{control}</li>;
}
function list(title: string, entries: ReactNode[], empty: string) {
  return section(title, entries.length ? <ul className="admin-items">{entries}</ul> : <p className="admin-none">{empty}</p>,entries.length);
}
const expiry = (date: string|null) => date ? dt(date) : '—（無活躍 Session）';
const stat = (label: string, value: number) => <div className="admin-stat"><dt>{label}</dt><dd>{n(value)}</dd></div>;
function role(role: string, label: string|null) {
  return <span className={'admin-tag'+(role === 'owner' ? ' admin-tag-owner' : '')}>
    {role === 'owner' ? '擁有者' : role === 'member' ? '成員' : role}{label && ' · '+label}</span>;
}

export function Details({data:d, locked, ask, note}: {data: Detail; locked: boolean; ask: (a: Action) => void; note: string}) {
  const button = (action: Action, label = '撤銷') =>
    <button className="admin-btn admin-btn-danger-quiet" disabled={locked} data-action={action.id}
      onClick={() => ask(action)}>{label}</button>;
  return <>
    {section('基本資料', <dl className="admin-dl">
      <dt>{'sessions' in d ? '使用者' : '家庭'} ID</dt><dd className="admin-mono" title={d.id}>{shortId(d.id)}</dd>
      <dt>建立時間</dt><dd>{when(d.createdAt,'created')}{!d.createdAt && <small>{PRE_HELP}</small>}</dd>
      <dt>最後活躍</dt><dd>{when(d.lastActiveAt,'active')}
        {!d.lastActiveAt && 'sessions' in d && <small>上線後尚未偵測到登入、Session 或 API 活動。</small>}</dd>
      {'line' in d && <><dt>LINE 通知</dt><dd>{d.line.isBound ? <>
        <span className="admin-tag admin-tag-bound">已綁定</span>
        <small>綁定時間：{d.line.boundAt ? dt(d.line.boundAt) : PRE}
          {d.line.bindingCount > 1 && <>（最近一次，共 {d.line.bindingCount} 個綁定）</>}</small></> : '未綁定'}</dd></>}
    </dl>)}
    {'sessions' in d ? <>
      {list('所屬家庭', d.households.map(m => item(m.householdId,<>{m.householdName}{role(m.role,m.roleLabel)}</>,
        <>加入 {when(m.joinedAt,'created')}</>)), '尚未加入任何家庭。')}
      {section('登入 Session', <>
        <dl className="admin-dl"><dt>活躍 Session</dt><dd><b>{d.sessions.activeCount}</b> 個</dd>
          <dt>最近到期</dt><dd>{expiry(d.sessions.nextExpiresAt)}</dd>
          <dt>最晚到期</dt><dd>{expiry(d.sessions.latestExpiresAt)}</dd></dl>
        <div className="admin-support"><p>帳號疑似遭盜用或裝置遺失時使用。所有裝置會被登出，需要重新以 Google 登入。</p>
          {button(sessionAction(d),'強制登出全部 Session')}{note && <p role="note">{note}</p>}</div>
      </>)}
    </> : <>
      {section('庫存與採買彙總', <>
        <h4 className="admin-statgroup">庫存</h4><dl className="admin-stats">
          {stat('有效庫存',d.inventory.activeCount)}{stat('即期 3 天內',d.inventory.expiringSoonCount)}
          {stat('已過期',d.inventory.expiredCount)}{stat('已消耗',d.inventory.consumedCount)}</dl>
        <h4 className="admin-statgroup">採買</h4><dl className="admin-stats">
          {stat('待買',d.shopping.pendingCount)}{stat('已購',d.shopping.completedCount)}</dl>
        <p className="admin-none">僅顯示數量；系統管理不提供食材或採買品項明細。即期與過期依台北時間今天計算。</p>
      </>)}
      {list('成員',d.members.map(m => item(m.userId,<>{m.displayName}{role(m.role,m.roleLabel)}</>,
        <>{m.email} · 加入 {when(m.joinedAt,'created')}</>)), '沒有成員。')}
      {list('待處理邀請',d.pendingInvitations.map(i => item(i.id,i.invitedEmail,
        <>建立 {when(i.createdAt,'created')} · 到期 {dt(i.expiresAt)}</>,button(inviteAction(i),'撤銷邀請'))),'沒有待處理的邀請。')}
    </>}
    {list('MCP Token',d.mcpTokens.map(t => item(t.id,<>{t.name}<span className="admin-tag admin-mono">{t.tokenPrefix}…</span></>,
      <>{'householdName' in t ? t.householdName : t.userEmail} · 建立 {dt(t.createdAt)} · 最近使用 {when(t.lastUsedAt,'used')}</>,
      button(tokenAction(t)))),'沒有有效的 MCP Token。')}
    {list('OAuth 授權',d.oauthGrants.map(g => item(g.grantId,g.clientName,
      <>{'householdName' in g ? g.householdName : g.userEmail} · 授權 {dt(g.createdAt)} · 最近使用 {when(g.lastUsedAt,'used')}</>,
      button(grantAction(g)))),'沒有有效的 OAuth 授權。')}
  </>;
}
