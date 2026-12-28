import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useSearchParams } from 'react-router';
import type { Session } from '../AuthApp';
import { icon } from './icons';
import { UNAUTHORIZED_EVENT } from '../network';
import { listUrl, normQ, parsePage, transport, type Api, type Overview } from './api';
import { Dashboard } from './Overview';
import { type Change, type Listing, type Query, List, Search } from './Lists';
import { Skeleton, fmtTime } from './format';
import { Modal } from './Modal';
import { Drawer } from './Drawer';
import './admin.css';

const views = [
  ['overview','數據總覽','總覽','overview','/admin','全站彙總指標，不含任何家庭的食材或採買明細'],
  ['users','使用者管理','使用者','users','/admin/users','查詢帳號、所屬家庭與登入授權狀態'],
  ['households','家庭管理','家庭','home','/admin/households','僅顯示家庭中繼資料與彙總數量，不含食材或採買品項'],
  ['audit-logs','稽核紀錄','稽核','log','/admin/audit-logs','所有管理員支援操作，依時間新到舊（台北時間），每頁 20 筆'],
] as const;
type View = typeof views[number];
type Props = {session: Session; isCurrent: () => boolean; onMismatch: (serverUserId: string) => void; onForbidden: () => void; mounted: (yes: boolean) => void};

export function params(q: string,page: number) {
  const result = new URLSearchParams();
  if (q) result.set('q',q);
  if (page > 1) result.set('page',String(page));
  return result;
}
export function normalizeSearch(view: Query['view'], search: URLSearchParams) {
  const q = view === 'users' || view === 'households' ? normQ(search.get('q')) : '';
  const page = view === 'overview' ? 1 : parsePage(search.get('page'));
  return {view,q,page};
}

export default function AdminApp({session,isCurrent,onMismatch,onForbidden,mounted}: Props) {
  const {pathname,search} = useLocation();
  const [api] = useState(() => transport(session.userId,isCurrent,onMismatch,onForbidden));
  const [menu,setMenu] = useState(false);
  const [online,setOnline] = useState(navigator.onLine);
  const [notice,announce] = useState('');
  const route = views.find(v => v[4] === pathname);
  const [query,setQuery] = useSearchParams();
  useLayoutEffect(() => {
    api.start();
    mounted(true);
    const update = () => setOnline(navigator.onLine);
    window.addEventListener('online',update);
    window.addEventListener('offline',update);
    window.addEventListener(UNAUTHORIZED_EVENT,api.stop);
    const title = document.title, overflow = document.body.style.overflow;
    return () => {
      window.removeEventListener('online',update);
      window.removeEventListener('offline',update);
      window.removeEventListener(UNAUTHORIZED_EVENT,api.stop);
      api.stop();
      mounted(false);
      document.title = title;
      document.body.style.overflow = overflow;
    };
  }, []);
  useLayoutEffect(() => { setMenu(false); },[pathname,search]);
  if (!route) return <Navigate replace to="/admin"/>;
  const [view,,short] = route;
  const normalized = normalizeSearch(view,query);
  const canonical = params(normalized.q,normalized.page).toString();
  if (canonical !== search.slice(1)) return <Navigate replace to={{pathname,search:canonical}}/>;
  const navLink = ([key,title,label,mark,path]: View, compact: boolean) =>
    <Link key={key} to={path} aria-current={view === key ? 'page' : undefined} onClick={() => setMenu(false)}>
      {icon(mark)}<span>{compact ? label : title}</span></Link>;
  const badge = <span className="admin-badge-sys">{icon('shield')}系統管理</span>;
  const sidebar = (sheet: boolean) => <nav className="admin-sidebar" aria-label="系統管理">
    {sheet && <div className="admin-navsheet-close"><button className="admin-iconbtn" aria-label="關閉選單" onClick={() => setMenu(false)}>{icon('x')}</button></div>}
    <div className="admin-brand"><span className="admin-brand-name">鮮日子</span>{badge}</div>
    <ul className="admin-nav">{views.map(v => <li key={v[0]}>{navLink(v,false)}</li>)}</ul>
    <div className="admin-side-foot"><p className="admin-side-who"><strong>{session.displayName}</strong>{session.email}</p>
      <Link className="admin-back" to="/today">{icon('back')}返回鮮日子</Link></div></nav>;
  return <div className="admin-root">
    {/* A native #hash jump would add a history entry React Router has no index for, and a later POP across it could not be
        blocked mid-revocation; focusing main directly keeps the link's behaviour without touching history. */}
    <a className="admin-skip" href="#admin-main" onClick={event => {
      event.preventDefault();
      document.getElementById('admin-main')!.focus();
    }}>跳到主要內容</a>
    <div className="admin-shell">{sidebar(false)}<div className="admin-col">
      <header className="admin-topbar">
        <button className="admin-iconbtn admin-menu-btn" aria-label="開啟選單" aria-haspopup="dialog" onClick={() => setMenu(true)}>{icon('menu')}</button>
        <div className="admin-topbar-title">{badge}<span>{short}</span></div>
        <Link className="admin-back" to="/today" aria-label="返回鮮日子">{icon('back')}<span>鮮日子</span></Link>
      </header>
      <main id="admin-main" tabIndex={-1} className="admin-main"><div className="admin-main-inner">
        <Page key={view} api={api} route={route} query={normalized} change={(q,page,replace) => setQuery(params(q,page),{replace})}
          online={online} announce={announce}/>
      </div></main>
    </div><nav className="admin-tabbar" aria-label="系統管理分頁">{views.map(v => navLink(v,true))}</nav></div>
    {menu && <Modal id="navsheet" close={() => setMenu(false)} restore=".admin-menu-btn">{sidebar(true)}</Modal>}
    <div className="admin-sr" aria-live="polite">{notice}</div>
  </div>;
}

type PageProps = {api: Api; route: View; query: Query; change: Change; online: boolean;
  announce: (text: string) => void};

function Page({api,route,query,change,online,announce}: PageProps) {
  const {view,q,page} = query;
  const {pathname,search} = useLocation();
  const [selected,select] = useState('');
  useLayoutEffect(() => { select(''); },[pathname,search]);
  // A refresh that finds the page out of range while a drawer is open (another admin removed its last rows mid-revocation)
  // keeps the drawer and its feedback: moving the URL would unmount it, so the replace to the last page waits for it to close.
  const drawerOpen = useRef(selected);
  drawerOpen.current = selected;
  const [lastPage,setLastPage] = useState<{url: string; page: number}>();
  const [,title,,,,subtitle] = route;
  // The requested range: a failed switch keeps it (so 重試 repeats that request) while the last chart stays visible.
  const [days,setDays] = useState(14);
  const [resetId,setResetId] = useState(0);
  const [loaded,setLoaded] = useState<{url: string; q: string; data: Overview|Listing; updated: string}>();
  const [error,setError] = useState(0);
  const rejectedUrl = useRef<string | null>(null);
  const [busy,setBusy] = useState(false);
  const url = view === 'overview' ? '/api/admin/overview?days='+days : listUrl(`/api/admin/${view}`,{q,page});
  // The query whose last successful rows were still on screen when the connection dropped (MF-10).
  const [held,setHeld] = useState<string | null>(null);
  const displayed = useRef<string | null>(null);
  // Page is keyed by view. Keep the last successful query together with its rows; a query navigated to while
  // offline never shows another query's rows, but rows already on screen stay when the connection drops.
  const unavailable = view !== 'overview' && loaded?.url !== url && (error === 400 || (!online && held !== url));
  const current = unavailable ? undefined : loaded;
  const data = current?.data;
  // Rows of an earlier query stay visible (and aria-busy) but can no longer open details or page (MF-9).
  const stale = current != null && current.url !== url;
  useLayoutEffect(() => { displayed.current = current ? url : null; });
  // The latest list read, and whether the current URL's list last loaded. A drawer opened while a read is still in flight
  // (the reconnect read, say) waits for it, or for whichever read replaced it, and stays locked unless it succeeds (MF-14).
  const listRead = useRef<Promise<boolean> | undefined>(undefined);
  const listOk = useRef(false);
  function refresh() {
    const read = readList();
    listRead.current = read;
    void read.then(ok => {
      if (listRead.current !== read) return;
      listRead.current = undefined;
      listOk.current = ok;
    });
    return read;
  }
  async function settled() {
    while (listRead.current) await listRead.current;
    return listOk.current;
  }
  async function readList() {
    if (rejectedUrl.current === url) return false;
    setBusy(true);
    setError(0);
    const answer = await api.request<Overview|Listing>(url,'page');
    if (!answer) return false;
    setBusy(false);
    if (answer.status === 400) rejectedUrl.current = url;
    if (answer.status !== 200) {
      setError(answer.status || 500);
      return false;
    }
    const result = answer.body!;
    // The route says whether this is a listing: a validated listing may carry extra fields such as `series`.
    const last = view === 'overview' ? page : Math.max(1,Math.ceil((result as Listing).total/(result as Listing).pageSize));
    const beyond = page > last && !(result as Listing).items.length;
    if (beyond && !drawerOpen.current) {
      change(q,last,true);
      return false;
    }
    setLastPage(beyond ? {url,page:last} : undefined);
    // An out-of-range page has no valid range to show ("第 21–20 筆", "2 / 1"): the rows last shown stay until the drawer
    // closes and the last page loads, locked as stale once the URL moves there (MF-15).
    if (beyond) return true;
    setLoaded({url,q,data:result,updated:fmtTime.format(new Date())});
    return true;
  }
  useLayoutEffect(() => {
    document.title = title+' · 系統管理 · 鮮日子';
    window.scrollTo(0,0);
    document.getElementById('page-title')!.focus();
  }, []);
  useLayoutEffect(() => {
    api.start();
    rejectedUrl.current = null;
    listOk.current = false;
    setLastPage(undefined);
    if (navigator.onLine) void refresh();
    else {
      setBusy(false);
      setError(0);
    }
    return () => api.cancel('page');
  },[url]);
  useLayoutEffect(() => {
    if (!selected && lastPage?.url === url) change(q,lastPage.page,true);
  },[selected,lastPage]);
  useLayoutEffect(() => {
    // A list read still in flight when the connection drops is abandoned, so a late answer can neither replace the
    // held rows nor lift their stale lock while offline; reconnecting re-reads the current URL. POSTs use no slot.
    const disconnected = () => {
      setHeld(displayed.current);
      api.cancel('page');
      setBusy(false);
    };
    window.addEventListener('offline',disconnected);
    return () => window.removeEventListener('offline',disconnected);
  }, []);
  useLayoutEffect(() => {
    const connected = async () => {
      if (!selected && error !== 400) announce(await refresh() ? '已恢復連線，資料已重新整理' : '已恢復連線，但資料未能重新整理');
    };
    window.addEventListener('online',connected);
    return () => window.removeEventListener('online',connected);
  },[url,selected,error]);

  function reset() {
    setResetId(id => id+1);
    rejectedUrl.current = null;
    if (days !== 14) setDays(14);
    else if (q || page !== 1) change('',1,true);
    else void refresh();
    (document.getElementById('admin-q') ?? document.getElementById('page-title')!).focus();
  }
  // The search box × and an empty result's 清除搜尋 share this: the reset also drops a draft and its debounce
  // when the URL already shows the default query.
  function clear() {
    setResetId(id => id+1);
    if (q) change('',1,true);
    document.getElementById('admin-q')!.focus();
  }
  function changeDays(nextDays: number) {
    if (!navigator.onLine) return;
    // Choosing the range that just failed again retries it; the pressed button still marks the range on screen.
    if (nextDays !== days) setDays(nextDays);
    else if (error) void refresh();
  }
  let body: ReactNode;
  // The route, not the answer's keys, says which renderer applies: a validated listing may carry extra fields.
  if (data && view === 'overview') body = <Dashboard data={data as Overview} online={online} change={changeDays} busy={busy}/>;
  else if (view !== 'overview' && current) body = <>
    {stale && <div className="admin-banner admin-banner-info admin-stale" role="status">{icon('info')}<div className="admin-banner-text">
      <strong>{busy ? '正在載入目前的查詢結果' : '目前的查詢結果尚未載入'}</strong>
      下方為前次查詢的結果，與目前的搜尋或頁碼不符；更新完成前無法開啟詳情或換頁。</div></div>}
    <section className={'admin-card admin-tablecard'+(stale ? ' is-stale' : '')} aria-busy={busy}>
      <List view={view} data={current.data as Listing} q={current.q} change={change} selected={selected} open={select}
        stale={stale} clear={clear}/></section></>;
  return <>
    {!online && <div className="admin-banner admin-banner-warn" role="status">{icon('offline')}<div className="admin-banner-text">
      <strong>目前離線</strong>
      {data ? '畫面顯示離線前載入的資料，可能不是最新；' : <div>目前無法載入資料（離線）</div>}
      撤銷等支援動作已暫停，恢復連線後會自動重新整理。</div></div>}
    <div className="admin-pagehead"><div><h1 id="page-title" tabIndex={-1}>{title}</h1><p>{subtitle}</p></div>
      <div className="admin-pagehead-tools">{current && <span className="admin-updated">更新於 {current.updated}</span>}
        <button className="admin-btn admin-btn-secondary" disabled={!online || busy || error === 400} onClick={() => void refresh()}>
          {busy ? <span className="admin-spinner"/> : icon('refresh')}重新整理</button></div></div>
    {(view === 'users' || view === 'households') && <Search resetId={resetId} query={query} change={change} clear={clear} drawerOpen={!!selected}/>}
    {!!error && <div className="admin-banner admin-banner-error" role="alert">{icon('alert')}{error === 400 ? <>
      <div className="admin-banner-text"><strong>查詢條件無法使用</strong>搜尋字詞或頁碼不符合伺服器接受的格式。請重設搜尋與分頁後再查詢，系統不會自動重送相同條件。</div>
      <button className="admin-btn admin-btn-secondary" disabled={!online} onClick={reset}>重設搜尋與分頁</button></> : <>
      <div className="admin-banner-text"><strong>無法載入{title}</strong>伺服器暫時沒有回應，請稍後再試。已載入的資料尚未更新。</div>
      <button className="admin-btn admin-btn-secondary" disabled={!online} onClick={() => void refresh()}>重試</button></>}</div>}
    {!data && busy ? <Skeleton count={8} overview={view === 'overview'}/> : body}
    {selected && <Drawer key={selected} view={view} id={selected} close={() => select('')} api={api}
      refresh={refresh} settled={settled} busy={busy} online={online} announce={announce}/>}
  </>;
}
