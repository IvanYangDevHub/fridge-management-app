// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import {act,cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import { MemoryRouter, createMemoryRouter, RouterProvider } from 'react-router';
import {afterEach,beforeEach,expect,test,vi} from 'vitest';
import {readCachedList,readOfflineHint,writeCachedList,writeOfflineHint} from '../offlineData';
import AuthApp, {isSession} from '../AuthApp';
import AdminApp, {normalizeSearch} from './AdminApp';
import {adminFlag,entryKind,AdminChunkBoundary,Gate} from '../adminEntry';
import {clampPageSize,listUrl,normQ,parsePage,transport,validRead,type UserDetail,type HouseholdDetail} from './api';
import {dt,pct,rangeLabel,shortId,when} from './format';
import {yScale} from './Overview';
import {Dashboard} from './Overview';
import {inviteAction,sessionAction,grantAction,tokenAction,reconcile,outcomeOf} from './actions';
import { getRole, findRole } from '../test/roles';

const id = '3f496cf5-7f40-497e-a375-34d74631aad0';
const email = 'ops@example.org';
const admin = {userId:id, email, displayName:'管理員',avatarId:'milk',canClaimLegacy:false,isAdmin:true};
const now = '2026-12-28T16:00:00Z';
const base = {id,createdAt:null,lastActiveAt:null};
const role = {role:'owner',roleLabel:'爸爸',joinedAt:null};
const profile = {displayName:'小文',avatarId:'milk',email};
const household = {householdId:id,householdName:'小家庭'};
const token = {id:crypto.randomUUID(),name:'測試連線',tokenPrefix:'fdm_abc',createdAt:now,lastUsedAt:null};
const grant = {grantId:crypto.randomUUID(),clientName:'測試應用',createdAt:now,lastUsedAt:now};
const owner = {userId:id,userEmail:email};
const user: UserDetail = {...base,...profile,sessions:{activeCount:1,nextExpiresAt:now,latestExpiresAt:now},
  households:[{...household,...role}],mcpTokens:[{...token,...household}],oauthGrants:[{...grant,...household}]};
const home: HouseholdDetail = {...base,name:'小家庭',inventory:{activeCount:2,expiringSoonCount:1,expiredCount:1,consumedCount:1},
  shopping:{pendingCount:1,completedCount:0},line:{isBound:true,bindingCount:2,boundAt:null},
  members:[{...profile,...role,userId:id}],pendingInvitations:[{id:crypto.randomUUID(),invitedEmail:'invite@example.org',createdAt:null,expiresAt:now}],
  mcpTokens:[{...token,...owner}],oauthGrants:[{...grant,...owner}]};
const rows = {
  users:{...base,...profile,householdCount:1,activeSessionCount:1,activeMcpTokenCount:1,activeOAuthGrantCount:1},
  households:{...base,name:'小家庭',lineBound:true,memberCount:1,activeInventoryCount:2,expiringSoonCount:1,expiredCount:1,pendingShoppingCount:1,pendingInvitationCount:1},
};
const audit = ['revoke_user_sessions','revoke_mcp_token','revoke_oauth_grant','revoke_invitation','unknown'].map((action,i) => ({
  id:crypto.randomUUID(),actorUserId:i ? id : null,actorEmail:email,action,targetType:['user','mcp_token','oauth_grant','invitation','new'][i],
  targetId:id,summary:'測試摘要',createdAt:now,
}));
function overview(days: 14|30, active = days as number) {
  return {days,series:Array.from({length:days},(_,i) => ({date:'2026-12-'+String(i+1).padStart(2,'0'),
    newUsers:Number(i<active),newHouseholds:0,activeHouseholds:Number(i<active)})),recentAuditLogs:active ? audit : [],
    kpis:{totalUsers:active,newUsers7d:0,newUsers30d:active,totalHouseholds:active,newHouseholds7d:0,newHouseholds30d:0,
      activeHouseholds7d:0,activeHouseholds30d:active,activeInventoryCount:active,expiringSoonInventoryCount:0,expiredInventoryCount:0,
      pendingShoppingCount:0,lineBoundHouseholdsCount:0,mcpEnabledHouseholdsCount:0,mcpActiveHouseholds7d:active}};
}
/** Round 33: the same overview with its series dated back from `end`, so the last point (today) can be any calendar day. */
const dated = (days: 14|30, end: string) => ({...overview(days),series:overview(days).series.map((point,i) => ({...point,
  date:new Date(Date.parse(end)-(days-1-i)*864e5).toISOString().slice(0,10)}))});
const misdated = (date: string) => ({...overview(14),series:overview(14).series.map((point,i) => i === 13 ? {...point,date} : point)});
const json = (data: unknown,status=200) => new Response(JSON.stringify(data),{status});
let get: (url:string) => Response|Promise<Response>;
let post: () => Response|Promise<Response>;
let detail: UserDetail|HouseholdDetail;
let pageStatus: number;
let session: typeof admin|null;
let detailStatus: number;
const fetcher = vi.fn(async (path:string,options?:RequestInit) => options?.method === 'POST' ? post() : get(path));
function handle(path:string) {
  if (path.endsWith('/config')) return json({mode:'phase-two',googleClientId:'app'});
  if (path.endsWith('/session')) return json(session,session ? 200 : 401);
  if (!path.startsWith('/api/admin/')) return json([]);
  if (path.endsWith(id)) return json(detail,detailStatus);
  const url = new URL(path,location.origin);
  const view = url.pathname.split('/').at(-1)!;
  const page = Number(url.searchParams.get('page') ?? 1); // PR #72 defaults an omitted page to 1
  if (view === 'overview') return json(overview(Number(url.searchParams.get('days')) as 14|30),pageStatus);
  const empty = url.searchParams.get('q') === 'none';
  const items = view === 'audit-logs' ? audit : [rows[view as keyof typeof rows]];
  return json({page,pageSize:20,total:empty ? 0 : 21,items:empty || page>2 ? [] : items},pageStatus);
}
const mounted = vi.fn();
function start(path='/admin/users') {
  const router = createMemoryRouter([{path:'*',element:
    <AdminApp session={admin} mounted={mounted} isCurrent={() => true} onMismatch={vi.fn()} onForbidden={vi.fn()}/>}],{initialEntries:[path]});
  render(<RouterProvider router={router}/>);
  return router;
}
function auth(path='/admin/users') {
  history.replaceState({},'',path);
  return render(<AuthApp/>);
}
const click = (text:string) => fireEvent.click(screen.getAllByText(text)[0]);
const button = (name:string) => getRole('button', {name});
const drawerElement = () => document.getElementById('drawer')!;
const drawer = () => within(drawerElement());
const ask = (index=0) => fireEvent.click(document.querySelectorAll('[data-action]')[index]);
const send = () => fireEvent.click(document.querySelector('.admin-btn-danger')!);
const escape = () => fireEvent.keyDown(document,{key:'Escape'});
const posts = () => fetcher.mock.calls.filter(([,o]) => o?.method === 'POST');
function connection(online:boolean) {
  vi.spyOn(navigator,'onLine','get').mockReturnValue(online);
  fireEvent(window,new Event(online ? 'online':'offline'));
}
/**
 * The offline Gate, once its effect has run: that effect focuses the title and then listens for `online`, so a test
 * that reconnects right after finding the text cannot fire the event before anything listens for it.
 */
async function offlineGate() {
  await screen.findByText('系統管理需要網路連線');
  await waitFor(() => expect(document.getElementById('gate-title')).toHaveFocus());
}
async function open(house=false,mobile=false) {
  const nodes = await screen.findAllByText(house ? '小家庭':'小文');
  fireEvent.click(nodes[Number(mobile)]);
  await screen.findByText('基本資料');
}
const ready = () => waitFor(() => expect(document.querySelector('[data-action]')).toBeEnabled());
beforeEach(() => {
  vi.stubGlobal('ResizeObserver',class {
    constructor(private callback: (entries:unknown[])=>void){}
    observe(){ this.callback([{contentRect:{width:320}}]); }
    disconnect(){}
  });
  vi.stubGlobal('fetch',fetcher);
  session = admin;
  get = handle;
  detail = structuredClone(user);
  detailStatus = pageStatus = 200;
  post = () => json({revokedCount:1});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
  localStorage.clear();
  sessionStorage.clear();
});

test('台北日曆、null、百分比與刻度',() => {
  expect(dt(now)).toBe('2026/12/29 00:00');
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-31T15:59:00Z'));
  expect(rangeLabel(7)).toBe('12/25–12/31');
  vi.setSystemTime(new Date('2026-12-31T16:00:00Z'));
  expect(rangeLabel(30)).toBe('12/3–1/1');
  expect(rangeLabel(14)).toBe('12/19–1/1');
  expect(shortId('abc')).toBe('abc');
  for (const kind of ['active','created','used'] as const) for (const compact of [false,true]) {
    expect(when(null,kind,compact)).toBeTruthy();
    expect(when(now,kind,compact)).toBeTruthy();
  }
  expect(pct(1,3)).toBe('33.3%');
  expect(pct(0,0)).toBe('—');
  expect([0,3,4,5,17,250,NaN].map(x => yScale(x).top)).toEqual([4,4,4,6,20,300,4]);
});
test('URL 清洗與 API 參數',() => {
  for (const value of ['0','-1','1.5','abc','','01','1000000',null]) expect(parsePage(value)).toBe(1);
  expect(normQ('x'.repeat(101))).toHaveLength(100);
  expect([0,1.8,99,NaN].map(clampPageSize)).toEqual([1,1,50,20]);
  expect(listUrl('/api/admin/users',{page:1})).toBe('/api/admin/users?page=1&pageSize=20');
  expect(listUrl('/api/admin/audit-logs',{q:'a',page:2})).not.toContain('q=');
  for (const view of ['users','households','audit-logs','overview'] as const) {
    expect(normalizeSearch(view,new URLSearchParams('q=A%00B&q=C&page=2&page=3'))).toEqual({view,
      q:['users','households'].includes(view)?'AB':'',page:view==='overview'?1:2});
  }
});
test('總覽 14/30 日、鍵盤與觸控讀值、稽核分頁',async () => {
  start('/admin');
  await screen.findByText('每日趨勢');
  expect(document.querySelectorAll('.admin-kpi')).toHaveLength(8);
  const readout = document.querySelector('#chart-readout')!;
  const chart = document.querySelector('.admin-chart')!;
  expect(chart.querySelectorAll('polyline')).toHaveLength(3);
  expect(chart.querySelector('polyline')!.getAttribute('points')!.split(' ')).toHaveLength(14);
  for (const key of ['Home','ArrowRight','ArrowLeft','End','Enter']) fireEvent.keyDown(chart,{key});
  fireEvent.pointerDown(chart,{clientX:30});
  expect(readout).toHaveTextContent('12/1（');
  fireEvent.pointerMove(chart,{clientX:320});
  expect(readout).toHaveTextContent('今天');
  expect(document.querySelector('#chart-readout')).toBe(readout);
  click('30 天');
  await waitFor(() => expect(document.querySelector('polyline')!.getAttribute('points')!.split(' ')).toHaveLength(30));
  click('表格檢視');
  expect(document.querySelectorAll('.admin-table-trend tbody tr')).toHaveLength(30);
  click('圖表檢視');
  click('檢視全部稽核紀錄');
  await screen.findByText('1 / 2');
  fireEvent.click(button('下一頁'));
  await screen.findByText('2 / 2');
  fireEvent.click(button('上一頁'));
  await screen.findByText('1 / 2');
  expect(screen.getAllByText('帳號已刪除')).toHaveLength(1);
});
test('閏日 2028-02-29 為今天的總覽照常顯示星期與統計區間',async () => {
  get = url => url.startsWith('/api/admin/overview') ? json(dated(14,'2028-02-29')) : handle(url);
  start('/admin');
  expect(await screen.findByText(/近 14 天（2\/16–2\/29，含今天）/)).toBeInTheDocument();
  click('表格檢視');
  const rows = document.querySelectorAll('.admin-table-trend tbody th');
  expect([rows[0].textContent,rows[13].textContent]).toEqual(['2/29（二）','2/16（三）']);
  expect(screen.queryByRole('alert')).toBeNull();
});
test('零值與單筆稀少趨勢',() => {
  const dashboard = (days:number,active:number) => <MemoryRouter><Dashboard online busy={false} change={vi.fn()}
    data={{...overview(14,active),series:overview(14,active).series.slice(0,days)}}/></MemoryRouter>;
  const view = render(dashboard(14,0));
  expect(screen.getByText('趨勢資料累積中')).toBeVisible();
  expect(document.body).not.toHaveTextContent(/NaN|Infinity/);
  view.rerender(dashboard(1,1));
  expect(screen.getByText(/少數幾天/)).toBeVisible();
});
test('開啟抽屜會取消待提交的搜尋並還原查詢',async () => {
  const router = start('/admin/users?q=abc');
  const [row] = await screen.findAllByText('小文');
  const input = screen.getByRole('searchbox');
  vi.useFakeTimers();
  fireEvent.change(input,{target:{value:'pending'}});
  fireEvent.click(row);
  await act(() => vi.advanceTimersByTimeAsync(310));
  expect(screen.getByText('基本資料')).toBeInTheDocument();
  expect(input).toHaveValue('abc');
  expect(router.state.location.search).toBe('?q=abc');
  expect(fetcher.mock.calls.some(([path]) => path.includes('q=pending'))).toBe(false);
});

test('抽屜重連時不重送已被 400 拒絕的清單查詢',async () => {
  start('/admin/users?q=abc');
  await open();
  pageStatus = 400;
  connection(false);
  connection(true);
  await screen.findByText('查詢條件無法使用');
  fetcher.mockClear();
  connection(false);
  await act(async () => connection(true));
  expect(fetcher.mock.calls.map(([path]) => path)).toEqual(['/api/admin/users/'+id]);
});

test('搜尋停頓後保留尾端空白，直到明確提交',async () => {
  const router = start();
  await screen.findByText('1 / 2');
  const input = screen.getByRole<HTMLInputElement>('searchbox');
  vi.useFakeTimers();
  async function type(text: string, expected: string) {
    fireEvent.change(input,{target:{value:input.value + text}});
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(new URLSearchParams(router.state.location.search).get('q')).toBe(expected);
    expect(new URL(fetcher.mock.calls.at(-1)![0],location.href).searchParams.get('q')).toBe(expected);
  }
  await type('Jane ','Jane');
  expect(input).toHaveValue('Jane ');
  await type('Doe','Jane Doe');
  await type(' ','Jane Doe');
  expect(input).toHaveValue('Jane Doe ');
  fireEvent.submit(input.closest('form')!);
  expect(input).toHaveValue('Jane Doe');
});

test.each(['users','households'])('%s 搜尋、清除、IME、超界與分頁',async view => {
  start('/admin/'+view+'?q=&page=99');
  await screen.findByText('2 / 2');
  const input = screen.getByRole('searchbox');
  const edit = (value:string) => fireEvent.change(input,{target:{value}});
  vi.useFakeTimers();
  edit('cancel');
  fireEvent.compositionStart(input);
  edit('拼');
  fireEvent.keyDown(input,{key:'Enter',keyCode:229});
  fireEvent.submit(input.closest('form')!);
  await act(() => vi.advanceTimersByTimeAsync(310));
  expect(fetcher).toHaveBeenCalledTimes(2);
  fireEvent.compositionEnd(input);
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(fetcher.mock.calls.at(-1)![0]).toContain('q=%E6%8B%BC');
  vi.useRealTimers();
  edit('none');
  fireEvent.submit(input.closest('form')!);
  await screen.findByText(/找不到符合/);
  click('清除搜尋');
  expect(input).toHaveFocus();
  await screen.findByText('1 / 2');
  edit('x');
  fireEvent.click(button('清除搜尋'));
  fireEvent.keyDown(input,{key:'a'});
  fireEvent.keyDown(input,{key:'Enter'});
  fireEvent.click(button('下一頁'));
  await screen.findByText('2 / 2');
});
test('換頁載入與失敗時保留舊列，重試載入目標頁',async () => {
  start();
  await screen.findByText('1 / 2');
  const pending = defer();
  get = () => pending.promise;
  fireEvent.click(button('下一頁'));
  const list = document.querySelector('.admin-tablecard')!;
  expect(list).toHaveAttribute('aria-busy','true');
  expect(list).toHaveTextContent('小文');
  expect(list).toHaveTextContent('1 / 2');
  expect(screen.queryByText('正在載入…')).toBeNull();
  await act(async () => pending.resolve(json({},500)));
  expect(screen.getByRole('alert')).toHaveTextContent('無法載入使用者管理');
  expect(list).toHaveAttribute('aria-busy','false');
  expect(list).toHaveTextContent('1 / 2');
  expect(list).toHaveTextContent('小文');
  expect(screen.queryByText('正在載入…')).toBeNull();
  get = handle;
  click('重試');
  await screen.findByText('2 / 2');
});

test('搜尋失敗保留原查詢空結果，離線換詞後重連只顯示目前查詢',async () => {
  const router = start('/admin/users?q=none');
  await screen.findByText(/找不到符合/);
  pageStatus = 500;
  await act(async () => {await router.navigate('?q=new');});
  await screen.findByRole('alert');
  expect(screen.getByText(/找不到符合「none」/)).toBeVisible();
  pageStatus = 200;
  click('重試');
  await screen.findByText('1 / 2');
  connection(false);
  await act(async () => {await router.navigate('?q=none');});
  expect(screen.queryAllByText('小文')).toHaveLength(0);
  expect(screen.queryByText('正在載入…')).toBeNull();
  connection(true);
  await screen.findByText(/找不到符合「none」/);
});

test.each(['/admin/households','/admin'])('抽屜開啟時回到 %s 不傳送舊 ID',async path => {
  const router = start(path);
  await act(async () => {await router.navigate('/admin/users');});
  await open();
  fetcher.mockClear();
  await act(async () => {await router.navigate(-1);});
  expect(router.state.location.pathname).toBe(path);
  expect(fetcher.mock.calls.map(([url]) => url)).not.toContainEqual(expect.stringContaining(id));
  expect(document.getElementById('drawer')).toBeNull();
  await act(async () => {await router.navigate(1);});
  expect(document.getElementById('drawer')).toBeNull();
});

test('400 重設、500 重試、網路中斷與空資料',async () => {
  pageStatus = 400;
  start('/admin/users?q=abc');
  await screen.findByText('查詢條件無法使用');
  connection(false);
  connection(true);
  expect(fetcher).toHaveBeenCalledTimes(1);
  pageStatus=500;
  click('重設搜尋與分頁');
  await screen.findByText('無法載入使用者管理');
  get = () => {throw new TypeError();};
  click('重試');
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
  get = () => json({items:[],page:1,pageSize:20,total:0});
  click('重新整理');
  await screen.findByText('目前沒有使用者');
});
test('導覽與無原生 dialog 的背景隔離、巢狀 Escape 和焦點還原',async () => {
  start();
  await screen.findByText('1 / 2');
  fireEvent.click(button('開啟選單'));
  fireEvent.click(button('關閉選單'));
  fireEvent.click(button('開啟選單'));
  escape();
  await open();
  expect(screen.getByText('小文',{selector:'h2'})).toHaveFocus();
  expect(document.querySelector('.admin-shell')).toHaveAttribute('aria-hidden');
  ask();
  expect(button('取消')).toHaveFocus();
  fireEvent.keyDown(document,{key:'Tab',shiftKey:true});
  expect(button('強制登出')).toHaveFocus();
  fireEvent.keyDown(document,{key:'Tab'});
  expect(button('取消')).toHaveFocus();
  document.getElementById('page-title')!.focus();
  expect(button('取消')).toHaveFocus();
  escape();
  expect(button('強制登出全部 Session')).toHaveFocus();
  fireEvent.click(document.querySelector('.admin-fallback-backdrop')!);
  expect(document.querySelector('dialog')).toBeNull();
  expect(document.body.style.overflow).toBe('');
});


test.each([
  ['sessions',0,'強制登出','已強制登出 1 個 Session'],
  ['mcp-tokens',1,'撤銷 Token','已撤銷 MCP Token'],
  ['oauth-grants',2,'撤銷授權','已撤銷 OAuth 授權'],
  ['invitations',0,'撤銷邀請','已撤銷邀請'],
] as const)('%s 確認目標、無 body、重複、404',async (path,index,cta,success) => {
  const house = path === 'invitations';
  const sessions = path === 'sessions';
  detail = house ? home : user;
  start(house ? '/admin/households' : '/admin/users');
  await open(house,true);
  for (const status of ['success','already','404']) {
    post = () => status === '404' ? json({},404) : json(sessions ? {revokedCount:Number(status === 'success')} :
      {revoked:true,alreadyRevoked:status === 'already'});
    ask(index);
    const modal = screen.getByRole('alertdialog');
    expect(modal).toHaveTextContent('實際執行異動時會寫入稽核紀錄');
    expect(modal).toHaveTextContent(house ? 'invite@example.org' : sessions ? email : '家庭 小家庭');
    fireEvent.click(within(modal).getByText(cta));
    await screen.findByText(status === 'success' ? success : status === '404' ? /找不到這個/ : sessions ? /目前沒有活躍中的/ : /先前已撤銷/);
    await ready();
    expect(posts().at(-1)![0]).toContain(sessions ? '/revoke-sessions' : '/'+path+'/');
    expect(posts().at(-1)![1]?.body).toBeUndefined();
    expect(document.getElementById('feedback')).toHaveFocus();
  }
});
test('家庭授權只顯示前綴與擁有者，409 同步新成員與邀請',async () => {
  detail = structuredClone(home);
  detail.oauthGrants.push({...detail.oauthGrants[0],grantId:crypto.randomUUID(),userEmail:'other@example.org'});
  start('/admin/households');
  await open(true);
  expect(drawer().getByText('fdm_abc…')).toBeVisible();
  expect(drawer().getByText('擁有者 · 爸爸')).toBeVisible();
  for (const i of [1,2,3]) {
    ask(i);
    expect(screen.getByRole('alertdialog')).toHaveTextContent('擁有者 '+(i===3?'other@example.org':email));
    click('取消');
  }
  ask();
  post = () => {
    detail = {...home, pendingInvitations:[],members:[{...home.members[0],displayName:'新成員',role:'member',roleLabel:null}]};
    return json({},409);
  };
  send();
  await screen.findByText('新成員');
  expect(screen.getByText('沒有待處理的邀請。')).toBeVisible();
  expect(document.querySelector('#feedback')).toHaveTextContent('成員與邀請清單已重新整理');
  expect(localStorage.length+sessionStorage.length).toBe(0);
});
test('初次 404 的清單更新晚於重新連線時保留最新詳情',async () => {
  start();
  const row=(await screen.findAllByText('小文'))[0];
  const pending=defer();
  get=p=>p.endsWith(id) ? json({},404) : pending.promise;
  fireEvent.click(row);
  await waitFor(()=>expect(fetcher).toHaveBeenCalledTimes(3));
  get=handle;
  connection(false);
  connection(true);
  await screen.findByText('基本資料');
  await act(async()=>pending.resolve(json({},500)));
  expect(drawer().queryByText('資料未能重新整理')).toBeNull();
  await ready();
});

test('初次詳情 404 要等清單更新成功才顯示已重新整理',async () => {
  start();
  const row=(await screen.findAllByText('小文'))[0];
  const pending=defer();
  detailStatus=404;
  get=p=>p.endsWith(id) ? handle(p) : pending.promise;
  fireEvent.click(row);
  await waitFor(()=>expect(fetcher).toHaveBeenCalledTimes(3));
  expect(drawer().queryByText(/清單已重新整理/)).toBeNull();
  await act(async()=>pending.resolve(json({},500)));
  expect(drawer().getByText('資料未能重新整理')).toBeVisible();
  expect(drawer().queryByText(/清單已重新整理/)).toBeNull();
  get=handle;
  fireEvent.click(drawer().getByText('重新整理'));
  await drawer().findByText(/清單已重新整理/);
});

test('不存在的詳情刷新清單，404 後可關閉',async () => {
  start();
  detailStatus=404;
  fireEvent.click((await screen.findAllByText('小文'))[0]);
  await screen.findByText('關閉');
  expect(fetcher).toHaveBeenCalledTimes(3);
  click('關閉');
  detailStatus=200;
  await open();
  ask();
  post = () => {detailStatus=404;return json({},404);};
  send();
  await screen.findByText('關閉');
  expect(screen.getAllByText('找不到此使用者')).toHaveLength(2);
});
test.each([false,true])('重連後先鎖定，再取消 Session 確認（歸零 %s）',async zero => {
  start();
  await open();
  ask();
  connection(false);
  expect(button('強制登出')).toBeDisabled();
  expect(button('取消')).toBeEnabled();
  if (zero) detail = {...user,sessions:{activeCount:0,nextExpiresAt:null,latestExpiresAt:null}};
  connection(true);
  expect(button('強制登出')).toBeDisabled();
  await screen.findByText(/已取消原本/);
  expect(posts()).toHaveLength(0);
  await ready();
  fireEvent.click(button('關閉提示'));
  ask(1);
  connection(false);
  detailStatus=500;
  connection(true);
  await screen.findByText(/無法取得最新狀態/);
  expect(button('撤銷 Token')).toBeDisabled();
  connection(false);
  detailStatus=200;
  connection(true);
  await waitFor(() => expect(button('撤銷 Token')).toBeEnabled());
  connection(false);
  detail={...user,mcpTokens:[]};
  connection(true);
  await screen.findByText(/此項目已不在有效清單中/);
});
test.each([[500,200],[500,500],[200,200],[200,500]])('POST %s 刷新途中關閉提示，GET %s 不復活提示或搶焦點',async (status,reload) => {
  start();
  await open();
  ask();
  post = () => { detailStatus=500; return json({revokedCount:1},status); };
  send();
  const retry = await findRole('button', {name:status===500?'重新整理狀態':'重新整理'}, drawerElement());
  expect(drawer().getByText('強制登出全部 Session')).toBeDisabled();
  const deferred = defer();
  get = path => path.endsWith(id) ? deferred.promise : handle(path);
  retry.focus();
  fireEvent.click(retry);
  expect(document.getElementById('feedback')).toHaveFocus();
  fireEvent.click(button('關閉提示'));
  expect(document.getElementById('drawer-title')).toHaveFocus();
  const close = drawer().getByText('基本資料').closest('dialog')!.querySelector('button')!;
  close.focus();
  await act(async () => deferred.resolve(json({...user,displayName:'新名稱'},reload)));
  expect(close).toHaveFocus();
  expect(posts()).toHaveLength(1);
  expect(document.getElementById('feedback')).toBeNull();
  if (reload===500) {
    expect(document.getElementById('sync-banner')).toHaveTextContent('尚未取得最新資料，為避免依舊資料操作，支援動作仍暫停。請重新整理後再試。');
    detailStatus=200;
    get=handle;
    const refresh = drawer().getByText('重新整理');
    refresh.focus();
    fireEvent.click(refresh);
    expect(document.getElementById('drawer-title')).toHaveFocus();
  } else expect(screen.getByText('新名稱')).toBeVisible();
  await ready();
});
test('pending 連點、Escape、斷線與不明結果只重新 GET',async () => {
  const router = start();
  await open();
  const deferred = defer();
  post = () => deferred.promise;
  ask();
  send(); send(); escape();
  await act(async () => {await router.navigate('/admin');});
  expect(router.state.location.pathname).toBe('/admin/users');
  expect(document.getElementById('confirm-status')).toHaveFocus();
  expect(posts()).toHaveLength(1);
  connection(false);
  await act(async () => deferred.reject(new TypeError()));
  expect(document.querySelector('#feedback')).toHaveTextContent('連線中斷，無法確認撤銷結果');
  expect(drawer().getByText('重新整理狀態')).toBeDisabled();
  detailStatus=500;
  connection(true);
  await screen.findByText('無法重新整理狀態');
  detailStatus=200;
  fireEvent.click(drawer().getByText('重新整理狀態'));
  await screen.findByText(/仍有活躍 Session/);
  expect(posts()).toHaveLength(1);
  ask();
  vi.spyOn(navigator,'onLine','get').mockReturnValue(false);
  send();
  await screen.findByText('目前離線，撤銷未送出');
  expect(posts()).toHaveLength(1);
});
// Round 35: the skip link focuses main without a native #hash navigation, so it adds no history entry React Router
// cannot index and a later back press mid-revocation stays blocked.
test('跳到主要內容只移動焦點，不改 hash 或歷史紀錄，撤銷進行中的上一頁仍被阻擋',async () => {
  const router = start();
  await screen.findAllByText('小文');
  const [hash,length,key] = [location.hash,history.length,router.state.location.key];
  const skip = getRole('link', {name:'跳到主要內容'});
  expect(skip).toHaveAttribute('href','#admin-main');
  skip.focus();
  expect(fireEvent.click(skip)).toBe(false);
  expect(document.getElementById('admin-main')).toHaveFocus();
  expect([location.hash,history.length,router.state.location.key]).toEqual([hash,length,key]);
  expect(router.state.location.hash).toBe('');
  await act(async () => {await router.navigate('/admin/households');});
  await act(async () => {await router.navigate('/admin/users');});
  await open();
  await ready();
  const deferred = defer();
  post = () => deferred.promise;
  ask();
  send();
  await act(async () => {await router.navigate(-1);});
  expect(router.state.location.pathname).toBe('/admin/users');
  expect(document.getElementById('confirm-status')).toHaveFocus();
  await act(async () => deferred.resolve(json({revokedCount:1})));
  await screen.findByText('已強制登出 1 個 Session');
});
// Round 34: a reload, tab close or leaving the document mid-revocation is warned about only while the POST is pending.
test('撤銷進行中才在 beforeunload 時警告，結束或卸載後移除',async () => {
  const unload = () => {
    const event = new Event('beforeunload',{cancelable:true});
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const router = start();
  await open();
  expect(unload()).toBe(false);
  const deferred = defer();
  post = () => deferred.promise;
  ask();
  expect(unload()).toBe(false);
  send();
  expect(unload()).toBe(true);
  expect(unload()).toBe(true);
  await act(async () => deferred.reject(new TypeError()));
  await screen.findByText('連線中斷，無法確認撤銷結果');
  expect(unload()).toBe(false);
  const again = defer();
  post = () => again.promise;
  fireEvent.click(drawer().getByText('重新整理狀態'));
  await screen.findByText(/仍有活躍 Session/);
  ask();
  send();
  expect(unload()).toBe(true);
  await act(async () => {await router.navigate('/admin');});
  expect(unload()).toBe(true);
  cleanup();
  expect(unload()).toBe(false);
});
test('撤銷狀態分類、重新驗證指紋與不明結果',() => {
  const sessionTarget=sessionAction(user);
  const invitation=inviteAction(home.pendingInvitations[0]);
  const mcp=tokenAction(user.mcpTokens[0],'家庭 小家庭');
  const oauth=grantAction(user.oauthGrants[0],'家庭 小家庭');
  for (const target of [sessionTarget,invitation,mcp,oauth]) {
    expect(outcomeOf(target,{status:500,body:{revokedCount:0}}).unsure).toBe(target);
    expect(reconcile(target,null,true)?.title).toContain('已取消');
    expect(reconcile(target,null,false)?.title).toContain('狀態已重新整理');
  }
  expect(reconcile(invitation,home,true)).toBeUndefined();
  expect(reconcile(oauth,user,false)?.title).toContain('仍然有效');
  expect(reconcile(sessionTarget,{...user,sessions:{...user.sessions,activeCount:0}},false)?.title).toContain('目前沒有');
  expect(reconcile(oauth,{...user,oauthGrants:[{...user.oauthGrants[0],clientName:'不同'}]},true)?.title).toContain('狀態已變更');
});
test('舊 GET、失效世代及網路例外不覆蓋新資料',async () => {
  const api = transport(admin.userId,()=>true,vi.fn(),vi.fn());
  const event = vi.fn();
  window.addEventListener('fresh-days:unauthorized',event);
  const deferred=defer();
  get=()=>deferred.promise;
  const first=api.request('/api/admin/users','page');
  get=handle;
  deferred.resolve(json({},401));
  const next=api.request('/api/admin/users','page');
  expect(await first).toBeUndefined();
  expect((await next)?.status).toBe(200);
  const stale = defer();
  get = () => stale.promise;
  const pending = api.request('/api/admin/users','page');
  api.stop();
  stale.reject(new TypeError());
  expect(await pending).toBeUndefined();
  expect(await api.request('/test')).toBeUndefined();
  expect(event).not.toHaveBeenCalled();
  window.removeEventListener('fresh-days:unauthorized',event);
});

function defer() {
  let resolve!: (r: Response) => void, reject!: (e: Error) => void;
  const promise = new Promise<Response>((yes,no) => {resolve=yes;reject=no;});
  return {resolve,reject,promise};
}

test('未登入與過期、重新檢查登入狀態、非管理員不讀取後台',async () => {
  session=null;
  auth();
  await screen.findByText('需要管理員登入');
  get=()=>json({},500);
  click('重新檢查登入狀態');
  await screen.findByText('無法確認管理員身分');
  get=handle;
  session={...admin,isAdmin:false};
  click('重試');
  await screen.findByText('沒有系統管理權限');
  expect(fetcher.mock.calls.every(([path]) => !path.startsWith('/api/admin/'))).toBe(true);
  // The Gate focuses its title in an effect, which can run after the text is found.
  await waitFor(() => expect(document.getElementById('gate-title')).toHaveFocus());
});
test('前台入口、已掛載離線、動作中權限移除清除 modal',async () => {
  auth('/household');
  fireEvent.click(await findRole('link', {name:'系統管理'}));
  await screen.findByText('每日趨勢');
  expect(location.pathname).toBe('/admin');
  click('使用者管理');
  await open();
  connection(false);
  expect(screen.getByText('基本資料')).toBeInTheDocument();
  connection(true);
  await ready();
  post=()=>json({},403);
  ask();send();
  await screen.findByText('沒有系統管理權限');
  expect(document.querySelector('dialog')).toBeNull();
  await waitFor(() => expect(document.getElementById('gate-title')).toHaveFocus());
  expect(document.body.style.overflow).toBe('');
  click('返回鮮日子');
  await waitFor(() => expect(location.pathname).not.toMatch(/^\/admin/));
  expect(screen.queryByRole('link',{name:'系統管理'})).toBeNull();
});
const cacheOwner = {userId:id, householdId:id};
function seedOfflineData() {
  writeOfflineHint(id, home);
  for (const list of ['inventory','shopping'] as const) {
    writeCachedList(cacheOwner,list,[{id}],Date.now());
    expect(readCachedList(cacheOwner,list)).not.toBeNull();
  }
}

function expectOfflineDataCleared() {
  expect(readOfflineHint()).toBeNull();
  expect(readCachedList(cacheOwner,'inventory')).toBeNull();
  expect(readCachedList(cacheOwner,'shopping')).toBeNull();
}

test.each([
  [{...admin,userId:'other-admin'}, '登入帳號已變更'],
  [{...admin,isAdmin:false}, '沒有系統管理權限'],
  [null, '登入已過期'],
] as const)('確認撤銷時重新檢查 session %j，顯示 %s 並阻止異動',async (next,title) => {
  auth();
  await open();
  ask(1);
  const mismatch = next && next.userId !== id;
  if (mismatch) seedOfflineData();
  session = next;
  send();
  await screen.findByText(title);
  if (mismatch) expectOfflineDataCleared();
  expect(fetcher).toHaveBeenLastCalledWith('/api/auth/session',expect.objectContaining({
    method:'GET',cache:'no-store',credentials:'same-origin',
  }));
  expect(posts()).toHaveLength(0);
});

test.each([0,500])('撤銷前 session 查詢失敗 %s 不送出 POST',async status => {
  const api = transport(admin.userId,()=>true,vi.fn(),vi.fn());
  get = () => {
    if (!status) throw new TypeError();
    return json({},status);
  };
  expect(await api.request('/test')).toEqual({status,body:null,submitted:false});
  expect(posts()).toHaveLength(0);
});

test.each([{},{userId:''},{userId:7},[]])('撤銷前 session 回 200 但帳號 ID 無效 %j：不送 POST、不清除離線資料',async actor => {
  seedOfflineData();
  const onMismatch = vi.fn();
  const api = transport(admin.userId,()=>true,onMismatch,vi.fn());
  get = () => json(actor);
  expect(await api.request('/test')).toEqual({status:200,body:null,submitted:false});
  expect(onMismatch).not.toHaveBeenCalled();
  expect(posts()).toHaveLength(0);
  expect(readOfflineHint()?.userId).toBe(id);
  expect(readCachedList(cacheOwner,'inventory')).not.toBeNull();
});

// Round 36: the revocation preflight applies AuthApp.isSession's rule before comparing accounts or sending the POST, so a
// malformed session (same or another account ID) submits nothing, raises no mismatch and clears nothing.
const malformedActors = (userId: string) => [
  ['缺少 email',{userId,displayName:'管理員',isAdmin:true,canClaimLegacy:false}],
  ['null email',{...admin,userId,email:null}],
  ['數字 email',{...admin,userId,email:7}],
  ['物件 email',{...admin,userId,email:{address:email}}],
  ['物件 displayName',{...admin,userId,displayName:{text:'管理員'}}],
  ['陣列 displayName',{...admin,userId,displayName:['管理員']}],
  ['數字 displayName',{...admin,userId,displayName:7}],
] as const;
const malformedPreflights = [id,'other-admin'].flatMap(userId =>
  malformedActors(userId).map(([label,actor]) => [userId === id ? '同帳號' : '其他帳號',label,actor] as const));
test.each(malformedPreflights)('撤銷前 session 回 200 但%s %s：不送 POST、不觸發 mismatch、不清除離線資料',async (_,__,actor) => {
  seedOfflineData();
  const onMismatch = vi.fn();
  const forbidden = vi.fn();
  const api = transport(admin.userId,()=>true,onMismatch,forbidden);
  get = () => json(actor);
  expect(await api.request('/test')).toEqual({status:200,body:null,submitted:false});
  expect(onMismatch).not.toHaveBeenCalled();
  expect(forbidden).not.toHaveBeenCalled();
  expect(posts()).toHaveLength(0);
  expect(readOfflineHint()?.userId).toBe(id);
  expect(readCachedList(cacheOwner,'inventory')).not.toBeNull();
});
test.each([
  ['完整 session',admin],
  ['無 displayName',{userId:id,email,isAdmin:true}],
  ['null displayName',{userId:id,email,displayName:null,isAdmin:true}],
  ['空字串 email',{userId:id,email:'',isAdmin:true}],
] as const)('撤銷前 session 合法（%s）照常送出 POST',async (_,actor) => {
  const onMismatch = vi.fn();
  const api = transport(admin.userId,()=>true,onMismatch,vi.fn());
  get = () => json(actor);
  expect(await api.request('/test')).toEqual({status:200,body:{revokedCount:1}});
  expect(onMismatch).not.toHaveBeenCalled();
  expect(posts()).toHaveLength(1);
});
test.each(malformedPreflights)('確認撤銷時 session 回 200 但%s %s：顯示可重試的身分檢查失敗，重試成功送出',async (_,__,actor) => {
  auth();
  await open();
  ask(1);
  seedOfflineData();
  session = actor as unknown as typeof admin;
  send();
  await screen.findByText('無法確認目前操作身分，操作尚未送出，請稍後再試。');
  expect(screen.queryByText('登入帳號已變更')).toBeNull();
  expect(posts()).toHaveLength(0);
  expect(readOfflineHint()?.userId).toBe(id);
  expect(readCachedList(cacheOwner,'inventory')).not.toBeNull();
  expect(document.querySelector('.admin-btn-danger')).toBeEnabled();
  session = admin;
  send();
  await waitFor(() => expect(posts()).toHaveLength(1));
});

test('確認撤銷時 session 回 200 {}：顯示身分檢查失敗，不送 POST、不清除離線資料',async () => {
  auth();
  await open();
  ask(1);
  seedOfflineData();
  session = {} as typeof admin;
  send();
  await screen.findByText('無法確認目前操作身分，操作尚未送出，請稍後再試。');
  expect(screen.queryByText('登入帳號已變更')).toBeNull();
  expect(posts()).toHaveLength(0);
  expect(readOfflineHint()?.userId).toBe(id);
  expect(readCachedList(cacheOwner,'inventory')).not.toBeNull();
});

test.each([0,500])('身分檢查失敗 %s 提示尚未送出，可重試或取消',async status => {
  start();
  await open();
  ask();
  get = () => {
    if (!status) throw new TypeError();
    return json({},status);
  };
  send();
  await screen.findByText('無法確認目前操作身分，操作尚未送出，請稍後再試。');
  expect(document.body).not.toHaveTextContent('可能已完成');
  expect(posts()).toHaveLength(0);
  expect(button('取消')).toBeEnabled();
  expect(document.querySelector('.admin-btn-danger')).toBeEnabled();
  click('取消');
  expect(document.getElementById('confirm')).toBeNull();
});

test.each(['offline','reconnect','silent'])('身分檢查期間斷線 %s 作廢舊確認',async mode => {
  start();
  await open();
  const check = defer();
  get = path => path.endsWith('/session') ? check.promise : handle(path);
  ask(); send();
  const signal = fetcher.mock.calls.at(-1)![1]!.signal!;
  if (mode === 'silent') vi.spyOn(navigator,'onLine','get').mockReturnValue(false);
  else {
    connection(false);
    expect(signal.aborted).toBe(true);
    if (mode === 'reconnect') connection(true);
  }
  fetcher.mockClear();
  await act(async () => check.resolve(json(admin)));
  await screen.findByText(mode === 'reconnect' ? '連線曾中斷，操作尚未送出' : '目前離線，操作尚未送出');
  expect(document.getElementById('confirm')).toBeNull();
  if (mode !== 'reconnect') connection(true);
  await waitFor(() => expect(document.querySelector('[data-action]')).toBeEnabled());
  expect(fetcher.mock.calls.some(([path]) => path.endsWith(id))).toBe(true);
  expect(posts()).toHaveLength(0);
});

test.each(['POST','GET'])('%s 401 統一中性提示',async stage => {
  auth();
  await open();
  post=()=>{detailStatus=401; return json({revokedCount:1},stage==='POST'?401:200);};
  ask();send();
  await screen.findByText('登入已過期');
  expect(document.body).toHaveTextContent('重新登入後，請先重新整理並確認最新的操作狀態再繼續。');
  expect(document.querySelector('dialog')).toBeNull();
});
test('首次無離線提示、重連、啟動失敗與 phase one',async () => {
  connection(false);
  get=()=>{throw new TypeError();};
  auth();
  await offlineGate();
  connection(true);
  await screen.findByText('無法確認管理員身分');
  get=()=>json({mode:'phase-one'});
  click('重試');
  await screen.findByText('此環境未啟用帳號登入');
});
test('缺欄位、字串都不授權，錯誤可重試，帳號變更需重新載入',async () => {
  get=path=>path.endsWith('/session') ? json({...admin,isAdmin:'true'}) : handle(path);
  auth();
  await screen.findByText('無法確認管理員身分');
  get=()=>json({},500);
  click('重試');
  await screen.findByText('無法確認管理員身分');
  seedOfflineData();
  get=()=>json({...admin,userId:'other'});
  click('重試');
  await screen.findByText('登入帳號已變更');
  // The account Gate is a new mount (AdminEntry's key): its `offline` listener is added in the effects pass that focuses the title.
  await waitFor(() => expect(document.getElementById('gate-title')).toHaveFocus());
  expectOfflineDataCleared();
  connection(false);
  expect(button('重新載入')).toBeDisabled();
});
test('載入失敗 boundary 與授權優先序',() => {
  const error=vi.spyOn(console,'error').mockImplementation(()=>{});
  function Broken():never { throw new Error('admin-chunk'); }
  render(<MemoryRouter><AdminChunkBoundary><Broken/></AdminChunkBoundary></MemoryRouter>);
  expect(screen.getByText('無法載入系統管理')).toBeInTheDocument();
  click('重新載入');
  expect(error).toHaveBeenCalled();
  expect(()=>AdminChunkBoundary.getDerivedStateFromError(new Error('other'))).toThrow('other');
  for(const isAdmin of [true,false,undefined]) {
    const s={...admin,isAdmin};
    expect(adminFlag(s)).toBe(isAdmin);
    for(const check of ['mismatch','pending','idle','failed'] as const) {
      for(const online of [true,false]) for(const mounted of [true,false]) {
        expect(entryKind(online,mounted,{session:s,check,expired:false})).toBe(check==='mismatch'?'account':
          !online&&!mounted?'offline':isAdmin===true?'app':isAdmin===false?'403':check==='failed'?'error':'boot');
      }
    }
  }
  for(const check of ['mismatch','pending','idle','failed'] as const) for(const expired of [true,false]) {
    for(const online of [true,false]) for(const mounted of [true,false]) {
      expect(entryKind(online,mounted,{session:null,check,expired})).toBe(!online&&!mounted?'offline':
        check==='failed'?'error':expired?'expired':'401');
    }
  }
});
test('未登入重試失敗後離線改顯示離線 Gate，重連自動重新檢查',async () => {
  session=null;
  auth('/admin');
  await screen.findByText('需要管理員登入');
  get=()=>{throw new TypeError();};
  click('重新檢查登入狀態');
  await screen.findByText('無法確認管理員身分');
  connection(false);
  await offlineGate();
  expect(screen.queryByText('無法確認管理員身分')).toBeNull();
  get=handle;
  session=admin;
  fetcher.mockClear();
  connection(true);
  await screen.findByText('每日趨勢');
  expect(fetcher.mock.calls.some(([path]) => path==='/api/auth/session')).toBe(true);
});
test.each(['config','session'].flatMap(source => ['admin','member','fail'].map(outcome => [source,outcome])))(
  '首次 %s 查驗線上失敗後離線改顯示離線 Gate，重連自動重查 → %s',async (source,outcome) => {
  get=path=>path.endsWith('/'+source) ? json({},500) : handle(path);
  auth('/admin');
  await screen.findByText('無法確認管理員身分');
  connection(false);
  await offlineGate();
  expect(screen.queryByText('無法確認管理員身分')).toBeNull();
  expect(button('重試')).toBeInTheDocument();
  expect(screen.getByText('返回鮮日子')).toBeInTheDocument();
  get=outcome==='fail' ? path=>path.endsWith('/'+source) ? Promise.reject(new TypeError()) : handle(path) : handle;
  session=outcome==='member' ? {...admin,isAdmin:false} as unknown as typeof admin : admin;
  fetcher.mockClear();
  connection(true);
  await screen.findByText(outcome==='admin' ? '每日趨勢' : outcome==='member' ? '沒有系統管理權限' : '無法確認管理員身分');
  expect(fetcher.mock.calls.some(([path]) => path==='/api/auth/config')).toBe(true);
  if (outcome!=='admin') {
    expect(fetcher.mock.calls.some(([path]) => path.startsWith('/api/admin/'))).toBe(false);
    const calls=fetcher.mock.calls.length;
    await act(async () => { await new Promise(resolve => setTimeout(resolve,20)); });
    expect(fetcher.mock.calls).toHaveLength(calls);
  }
  if (outcome==='fail') {
    expect(button('重試')).toBeEnabled();
    get=handle;
    click('重試');
    await screen.findByText('每日趨勢');
  }
});
test('非管理頁啟動失敗後離線維持原本的重試畫面',async () => {
  get=()=>json({},500);
  auth('/');
  await screen.findByText('無法連線到鮮日子。');
  connection(false);
  expect(screen.getByText('無法連線到鮮日子。')).toBeInTheDocument();
  expect(document.getElementById('gate-title')).toBeNull();
  fetcher.mockClear();
  connection(true);
  expect(fetcher).not.toHaveBeenCalled();
  get=handle;
  click('重試');
  await waitFor(() => expect(screen.queryByText('無法連線到鮮日子。')).toBeNull());
});
test('離線 Gate 可重試',() => {
  const retry=vi.fn();
  render(<MemoryRouter><Gate kind="offline" retry={retry}/></MemoryRouter>);
  click('重試');
  expect(retry).toHaveBeenCalledTimes(1);
});
test('原生 CloseWatcher 重開並還原堆疊',async () => {
  const proto=Object.getPrototypeOf(document.createElement('dialog'));
  const showModal=vi.fn(function(this:HTMLElement){this.setAttribute('open','');});
  const close=vi.fn(function(this:HTMLElement){this.removeAttribute('open');});
  Object.assign(proto,{showModal,close});
  try {
    start();
    await open();
    ask();
    const modal=document.getElementById('confirm')!;
    const base=document.getElementById('drawer')!;
    await act(async()=>base.removeAttribute('open'));
    expect(base).toHaveAttribute('open');
    expect(modal).toHaveAttribute('open');
    fireEvent(modal,new Event('close'));
    fireEvent(modal,new Event('cancel',{cancelable:true}));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    fireEvent.click(base);
    expect(screen.queryByRole('dialog')).toBeNull();
  } finally {
    delete proto.showModal;
    delete proto.close;
  }
});


test('無網路進入後台，重連後載入、失敗重試與稽核空狀態',async () => {
  connection(false);
  start('/admin/audit-logs?q=bad');
  await screen.findByText('目前離線');
  pageStatus=500;
  connection(true);
  await screen.findByText('已恢復連線，但資料未能重新整理');
  connection(false);
  get=()=>json({items:[],page:1,pageSize:20,total:0});
  connection(true);
  await screen.findByText('目前沒有稽核紀錄');
});
test('總覽重設參數',async () => {
  pageStatus=400;
  start('/admin');
  await screen.findByText('重設搜尋與分頁');
  pageStatus=200;
  click('重設搜尋與分頁');
  await screen.findByText('每日趨勢');
  pageStatus=400;
  click('30 天');
  await screen.findByText('查詢條件無法使用');
  pageStatus=200;
  click('重設搜尋與分頁');
  await waitFor(()=>expect(fetcher.mock.calls.at(-1)![0]).toContain('days=14'));
  await waitFor(() => expect(button('重新整理')).toBeEnabled());
  click('30 天');
  await waitFor(() => expect(button('30 天')).toHaveAttribute('aria-pressed','true'));
  pageStatus=400;
  click('重新整理');
  await screen.findByText('查詢條件無法使用');
  pageStatus=200;
  click('重設搜尋與分頁');
  await waitFor(() => expect(button('14 天')).toHaveAttribute('aria-pressed','true'));
});
test('未綁定、單一綁定與已刪除家庭，支援 inert',async () => {
  Object.defineProperty(HTMLElement.prototype,'inert',{configurable:true,value:false});
  try {
    get=path=>path.includes('households?') ? json({items:[{...rows.households,lineBound:false,createdAt:now}],total:1,page:1,pageSize:20}) : handle(path);
    detail={...home,createdAt:now,lastActiveAt:now,line:{isBound:false,bindingCount:0,boundAt:null},members:[{...home.members[0],role:'guest'}]};
    start('/admin/households');
    await open(true);
    expect(drawer().getByText('未綁定')).toBeInTheDocument();
    expect(document.querySelector('.admin-shell')).toHaveAttribute('inert');
    detail={...home,line:{isBound:true,bindingCount:1,boundAt:now}};
    connection(false);connection(true);
    await screen.findByText(/綁定時間：2026/);
    detailStatus=404;
    connection(false);connection(true);
    await screen.findByText('關閉');
    click('關閉');
    detailStatus=500;
    fireEvent.click(screen.getAllByText('小家庭')[0]);
    await screen.findByText('無法載入詳情');
    fireEvent.click(button('關閉詳情'));
  } finally { Reflect.deleteProperty(HTMLElement.prototype,'inert'); }
});
test('離線競態阻擋開窗，pending 期間重連與底層關閉皆不重送',async () => {
  start();
  await open();
  vi.spyOn(navigator,'onLine','get').mockReturnValue(false);
  ask();
  expect(screen.queryByRole('alertdialog')).toBeNull();
  vi.restoreAllMocks();
  ask();
  fireEvent.click(document.getElementById('drawer')!);
  const deferred=defer();
  post=()=>deferred.promise;
  send();
  await waitFor(() => expect(posts()).toHaveLength(1));
  connection(false);connection(true);
  fireEvent.click(document.getElementById('drawer')!);
  expect(document.getElementById('confirm')).toBeInTheDocument();
  expect(posts()).toHaveLength(1);
  await act(async()=>deferred.resolve(json({revokedCount:2})));
  await ready();
  expect(posts()).toHaveLength(1);
});
test('已有 hint 離線啟動重讀 session',async () => {
  localStorage.setItem('fresh-days-offline-hint',JSON.stringify({v:1,userId:id,householdId:id,householdName:'假日',savedAt:Date.now()}));
  get=()=>{throw new TypeError();};
  auth();
  await offlineGate();
  get=handle;
  click('重試');
  await screen.findByText('1 / 2');
});
const offlineHint = () => localStorage.setItem('fresh-days-offline-hint',JSON.stringify({v:1,userId:id,householdId:id,householdName:'假日',savedAt:Date.now()}));
test.each(['config','session'])('帶 hint 離線開啟後台，重連時 %s 回 500 改顯示可重試的錯誤 Gate，再斷線回離線 Gate',async source => {
  offlineHint();
  connection(false);
  get=()=>{throw new TypeError();};
  auth('/admin');
  await offlineGate();
  get=path=>path.endsWith('/'+source) ? json({},500) : handle(path);
  connection(true);
  await screen.findByText('無法確認管理員身分');
  expect(screen.queryByText('系統管理需要網路連線')).toBeNull();
  expect(readOfflineHint()?.userId).toBe(id);
  connection(false);
  await offlineGate();
  get=handle;
  connection(true);
  await screen.findByText('每日趨勢');
});
test('帶 hint 線上啟動失敗的離線 Gate，手動重試失敗顯示錯誤 Gate，再重試進入後台',async () => {
  offlineHint();
  get=()=>{throw new TypeError();};
  auth('/admin');
  await offlineGate();
  get=()=>json({},500);
  click('重試');
  await screen.findByText('無法確認管理員身分');
  get=handle;
  click('重試');
  await screen.findByText('每日趨勢');
});
test('帶 hint 的離線 Gate 連按兩次重試，第一次晚到的失敗不蓋成錯誤 Gate，第二次成功進入後台',async () => {
  offlineHint();
  get=()=>{throw new TypeError();};
  auth('/admin');
  await offlineGate();
  const first=defer(),second=defer();
  const calls:string[]=[];
  get=path=>{
    if (!path.endsWith('/config')) return handle(path);
    calls.push(path);
    return (calls.length===1 ? first : second).promise;
  };
  click('重試');
  click('重試');
  await waitFor(() => expect(calls).toHaveLength(2));
  await act(async () => first.reject(new TypeError()));
  await act(async () => { await new Promise(resolve => setTimeout(resolve,20)); });
  expect(screen.queryByText('無法確認管理員身分')).toBeNull();
  expect(screen.getByText('系統管理需要網路連線')).toBeInTheDocument();
  await act(async () => second.resolve(handle('/api/auth/config')));
  await screen.findByText('每日趨勢');
});
test('帶 hint 的離線 Gate 重試未回應時斷線並返回鮮日子，原請求失敗不把前台離線畫面換成錯誤畫面',async () => {
  offlineHint();
  get=()=>{throw new TypeError();};
  auth('/admin');
  await offlineGate();
  const pending=defer();
  get=path=>{
    if (path.endsWith('/config')) return pending.promise;
    throw new TypeError();
  };
  click('重試');
  // Offline again: the household view opened from the hint reads nothing and does not check the session itself.
  connection(false);
  click('返回鮮日子');
  await waitFor(() => expect(location.pathname).toBe('/today'));
  await screen.findByText('本機還沒有可以瀏覽的清單資料。連線後會自動載入。');
  await act(async () => pending.reject(new TypeError()));
  await act(async () => { await new Promise(resolve => setTimeout(resolve,20)); });
  expect(screen.queryByText('無法連線到鮮日子。')).toBeNull();
  expect(screen.getByText('本機還沒有可以瀏覽的清單資料。連線後會自動載入。')).toBeInTheDocument();
  expect(readOfflineHint()?.userId).toBe(id);
});
test('帶 hint 離線開啟後台，重連時已登出則維持登入要求，不改為錯誤 Gate',async () => {
  offlineHint();
  connection(false);
  get=()=>{throw new TypeError();};
  auth('/admin');
  await offlineGate();
  session=null;
  get=handle;
  connection(true);
  await screen.findByText('需要管理員登入');
  await act(async () => { await new Promise(resolve => setTimeout(resolve,20)); });
  expect(screen.queryByText('無法確認管理員身分')).toBeNull();
  expect(readOfflineHint()).toBeNull();
});
test('已登入的前台離線點入口，首次不下載後台資料',async () => {
  auth('/household');
  const link=await findRole('link', {name:'系統管理'});
  vi.spyOn(navigator,'onLine','get').mockReturnValue(false);
  fireEvent.click(link);
  await offlineGate();
  click('重試');
  expect(fetcher.mock.calls.every(([p])=>!p.startsWith('/api/admin/'))).toBe(true);
  connection(true);
  await screen.findByText('每日趨勢');
});
test('已知管理員離線進入後台，重連時重新確認已撤銷的權限，不掛載工作台',async () => {
  auth('/household');
  const link=await findRole('link', {name:'系統管理'});
  vi.spyOn(navigator,'onLine','get').mockReturnValue(false);
  fireEvent.click(link);
  await offlineGate();

  const check=defer();
  fetcher.mockClear();
  get=path=>path==='/api/auth/session' ? check.promise : handle(path);
  connection(true);
  expect(fetcher.mock.calls.map(([path,options])=>[path,options?.method ?? 'GET']))
    .toEqual([['/api/auth/session','GET']]);
  expect(screen.getByText('正在確認管理員身分…')).toBeVisible();
  await act(async()=>check.resolve(json({...admin,isAdmin:false})));
  await screen.findByText('沒有系統管理權限');
  expect(fetcher.mock.calls.some(([path])=>path.startsWith('/api/admin/'))).toBe(false);
});
test('重複檢查登入只採最後回應',async () => {
  session=null;
  auth();
  await screen.findByText('需要管理員登入');
  const deferred=defer();
  get=()=>deferred.promise;
  click('重新檢查登入狀態');
  session=admin;
  get=handle;
  click('重新檢查登入狀態');
  await screen.findByText('1 / 2');
  await act(async()=>deferred.resolve(json({...admin,isAdmin:false})));
  expect(screen.getByText('1 / 2')).toBeVisible();
});
function google() {
  let sign!: () => void;
  vi.stubGlobal('google',{accounts:{id:{
    initialize:({callback}:{callback:(input:object)=>void})=>{sign=()=>callback({credential:''});},
    renderButton:(node:HTMLElement)=>{const b=document.createElement('button'); b.onclick=sign; b.textContent='登入測試';node.append(b);},
  }}});
  session=null;
  auth('/household');
}
test.each([true,false])('登入 profile 完整 %s，缺管理權限補讀',async complete => {
  google();
  await screen.findByText('登入測試');
  const deferred=defer();
  post=()=>json({...admin,isAdmin:undefined,displayName:complete?'管理員':undefined});
  get=p=>p.endsWith('/session') ? deferred.promise : handle(p);
  click('登入測試');
  await screen.findByText('登出');
  expect(screen.queryByText('系統管理')).toBeNull();
  await act(async()=>deferred.resolve(json(admin)));
  await findRole('link', {name:'系統管理'});
});
test.each([200,500])('後台 403 後仍處理個人資料回應 %s',async status => {
  google();
  await screen.findByText('登入測試');
  const pending=defer();
  post=()=>json({...admin,displayName:undefined});
  get=p=>p.endsWith('/session') ? pending.promise : handle(p);
  click('登入測試');
  pageStatus=403;
  fireEvent.click(await findRole('link', {name:'系統管理'}));
  await screen.findByText('沒有系統管理權限');
  await act(async()=>pending.resolve(json(admin,status)));
  expect(screen.getByText('沒有系統管理權限')).toBeVisible();
  history.pushState({},'','/household');
  fireEvent.popState(window);
  await screen.findByText(status===200?'管理員':'重試');
  expect(screen.queryByRole('link',{name:'系統管理'})).toBeNull();
});

// Round 28: a signed-out visitor still signed out is the expected 401, not an expired session.
test('未登入訪客重新檢查仍為 401：維持未登入 Gate，不顯示登入已過期',async () => {
  session=null;
  auth('/admin');
  await screen.findByText('需要管理員登入');
  const event = vi.fn();
  window.addEventListener('fresh-days:unauthorized',event);
  seedOfflineData();
  fetcher.mockClear();
  click('重新檢查登入狀態');
  await waitFor(() => expect(fetcher).toHaveBeenCalledWith('/api/auth/session',expect.anything()));
  await waitFor(() => expect(readOfflineHint()).toBeNull());
  expectOfflineDataCleared();
  expect(screen.getByText('需要管理員登入')).toBeVisible();
  expect(screen.queryByText('登入已過期')).toBeNull();
  expect(event).not.toHaveBeenCalled();
  window.removeEventListener('fresh-days:unauthorized',event);
  // After a failed check, a 401 brings back the signed-out gate.
  get=()=>json({},500);
  click('重新檢查登入狀態');
  await screen.findByText('無法確認管理員身分');
  get=handle;
  click('重試');
  await screen.findByText('需要管理員登入');
  session=admin;
  click('重新檢查登入狀態');
  await screen.findByText('每日趨勢');
});
test('已登入者 session 過期仍顯示登入已過期，重新檢查仍為 401 時維持過期 Gate',async () => {
  auth('/admin');
  await screen.findByText('每日趨勢');
  session=null;
  pageStatus=401;
  click('重新整理');
  await screen.findByText('登入已過期');
  pageStatus=200;
  click('重新檢查登入狀態');
  await waitFor(() => expect(fetcher.mock.lastCall?.[0]).toBe('/api/auth/session'));
  await act(async () => {});
  expect(screen.getByText('登入已過期')).toBeVisible();
});
test.each([401,500])('未登入重新檢查的 %s 在已被較新的檢查取代後不動作',async status => {
  session=null;
  auth('/admin');
  await screen.findByText('需要管理員登入');
  const stale=defer();
  get=()=>stale.promise;
  click('重新檢查登入狀態');
  session=admin;
  get=handle;
  click('重新檢查登入狀態');
  await screen.findByText('每日趨勢');
  seedOfflineData();
  await act(async()=>stale.resolve(json({},status)));
  expect(screen.getByText('每日趨勢')).toBeVisible();
  expect(readOfflineHint()?.userId).toBe(id);
});
test.each([['{}',{}],['空 userId',{userId:''}],['null',null],['非字串 userId',{userId:42}]] as const)(
  'Google 登入回 200 %s：顯示登入失敗，不清除離線資料、不安裝 session',async (_,body) => {
  google();
  await screen.findByText('登入測試');
  seedOfflineData();
  post=()=>json(body);
  click('登入測試');
  await screen.findByText('Google 登入失敗，請再試一次。');
  expect(screen.queryByText('登出')).toBeNull();
  expect(readOfflineHint()?.userId).toBe(id);
  for (const list of ['inventory','shopping'] as const) expect(readCachedList(cacheOwner,list)).not.toBeNull();
  post=()=>json(admin);
  click('登入測試');
  await screen.findByText('登出');
});
test('帳號不符時前後台都要求重新載入',async () => {
  google();
  await screen.findByText('登入測試');
  post=()=>json({...admin,displayName:undefined});
  get=p=>p.endsWith('/session') ? json({...admin,userId:'other'}) : handle(p);
  click('登入測試');
  await screen.findByText('登入帳號已變更');
  history.pushState({},'','/admin');
  fireEvent.popState(window);
  await screen.findByText('登入帳號已變更');
});

test('重連事件與確認同一輪發生時不送出', async () => {
  start();
  await open();
  ask();
  act(() => {
    window.dispatchEvent(new Event('online'));
    document.querySelector<HTMLButtonElement>('.admin-btn-danger')!.click();
  });
  await screen.findByText('已取消原本的強制登出確認');
  expect(posts()).toHaveLength(0);
});
test('登出後才抵達的補讀失敗不覆蓋新狀態',async () => {
  google();
  await screen.findByText('登入測試');
  const deferred=defer();
  post=()=>json({...admin,isAdmin:undefined});
  get=p=>p.endsWith('/session') ? deferred.promise : handle(p);
  click('登入測試');
  await screen.findByText('登出');
  click('登出');
  await screen.findByText('登入測試');
  await act(async()=>deferred.reject(new TypeError()));
  expect(screen.queryByText('系統管理')).toBeNull();
});
test('缺漏或不合契約的成功回應不宣稱已執行',async () => {
  const sessionTarget=sessionAction(user);
  const grantTarget=grantAction(user.oauthGrants[0],'家庭 小家庭');
  for (const target of [sessionTarget,grantTarget]) {
    for (const body of [null,{revokedCount:-1},{revokedCount:1.5},{revoked:false},{revoked:true}]) {
      expect(outcomeOf(target,{status:200,body:body as never}).unsure).toBe(target);
    }
  }
  const api=transport(admin.userId,()=>true,vi.fn(),vi.fn());
  for (const value of [null,'bad']) {
    get=()=>json(value);
    expect((await api.request('/api/admin/users','page'))?.status).toBe(0);
  }
});

test.each([true,false])('離線開啟抽屜與重試均不要求詳情，重連後自動載入（已收到離線事件 %s）',async notified => {
  start();
  const [row] = await screen.findAllByText('小文');
  if (notified) connection(false);
  else vi.spyOn(navigator,'onLine','get').mockReturnValue(false);
  const requests = () => fetcher.mock.calls.filter(([path]) => path === '/api/admin/users/'+id);
  fireEvent.click(row);
  expect(requests()).toHaveLength(0);
  fireEvent.click(getRole('button', {name:'重新整理'}, drawerElement()));
  expect(requests()).toHaveLength(0);
  connection(true);
  await drawer().findByText('基本資料');
  expect(getRole('heading', {name:'小文'}, drawerElement())).toBeVisible();
  expect(requests()).toHaveLength(1);
});

test('離線切換搜尋條件或視圖時顯示不可用提示且不留下空卡片',async () => {
  const router = start();
  await screen.findByText('1 / 2');
  connection(false);
  expect(screen.getByText(/畫面顯示離線前載入的資料/)).toBeInTheDocument();
  for (const path of ['?q=new','/admin/households','/admin']) {
    await act(async () => {await router.navigate(path);});
    expect(screen.getByText('目前無法載入資料（離線）')).toBeInTheDocument();
    expect(screen.queryByText(/畫面顯示離線前載入的資料/)).toBeNull();
    expect(document.querySelector('.admin-card')).toBeNull();
  }
  connection(true);
  await screen.findByText('每日趨勢');
});

test('總覽切換 30 天失敗時保留 14 天圖表，重試、再點 30 天與重新整理都重打 30 天',async () => {
  start('/admin');
  await screen.findByText('每日趨勢');
  const points = () => document.querySelector('polyline')!.getAttribute('points')!.split(' ');
  const requested = (days: number) => fetcher.mock.calls.filter(([url]) => url.endsWith('days='+days)).length;
  fetcher.mockClear();
  // The range already on screen without an error is not requested again.
  click('14 天');
  expect(fetcher).not.toHaveBeenCalled();
  pageStatus = 500;
  click('30 天');
  await screen.findByText('無法載入數據總覽');
  expect(button('14 天')).toHaveAttribute('aria-pressed','true');
  expect(points()).toHaveLength(14);
  for (const [attempt,retry] of [[2,() => click('30 天')],[3,() => click('重試')],[4,() => click('重新整理')]] as const) {
    retry();
    await waitFor(() => expect(requested(30)).toBe(attempt));
    await screen.findByText('無法載入數據總覽');
    expect(button('14 天')).toHaveAttribute('aria-pressed','true');
    expect(points()).toHaveLength(14);
  }
  pageStatus = 200;
  click('重試');
  await waitFor(() => expect(button('30 天')).toHaveAttribute('aria-pressed','true'));
  expect(points()).toHaveLength(30);
  expect(requested(30)).toBe(5);
  expect(requested(14)).toBe(0);
  expect(screen.queryByRole('alert')).toBeNull();
  // Going back to the displayed range after a failure requests that range instead.
  pageStatus = 500;
  click('14 天');
  await screen.findByText('無法載入數據總覽');
  expect(points()).toHaveLength(30);
  pageStatus = 200;
  click('30 天');
  await waitFor(() => expect(requested(30)).toBe(6));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(requested(14)).toBe(1);
  click('14 天');
  await waitFor(() => expect(button('14 天')).toHaveAttribute('aria-pressed','true'));
  expect(requested(14)).toBe(2);
});

test('validRead 依讀取種類檢查必要欄位',() => {
  const list = {items:[],total:0,page:1,pageSize:20};
  const valid: [string,object,string][] = [['/api/admin/overview?days=14',overview(14),'kpis'],['/api/admin/users?page=1',list,'items'],
    ['/api/admin/audit-logs',list,'pageSize'],['/api/admin/users/'+id,user,'households'],['/api/admin/households/'+id,home,'line']];
  for (const [url,body,key] of valid) {
    expect(validRead(url,body)).toBe(true);
    for (const broken of [null,[],'x',1,{},{...body,[key]:null}]) {
      expect(validRead(url,broken)).toBe(false);
    }
  }
  expect(validRead('/api/admin/overview?days=14',{...overview(14),series:[]})).toBe(false);
  expect(validRead('/api/admin/overview?days=14',{...overview(14),days:'14'})).toBe(false);
  // Round 28: PR #72 answers days 14 (the default) or 30, the range asked for, one series point per day.
  expect(validRead('/api/admin/overview?days=30',overview(30))).toBe(true);
  expect(validRead('/api/admin/overview',overview(14))).toBe(true);
  expect(validRead('/api/admin/overview?days=30',overview(14))).toBe(false);
  expect(validRead('/api/admin/overview?days=14',overview(30))).toBe(false);
  expect(validRead('/api/admin/overview?days=14',{...overview(14),days:1000000000})).toBe(false);
  expect(validRead('/api/admin/overview?days=14',{...overview(14),days:30})).toBe(false);
  expect(validRead('/api/admin/overview?days=14',{...overview(14),series:overview(14).series.slice(1)})).toBe(false);
  expect(validRead('/api/admin/overview?days=30',{...overview(30),series:overview(14).series})).toBe(false);
  // Round 33: every series date must be a real calendar day (Date.UTC would roll 2026-02-31 over to 03-03).
  for (const date of ['2026-02-31','2026-13-01','2026-02-29','2026-00-10','2026-04-31','2026-12-00','2100-02-29'])
    expect([date,validRead('/api/admin/overview?days=14',misdated(date))]).toEqual([date,false]);
  for (const end of ['2028-02-29','2000-02-29','2026-03-01','2026-12-31','2027-01-01'])
    expect([end,validRead('/api/admin/overview?days=14',dated(14,end)),validRead('/api/admin/overview?days=30',dated(30,end))])
      .toEqual([end,true,true]);
  // Round 34: the series must step one calendar day at a time — no repeated, missing or out-of-order day.
  const reorder = (body: ReturnType<typeof overview>, change: (dates: string[]) => string[]) => {
    const dates = change(body.series.map(point => point.date));
    return {...body,series:body.series.map((point,i) => ({...point,date:dates[i]}))};
  };
  const broken: [string,(dates: string[]) => string[]][] = [
    ['repeat',d => d.map((x,i) => i === 5 ? d[4] : x)],
    ['repeat-last',d => d.map((x,i) => i === 13 ? d[12] : x)],
    ['gap',d => [...d.slice(0,5),...d.slice(6),'2026-12-15']],
    ['gap-and-repeat',d => d.map((x,i) => i === 6 ? d[7] : x)],
    ['reversed',d => [...d].reverse()],
    ['swapped',d => d.map((x,i) => i === 3 ? d[4] : i === 4 ? d[3] : x)],
    ['shifted-first',d => ['2026-11-29',...d.slice(1)]],
  ];
  for (const [name,change] of broken)
    expect([name,validRead('/api/admin/overview?days=14',reorder(overview(14),change))]).toEqual([name,false]);
  expect(validRead('/api/admin/overview?days=30',reorder(overview(30),d => d.map((x,i) => i === 29 ? d[0] : x)))).toBe(false);
  expect(validRead('/api/admin/overview?days=30',dated(30,'2027-01-15'))).toBe(true);
  expect(validRead('/api/admin/overview?days=14',reorder(dated(14,'2024-03-05'),d => d.filter(x => x !== '2024-02-29').concat('2024-03-06'))))
    .toBe(false);
  expect(validRead('/api/admin/overview?days=14',reorder(dated(14,'2026-03-05'),d => d.map(x => x === '2026-03-01' ? '2026-02-29' : x))))
    .toBe(false);
  expect(validRead('/api/admin/users?page=1',{...list,total:'0'})).toBe(false);
  expect(validRead('/api/admin/users/'+id,{...user,sessions:[]})).toBe(false);
  expect(validRead('/api/admin/households/'+id,user)).toBe(false);
});

// Round 27: List divides by pageSize and pages from page, so pagination fields must be in-contract whole numbers.
// Round 29: they must also be the page and pageSize asked for (PR #72 echoes them, defaults 1 and 20).
test('validRead 檢查分頁欄位範圍',() => {
  const list = {items:[],total:0,page:1,pageSize:20};
  const ok: [string,object][] = [['/api/admin/users?page=1',list],['/api/admin/users?page=99&pageSize=20',{...list,page:99,total:21}],
    ['/api/admin/users?page=1&pageSize=50',{...list,pageSize:50,total:Number.MAX_SAFE_INTEGER}]];
  for (const [url,body] of ok) expect(validRead(url,body)).toBe(true);
  const bad = [{pageSize:0,total:5},{pageSize:-20},{pageSize:2.5},{page:0},{page:-1},{page:1.5},{page:Number.MAX_SAFE_INTEGER+1},
    {total:-1},{total:1.5},{total:Infinity},{page:NaN},{pageSize:'20'}];
  for (const fields of bad) {
    for (const url of ['/api/admin/users?page=1','/api/admin/households?page=1','/api/admin/audit-logs?page=1']) {
      expect([url,fields,validRead(url,{...list,...fields})]).toEqual([url,fields,false]);
    }
  }
});

// Round 37: every count the screens show (KPIs, series points, directory rows, detail sessions/inventory/shopping/LINE) is a
// non-negative safe integer; a negative, fractional, non-finite or unsafe count is a malformed read. `days` is checked separately.
const countFields: [string,() => object,string[]][] = [
  ...Object.keys(overview(14).kpis).map(key => ['/api/admin/overview?days=14',() => overview(14),['kpis',key]] as [string,() => object,string[]]),
  ...['newUsers','newHouseholds','activeHouseholds'].flatMap(key => [0,13].map(i =>
    ['/api/admin/overview?days=14',() => overview(14),['series',String(i),key]] as [string,() => object,string[]])),
  ...Object.keys(rows).flatMap(view => Object.keys(rows[view as keyof typeof rows]).filter(key => key.endsWith('Count')).map(key =>
    [`/api/admin/${view}?page=1`,() => ({page:1,pageSize:20,total:1,items:[structuredClone(rows[view as keyof typeof rows])]}),
      ['items','0',key]] as [string,() => object,string[]])),
  ['/api/admin/users/'+id,() => structuredClone(user),['sessions','activeCount']],
  ...Object.keys(home.inventory).map(key => ['/api/admin/households/'+id,() => structuredClone(home),['inventory',key]] as [string,() => object,string[]]),
  ...Object.keys(home.shopping).map(key => ['/api/admin/households/'+id,() => structuredClone(home),['shopping',key]] as [string,() => object,string[]]),
  ['/api/admin/households/'+id,() => structuredClone(home),['line','bindingCount']],
];
const withCount = (body: object, path: string[], value: unknown) => {
  const copy = structuredClone(body) as Record<string,unknown>;
  const parent = path.slice(0,-1).reduce<Record<string,unknown>>((at,key) => at[key] as Record<string,unknown>,copy);
  parent[path.at(-1)!] = value;
  return copy;
};
test('validRead 要求所有數量欄位為非負安全整數',() => {
  expect(countFields).toHaveLength(15+6+4+6+1+4+2+1);
  for (const [url,body,path] of countFields) {
    for (const value of [0,1,7,Number.MAX_SAFE_INTEGER])
      expect([url,path,value,validRead(url,withCount(body(),path,value))]).toEqual([url,path,value,true]);
    for (const value of [-1,-0.5,1.5,NaN,Infinity,-Infinity,Number.MAX_SAFE_INTEGER+1,'1',null,undefined,true])
      expect([url,path,value,validRead(url,withCount(body(),path,value))]).toEqual([url,path,value,false]);
  }
});

test('validRead 拒絕與請求分頁不一致的清單回應',() => {
  const list = {items:[],total:21,page:1,pageSize:20};
  for (const path of ['/api/admin/users','/api/admin/households','/api/admin/audit-logs']) {
    for (const [query,body] of [['',list],['?page=1',list],['?pageSize=20',list],['?page=2',{...list,page:2}],
      ['?page=2&pageSize=20',{...list,page:2}],['?q=x&page=3&pageSize=5',{...list,page:3,pageSize:5}]] as const) {
      expect([path+query,validRead(path+query,body)]).toEqual([path+query,true]);
    }
    expect(validRead(listUrl(path as '/api/admin/users',{q:'x',page:2}),{...list,page:2})).toBe(true);
    for (const [query,body] of [['?page=2',list],['?page=2&pageSize=20',list],['?page=1',{...list,page:2}],['',{...list,page:2}],
      ['?page=1&pageSize=20',{...list,pageSize:50}],['',{...list,pageSize:50}],['?pageSize=50',list],['?page=1&pageSize=5',list],
      ['?page=abc',list],['?page=',list]] as const) {
      expect([path+query,body,validRead(path+query,body)]).toEqual([path+query,body,false]);
    }
  }
});

test('請求第 2 頁卻收到第 1 頁時視為可重試錯誤，不當作目前資料顯示或解除鎖定',async () => {
  const router = start();
  await screen.findByText('1 / 2');
  const firstPage = (path:string) => path.startsWith('/api/admin/users?') && path.includes('page=2')
    ? json({page:1,pageSize:20,total:21,items:[{...rows.users,displayName:'錯頁的人'}]}) : handle(path);
  get = firstPage;
  fireEvent.click(button('下一頁'));
  expect(await screen.findByRole('alert')).toHaveTextContent('無法載入使用者管理');
  expect(router.state.location.search).toBe('?page=2');
  expect(screen.queryByText('錯頁的人')).toBeNull();
  expect(screen.queryByText('2 / 2')).toBeNull();
  expect(document.querySelector('.admin-stale')).not.toBeNull();
  expect(button('下一頁')).toHaveAttribute('aria-disabled','true');
  expect(document.querySelector('[data-id]')).toHaveAttribute('aria-disabled','true');
  // A fresh load straight onto page 2 rejects the page 1 answer too.
  cleanup();
  start('/admin/users?page=2');
  expect(await screen.findByRole('alert')).toHaveTextContent('無法載入使用者管理');
  expect(screen.queryByText('錯頁的人')).toBeNull();
  expect(document.querySelector('.admin-pager')).toBeNull();
  get = handle;
  click('重試');
  await screen.findByText('2 / 2');
  expect(screen.queryByRole('alert')).toBeNull();
});

test('含引號與反斜線的伺服器 ID 關閉 modal 時仍還原焦點到原本的列與動作',async () => {
  const odd = 'u"] [x\\\'y';
  const tokenId = 't"]\\,"z';
  detail = {...structuredClone(user),id:odd,mcpTokens:[{...user.mcpTokens[0],id:tokenId}]};
  get = path => path.startsWith('/api/admin/users?') ? json({page:1,pageSize:20,total:1,items:[{...rows.users,id:odd}]})
    : path === '/api/admin/users/'+encodeURIComponent(odd) ? json(detail) : handle(path);
  start();
  await open();
  await ready();
  const target = [...document.querySelectorAll<HTMLElement>('[data-action]')].find(node => node.dataset.action === tokenId)!;
  expect(target).toBeEnabled();
  fireEvent.click(target);
  expect(button('取消')).toHaveFocus();
  escape();
  expect(document.getElementById('confirm')).toBeNull();
  expect(document.activeElement).toBe(target);
  escape();
  expect(document.getElementById('drawer')).toBeNull();
  expect(document.activeElement).toHaveAttribute('data-id',odd);
});

test.each([
  ['pageSize 0',{pageSize:0}],['負數 pageSize',{pageSize:-20}],['小數 page',{page:1.5}],['負數 page',{page:-1}],['負數 total',{total:-1}],
] as const)('清單回應%s視為可重試錯誤，不顯示無限頁數',async (_,fields) => {
  get = path => path.startsWith('/api/admin/users?') ? json({page:1,pageSize:20,total:21,items:[rows.users],...fields}) : handle(path);
  start();
  expect(await screen.findByRole('alert')).toHaveTextContent('無法載入使用者管理');
  expect(document.querySelector('.admin-pager')).toBeNull();
  expect(screen.queryByText(/Infinity/)).toBeNull();
  get = handle;
  click('重試');
  await screen.findByText('1 / 2');
  expect(screen.queryByRole('alert')).toBeNull();
});

test('舊查詢的空結果在新搜尋載入中、離線與失敗時無法清除，目前查詢的空結果仍可清除',async () => {
  const router = start('/admin/users?q=none');
  await screen.findByText(/找不到符合「none」/);
  const panelClear = () => getRole('button', {name:'清除搜尋'}, document.querySelector<HTMLElement>('.admin-empty')!);
  expect(panelClear()).not.toHaveAttribute('aria-disabled');
  const pending = defer();
  get = () => pending.promise;
  await act(async () => {await router.navigate('?q=new');});
  expect(document.querySelector('.admin-stale')).toHaveTextContent('正在載入目前的查詢結果');
  expect(screen.getByText(/找不到符合「none」/)).toBeVisible();
  expect(panelClear()).toHaveAttribute('aria-disabled','true');
  fetcher.mockClear();
  fireEvent.click(panelClear());
  await act(async () => {});
  expect(router.state.location.search).toBe('?q=new');
  expect(screen.getByRole('searchbox')).toHaveValue('new');
  expect(fetcher).not.toHaveBeenCalled();
  // Offline keeps the held empty result and its lock.
  connection(false);
  expect(screen.getByText(/找不到符合「none」/)).toBeVisible();
  expect(panelClear()).toHaveAttribute('aria-disabled','true');
  fireEvent.click(panelClear());
  await act(async () => {});
  expect(router.state.location.search).toBe('?q=new');
  get = path => path.startsWith('/api/admin/users?') ? json({},500) : handle(path);
  connection(true);
  await screen.findByRole('alert');
  expect(document.querySelector('.admin-stale')).toHaveTextContent('目前的查詢結果尚未載入');
  expect(panelClear()).toHaveAttribute('aria-disabled','true');
  fetcher.mockClear();
  fireEvent.click(panelClear());
  await act(async () => {});
  expect(router.state.location.search).toBe('?q=new');
  expect(fetcher).not.toHaveBeenCalled();
  // Back on the query the empty result belongs to, the panel clears it again.
  get = handle;
  await act(async () => {await router.navigate('?q=none');});
  await waitFor(() => expect(document.querySelector('.admin-stale')).toBeNull());
  expect(panelClear()).not.toHaveAttribute('aria-disabled');
  fireEvent.click(panelClear());
  expect(router.state.location.search).toBe('');
  expect(screen.getByRole('searchbox')).toHaveFocus();
  await screen.findByText('1 / 2');
});

// Round 24: every field a renderer reads — array elements included — must be present and well-formed.
test('validRead 檢查巢狀欄位與陣列元素',() => {
  const [log] = audit;
  const page = (items: object[]) => ({page:1,pageSize:20,total:items.length,items});
  const without = (o: object, key: string) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));
  const ok: [string,object][] = [
    ['/api/admin/users',page([rows.users,{...rows.users,createdAt:now,lastActiveAt:now}])],
    ['/api/admin/households',page([rows.households])],
    ['/api/admin/audit-logs',page(audit)],
    ['/api/admin/users/'+id,{...user,households:[{...household,role:'member',roleLabel:null,joinedAt:now}]}],
    ['/api/admin/households/'+id,{...home,pendingInvitations:[{id,invitedEmail:email,createdAt:now,expiresAt:now}]}],
  ];
  for (const [url,body] of ok) expect(validRead(url,body)).toBe(true);
  const bad: [string,object][] = [
    ['/api/admin/overview',{...overview(14),series:[null]}],
    ['/api/admin/overview',{...overview(14),series:[{...overview(14).series[0],date:'12/1'}]}],
    ['/api/admin/overview',{...overview(14),series:[{...overview(14).series[0],date:20261201}]}],
    ['/api/admin/overview',{...overview(14),series:[{...overview(14).series[0],newUsers:null}]}],
    ['/api/admin/overview',{...overview(14),kpis:{...overview(14).kpis,totalUsers:'1'}}],
    ['/api/admin/overview',{...overview(14),recentAuditLogs:[without(log,'targetId')]}],
    ['/api/admin/overview',{...overview(14),recentAuditLogs:[null]}],
    ['/api/admin/audit-logs',page([without(log,'targetId')])],
    ['/api/admin/audit-logs',page([{...log,createdAt:'not a date'}])],
    ['/api/admin/audit-logs',page([{...log,createdAt:null}])],
    ['/api/admin/audit-logs',page([{...log,actorUserId:1}])],
    ['/api/admin/audit-logs',without(page(audit),'page')],
    ['/api/admin/users',without(page([rows.users]),'page')],
    ['/api/admin/users',page([without(rows.users,'email')])],
    ['/api/admin/users',page([{...rows.users,lastActiveAt:'soon'}])],
    ['/api/admin/households',page([{...rows.households,lineBound:1}])],
    ['/api/admin/households',page([without(rows.households,'pendingInvitationCount')])],
    ['/api/admin/users/'+id,{...user,sessions:{...user.sessions,nextExpiresAt:'x'}}],
    ['/api/admin/users/'+id,{...user,households:[null]}],
    ['/api/admin/users/'+id,{...user,households:[{...user.households[0],roleLabel:1}]}],
    ['/api/admin/users/'+id,{...user,mcpTokens:[without(user.mcpTokens[0],'householdName')]}],
    ['/api/admin/users/'+id,{...user,oauthGrants:[{...user.oauthGrants[0],createdAt:null}]}],
    ['/api/admin/households/'+id,{...home,members:[without(home.members[0],'email')]}],
    ['/api/admin/households/'+id,{...home,pendingInvitations:[{...home.pendingInvitations[0],expiresAt:null}]}],
    ['/api/admin/households/'+id,{...home,mcpTokens:[{...home.mcpTokens[0],tokenPrefix:null}]}],
    ['/api/admin/households/'+id,{...home,oauthGrants:[without(home.oauthGrants[0],'userEmail')]}],
    ['/api/admin/households/'+id,{...home,line:{...home.line,boundAt:'x'}}],
    ['/api/admin/households/'+id,{...home,inventory:{...home.inventory,consumedCount:null}}],
  ];
  for (const [url,body] of bad) expect([url,body,validRead(url,body)]).toEqual([url,body,false]);
});

// Round 35: every ID that goes through encodeURIComponent must be a non-empty, well-formed string (no lone surrogate).
test('validRead 拒絕空字串或落單 surrogate 的資源 ID，接受合法 UUID 與成對 surrogate',() => {
  const page = (items: object[]) => ({page:1,pageSize:20,total:items.length,items});
  const ids = (value: string): [string,object][] => [
    ['/api/admin/users',page([{...rows.users,id:value}])],
    ['/api/admin/households',page([{...rows.households,id:value}])],
    ['/api/admin/users/'+id,{...user,id:value}],
    ['/api/admin/users/'+id,{...user,mcpTokens:[{...user.mcpTokens[0],id:value}]}],
    ['/api/admin/users/'+id,{...user,oauthGrants:[{...user.oauthGrants[0],grantId:value}]}],
    ['/api/admin/households/'+id,{...home,id:value}],
    ['/api/admin/households/'+id,{...home,pendingInvitations:[{...home.pendingInvitations[0],id:value}]}],
    ['/api/admin/households/'+id,{...home,mcpTokens:[{...home.mcpTokens[0],id:value}]}],
    ['/api/admin/households/'+id,{...home,oauthGrants:[{...home.oauthGrants[0],grantId:value}]}],
  ];
  for (const value of ['','\uD800','x\uDC00','\uDC00\uD800',1 as unknown as string])
    for (const [url,body] of ids(value)) expect([url,value,validRead(url,body)]).toEqual([url,value,false]);
  for (const value of [crypto.randomUUID(),'A1B2C3D4-0000-4000-8000-00000000000F','id-\uD83D\uDE00'])
    for (const [url,body] of ids(value)) expect([url,value,validRead(url,body)]).toEqual([url,value,true]);
});

test.each([
  ['/admin','數據總覽','每日趨勢',{}],
  ['/admin','數據總覽','每日趨勢',{...overview(14),series:[]}],
  ['/admin','數據總覽','每日趨勢',{...overview(14),series:[null]}],
  ['/admin','數據總覽','每日趨勢',{...overview(14),days:1000000000}],
  ['/admin','數據總覽','每日趨勢',{...overview(14),series:overview(14).series.slice(1)}],
  ['/admin','數據總覽','每日趨勢',overview(30)],
  ['/admin','數據總覽','每日趨勢',misdated('2026-02-31')],
  ['/admin','數據總覽','每日趨勢',misdated('2026-13-01')],
  ['/admin','數據總覽','每日趨勢',misdated('2026-02-29')],
  ['/admin','數據總覽','每日趨勢',misdated('2026-12-13')],
  ['/admin','數據總覽','每日趨勢',{...overview(14),series:[...overview(14).series].reverse()}],
  ['/admin','數據總覽','每日趨勢',{...overview(14),recentAuditLogs:[{...audit[0],targetId:undefined}]}],
  ['/admin/audit-logs','稽核紀錄','測試摘要',{page:1,pageSize:20,total:1,items:[{...audit[0],targetId:undefined}]}],
  ['/admin/users','使用者管理','小文',{items:[rows.users],total:1,pageSize:20}],
  ['/admin/users','使用者管理','小文',{items:null,total:1,page:1,pageSize:20}],
  ['/admin/households','家庭管理','小家庭',[]],
  ['/admin/users','使用者管理','小文',{page:1,pageSize:20,total:1,items:[{...rows.users,id:'\uD800'}]}],
  ['/admin/households','家庭管理','小家庭',{page:1,pageSize:20,total:1,items:[{...rows.households,id:''}]}],
  ['/admin','數據總覽','每日趨勢',{...overview(14),kpis:{...overview(14).kpis,totalUsers:-1}}],
  ['/admin','數據總覽','每日趨勢',{...overview(14),kpis:{...overview(14).kpis,mcpActiveHouseholds7d:2.5}}],
  ['/admin','數據總覽','每日趨勢',{...overview(14),series:overview(14).series.map((p,i) => i ? p : {...p,newUsers:-3})}],
  ['/admin','數據總覽','每日趨勢',{...overview(14),series:overview(14).series.map((p,i) => i ? p : {...p,activeHouseholds:0.5})}],
  ['/admin/users','使用者管理','小文',{page:1,pageSize:20,total:1,items:[{...rows.users,activeSessionCount:-1}]}],
  ['/admin/users','使用者管理','小文',{page:1,pageSize:20,total:1,items:[{...rows.users,householdCount:2**53}]}],
  ['/admin/households','家庭管理','小家庭',{page:1,pageSize:20,total:1,items:[{...rows.households,memberCount:1.5}]}],
  ['/admin/households','家庭管理','小家庭',{page:1,pageSize:20,total:1,items:[{...rows.households,pendingInvitationCount:-2}]}],
  ['/admin/audit-logs','稽核紀錄','測試摘要',null],
])('%s 格式異常的 200 回應走可重試錯誤並保留先前資料 (%#)',async (path,title,shown,body) => {
  start(path);
  await screen.findAllByText(shown);
  const before = fetcher.mock.calls.length;
  get = url => url.startsWith('/api/admin/') ? json(body) : handle(url);
  click('重新整理');
  await screen.findByText('無法載入'+title);
  expect(fetcher.mock.calls.length).toBe(before+1);
  expect(screen.getAllByText(shown).length).toBeGreaterThan(0);
  expect(document.querySelector('.is-stale')).toBeNull();
  get = handle;
  click('重試');
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(screen.getAllByText(shown).length).toBeGreaterThan(0);
});

test('詳情格式異常的 200 回應：首次載入顯示失敗，已載入的詳情保留並暫停動作',async () => {
  start();
  detail = {} as UserDetail;
  fireEvent.click((await screen.findAllByText('小文'))[0]);
  await screen.findByText('無法載入詳情');
  expect(document.getElementById('sync-banner')).toBeInTheDocument();
  detail = structuredClone(user);
  fireEvent.click(getRole('button', {name:'重新整理'}, drawerElement()));
  await screen.findByText('基本資料');
  await ready();
  detail = {...user,sessions:null} as unknown as UserDetail;
  connection(false);connection(true);
  await screen.findByText('資料未能重新整理');
  expect(drawer().getByText('基本資料')).toBeInTheDocument();
  expect(document.querySelector('[data-action]')).toBeDisabled();
});

test.each([
  ['users',{...user,mcpTokens:[{...user.mcpTokens[0],id:'\uD800'}]}],
  ['users',{...user,oauthGrants:[{...user.oauthGrants[0],grantId:''}]}],
  ['households',{...home,pendingInvitations:[{...home.pendingInvitations[0],id:'\uDFFF'}]}],
  ['households',{...home,mcpTokens:[{...home.mcpTokens[0],id:''}]}],
])('詳情中格式錯誤的 %s 動作 ID 視為無效讀取、顯示可重試錯誤而不崩潰 (%#)',async (view,bad) => {
  start('/admin/'+view);
  detail = bad as UserDetail|HouseholdDetail;
  fireEvent.click((await screen.findAllByText(view === 'users' ? '小文' : '小家庭'))[0]);
  await screen.findByText('無法載入詳情');
  expect(document.getElementById('admin-main')).toBeInTheDocument();
  expect(document.querySelector('[data-action]')).toBeNull();
  detail = structuredClone(view === 'users' ? user : home);
  fireEvent.click(getRole('button', {name:'重新整理'}, drawerElement()));
  await screen.findByText('基本資料');
  await ready();
});

// Round 37: a detail whose counts are negative, fractional or unsafe is a malformed, retryable read — e.g. sessions.activeCount -1
// must not let reconcile() report that the account still has active sessions.
test.each([
  ['users',{...user,sessions:{...user.sessions,activeCount:-1}}],
  ['users',{...user,sessions:{...user.sessions,activeCount:0.5}}],
  ['households',{...home,inventory:{...home.inventory,expiredCount:-1}}],
  ['households',{...home,shopping:{...home.shopping,completedCount:1.5}}],
  ['households',{...home,line:{...home.line,bindingCount:2**53}}],
])('詳情中無效的 %s 數量視為無效讀取、顯示可重試錯誤 (%#)',async (view,bad) => {
  start('/admin/'+view);
  detail = bad as UserDetail|HouseholdDetail;
  fireEvent.click((await screen.findAllByText(view === 'users' ? '小文' : '小家庭'))[0]);
  await screen.findByText('無法載入詳情');
  expect(document.querySelector('[data-action]')).toBeNull();
  detail = view === 'users' ? {...structuredClone(user),sessions:{activeCount:0,nextExpiresAt:null,latestExpiresAt:null}}
    : {...structuredClone(home),inventory:{activeCount:0,expiringSoonCount:0,expiredCount:0,consumedCount:0},
      shopping:{pendingCount:0,completedCount:0},line:{isBound:false,bindingCount:0,boundAt:null}};
  fireEvent.click(getRole('button', {name:'重新整理'}, drawerElement()));
  await screen.findByText('基本資料');
  expect(screen.queryByText('無法載入詳情')).toBeNull();
});

test('總覽切換到 30 天後重連失敗，仍顯示並重新整理 30 天',async () => {
  start('/admin');
  await screen.findByText('每日趨勢');
  expect(button('14 天')).toHaveAttribute('aria-pressed','true');
  click('30 天');
  await waitFor(() => expect(button('30 天')).toHaveAttribute('aria-pressed','true'));
  connection(false);
  pageStatus = 500;
  connection(true);
  await screen.findByText('已恢復連線，但資料未能重新整理');
  expect(button('30 天')).toHaveAttribute('aria-pressed','true');
  fetcher.mockClear();
  pageStatus = 200;
  click('重新整理');
  await waitFor(() => expect(fetcher.mock.calls.at(-1)![0]).toContain('days=30'));
});

test('總覽離線時無法切換天數，恢復連線後仍重整 14 天',async () => {
  start('/admin');
  await screen.findByText('每日趨勢');
  fetcher.mockClear();
  // The browser can report disconnection before the offline event arrives.
  vi.spyOn(navigator,'onLine','get').mockReturnValue(false);
  click('30 天');
  connection(false);
  expect(button('14 天')).toBeDisabled();
  expect(button('30 天')).toBeDisabled();
  click('30 天');
  expect(button('14 天')).toHaveAttribute('aria-pressed','true');
  expect(fetcher).not.toHaveBeenCalled();

  connection(true);
  await screen.findByText('已恢復連線，資料已重新整理');
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/admin/overview?days=14']);
  expect(button('30 天')).toBeEnabled();
});

test.each(['overview','audit','unknown'])('未定義路由 /admin/%s 取代為總覽',async path => {
  const router = start('/admin/'+path);
  await screen.findByText('每日趨勢');
  expect(router.state.location.pathname).toBe('/admin');
  expect(router.state.historyAction).toBe('REPLACE');
});

test('切換期間保留讀值節點並選取最後一天',async () => {
  start('/admin');
  await screen.findByText('每日趨勢');
  const readout = document.getElementById('chart-readout');
  fireEvent.keyDown(document.querySelector('.admin-chart')!,{key:'Home'});
  for (const days of [30,14]) {
    click(days+' 天');
    await waitFor(() => expect(readout).toHaveTextContent('12/'+days+'（'));
    expect(document.getElementById('chart-readout')).toBe(readout);
    expect(readout).toHaveTextContent('今天');
  }
});

test('搜尋期間保留清單，晚到的舊查詢不能覆蓋新結果，跨視圖不沿用',async () => {
  const router = start();
  await screen.findByText('1 / 2');
  const first = defer(), second = defer();
  get = path => path.includes('q=first') ? first.promise : second.promise;
  for (const q of ['first','none']) {
    await act(async () => {await router.navigate('?q='+q);});
    const list = document.querySelector('.admin-tablecard')!;
    expect(list).toHaveAttribute('aria-busy','true');
    expect(list).toHaveTextContent('小文');
    expect(list).toHaveTextContent('1 / 2');
    expect(screen.queryByText('正在載入…')).toBeNull();
  }
  await act(async () => second.resolve(json({items:[],page:1,pageSize:20,total:0})));
  await act(async () => first.resolve(handle('/api/admin/users?q=first&page=1')));
  expect(screen.getByText(/找不到符合「none」/)).toBeVisible();
  const next = defer();
  get = () => next.promise;
  await act(async () => {await router.navigate('/admin/households');});
  expect(screen.queryByText(/找不到符合/)).toBeNull();
  expect(screen.getByText('正在載入…')).toBeInTheDocument();
});

test('預設查詢 400 重設取消草稿計時器，只重新載入一次',async () => {
  pageStatus = 400;
  const router = start();
  await screen.findByText('查詢條件無法使用');
  vi.useFakeTimers();
  pageStatus = 200;
  fetcher.mockClear();
  const input = screen.getByRole('searchbox');
  fireEvent.change(input,{target:{value:'abc'}});
  click('重設搜尋與分頁');
  expect(input).toHaveFocus();
  expect(input).toHaveValue('');
  await act(() => vi.advanceTimersByTimeAsync(300));
  fireEvent.change(input,{target:{value:'   '}});
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(input).toHaveValue('   ');
  fireEvent.submit(input.closest('form')!);
  expect(input).toHaveValue('');
  expect(router.state.location.search).toBe('');
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/admin/users?page=1&pageSize=20']);
});

test.each([undefined,null,'true'])('撤銷前權限 %j 無法確認，保留前台管理入口',async isAdmin => {
  auth();
  await open();
  ask();
  get = path => path.endsWith('/session') ? json({...admin,isAdmin}) : handle(path);
  send();
  await screen.findByText('無法確認目前操作身分，操作尚未送出，請稍後再試。');
  expect(posts()).toHaveLength(0);
  expect(screen.queryByText('沒有系統管理權限')).toBeNull();
  click('取消');
  fireEvent.click(button('關閉詳情'));
  history.pushState({},'', '/household');
  fireEvent(window,new PopStateEvent('popstate'));
  expect(await findRole('link', {name:'系統管理'})).toBeInTheDocument();
});

test.each([200,500])('操作回饋仍在時刷新 %s 不搶走關閉詳情焦點',async status => {
  start();
  await open();
  ask();
  const pending = defer();
  get = path => path.endsWith(id) ? pending.promise : handle(path);
  send();
  await screen.findByText('正在重新整理畫面…');
  await waitFor(() => expect(document.getElementById('feedback')).toHaveFocus());
  const close = button('關閉詳情');
  close.focus();
  await act(async () => pending.resolve(json(user,status)));
  expect(screen.queryByText('正在重新整理畫面…')).toBeNull();
  expect(close).toHaveFocus();
});

// MF-9：前次查詢的列在新查詢完成前仍顯示，但不可換頁或開啟詳情。
const rowButtons = () => [...document.querySelectorAll<HTMLButtonElement>('.admin-rowbtn,.admin-mcard')];
test.each([
  ['pending','表格'],['pending','卡片'],['failed','表格'],['failed','卡片'],
] as const)('搜尋 B %s 時舊 A 的分頁與%s列不改寫查詢、不開抽屜',async (state,layout) => {
  const mobile = layout === '卡片';
  const router = start('/admin/users?q=alice&page=2');
  await screen.findByText('2 / 2');
  const pending = defer();
  get = path => path.includes('q=bob') ? pending.promise : handle(path);
  const input = screen.getByRole('searchbox');
  fireEvent.change(input,{target:{value:'bob'}});
  fireEvent.submit(input.closest('form')!);
  if (state === 'failed') {
    await act(async () => pending.resolve(json({},500)));
    await screen.findByText('無法載入使用者管理');
  }
  const list = document.querySelector('.admin-tablecard')!;
  expect(list).toHaveAttribute('aria-busy',String(state === 'pending'));
  expect(list).toHaveTextContent('小文');
  expect(document.querySelector('.admin-stale')).toHaveTextContent(state === 'pending' ? '正在載入目前的查詢結果' : '目前的查詢結果尚未載入');
  const previous = button('上一頁');
  expect(previous).toBeEnabled();
  expect(previous).toHaveAttribute('aria-disabled','true');
  for (const row of rowButtons()) expect(row).toHaveAttribute('aria-disabled','true');
  fetcher.mockClear();
  previous.focus();
  fireEvent.click(previous);
  expect(previous).toHaveFocus();
  expect(button('下一頁')).toBeDisabled();
  fireEvent.click(rowButtons()[Number(mobile)]);
  await act(async () => {});
  expect(new URLSearchParams(router.state.location.search).get('q')).toBe('bob');
  expect(router.state.location.search).not.toContain('page');
  expect(fetcher.mock.calls.map(([path]) => path).filter(path => path.includes('alice') || path.endsWith(id))).toEqual([]);
  expect(document.getElementById('drawer')).toBeNull();
  if (state === 'pending') await act(async () => pending.resolve(handle('/api/admin/users?q=bob&page=1')));
  else {
    get = handle;
    click('重試');
  }
  await waitFor(() => expect(document.querySelector('.admin-stale')).toBeNull());
  expect(button('下一頁')).not.toHaveAttribute('aria-disabled');
  await open(false,mobile);
  expect(document.getElementById('drawer')).toBeInTheDocument();
});

test('預設查詢載入中清除舊空結果，也取消新草稿與其 debounce',async () => {
  const router = start('/admin/users?q=none');
  await screen.findByText(/找不到符合「none」/);
  const pending = defer();
  get = () => pending.promise;
  fireEvent.click(screen.getAllByRole('button',{name:'清除搜尋'})[0]);
  expect(router.state.location.search).toBe('');
  expect(screen.getByText(/找不到符合「none」/)).toBeVisible();
  vi.useFakeTimers();
  fetcher.mockClear();
  const input = screen.getByRole('searchbox');
  fireEvent.change(input,{target:{value:'draft'}});
  // The empty result on screen belongs to「none」, not the default query now loading: its 清除搜尋 is locked.
  const stalePanel = getRole('button', {name:'清除搜尋'}, document.querySelector<HTMLElement>('.admin-empty')!);
  expect(stalePanel).toHaveAttribute('aria-disabled','true');
  fireEvent.click(stalePanel);
  expect(input).toHaveValue('draft');
  // The search box × shares the same clear and still drops the draft and its debounce.
  fireEvent.click(getRole('button', {name:'清除搜尋'}, document.querySelector<HTMLElement>('.admin-search')!));
  expect(input).toHaveValue('');
  expect(input).toHaveFocus();
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(router.state.location.search).toBe('');
  expect(fetcher).not.toHaveBeenCalled();
});

// MF-10：刷新途中斷線不移除已呈現的資料，重連後才以目前查詢取代。
test.each([
  ['page',200],['page',500],['search',200],['search',500],
] as const)('%s GET 進行中離線、原 GET 離線期間回傳 200 仍保留原清單，重連 %s',async (kind,status) => {
  const router = start();
  await screen.findByText('1 / 2');
  const pending = defer();
  get = () => pending.promise;
  if (kind === 'page') fireEvent.click(button('下一頁'));
  else await act(async () => {await router.navigate('?q=bob');});
  connection(false);
  const list = document.querySelector('.admin-tablecard')!;
  expect(list).toHaveTextContent('小文');
  expect(list).toHaveTextContent('1 / 2');
  expect(screen.queryByText('正在載入…')).toBeNull();
  expect(screen.queryByText('目前無法載入資料（離線）')).toBeNull();
  expect(screen.getByText(/畫面顯示離線前載入的資料/)).toBeVisible();
  expect(document.querySelector('.admin-stale')).toBeInTheDocument();
  const target = router.state.location.search;
  // The read sent before the drop answers 200 while still offline: it must not replace A / page 1 or lift the lock.
  const late = kind === 'page' ? 2 : 1;
  await act(async () => pending.resolve(json({page:late,pageSize:20,total:41,items:[{...rows.users,displayName:'延遲回應'}]})));
  expect(list).toHaveAttribute('aria-busy','false');
  expect(list).toHaveTextContent('小文');
  expect(list).toHaveTextContent('1 / 2');
  expect(screen.queryByText('延遲回應')).toBeNull();
  expect(document.querySelector('.admin-stale')).toHaveTextContent('目前的查詢結果尚未載入');
  expect(screen.getByText(/畫面顯示離線前載入的資料/)).toBeVisible();
  expect(button('下一頁')).toHaveAttribute('aria-disabled','true');
  expect(rowButtons()).toHaveLength(2);
  for (const row of rowButtons()) expect(row).toHaveAttribute('aria-disabled','true');
  fetcher.mockClear();
  fireEvent.click(button('下一頁'));
  for (const row of rowButtons()) fireEvent.click(row);
  await act(async () => {});
  expect(router.state.location.search).toBe(target);
  expect(document.getElementById('drawer')).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
  get = path => status === 200 ? handle(path) : json({},status);
  connection(true);
  await waitFor(() => expect(fetcher).toHaveBeenCalled());
  expect(fetcher.mock.calls[0][0]).toBe(kind === 'page' ? '/api/admin/users?page=2&pageSize=20' : '/api/admin/users?q=bob&page=1&pageSize=20');
  if (status === 200) {
    await screen.findByText(kind === 'page' ? '2 / 2' : '1 / 2');
    await waitFor(() => expect(document.querySelector('.admin-stale')).toBeNull());
    expect(button('下一頁')).not.toHaveAttribute('aria-disabled');
    for (const row of rowButtons()) expect(row).not.toHaveAttribute('aria-disabled');
  } else {
    await screen.findByText('無法載入使用者管理');
    expect(document.querySelector('.admin-tablecard')).toHaveTextContent('1 / 2');
    expect(document.querySelector('.admin-stale')).toHaveTextContent('目前的查詢結果尚未載入');
    expect(screen.queryByText('正在載入…')).toBeNull();
    expect(button('下一頁')).toHaveAttribute('aria-disabled','true');
    for (const row of rowButtons()) expect(row).toHaveAttribute('aria-disabled','true');
  }
});

test('離線使清單 GET 失效時不取消 pending 撤銷 POST 與其結果處理',async () => {
  start();
  await open();
  const deferred = defer();
  post = () => deferred.promise;
  ask();
  send();
  await waitFor(() => expect(posts()).toHaveLength(1));
  connection(false);
  await act(async () => deferred.resolve(json({revokedCount:2})));
  expect(await screen.findByText('已強制登出 2 個 Session')).toBeVisible();
  expect(posts()).toHaveLength(1);
});

// MF-11：伺服器帳號 B 與分頁帳號 A 不一致時，只清除不屬於 B 的離線資料。
const serverUser = 'other-admin';
const ownerOf = (userId: string) => ({userId, householdId:id});
const rawCache = (userId: string) => localStorage.setItem(`fresh-days-list-cache:${userId}:${id}`,JSON.stringify({v:1,inventory:[{id}],inventoryFetchedAt:1}));
const hints = {
  A: () => seedOfflineData(),
  B: () => {
    writeOfflineHint(serverUser,home);
    writeCachedList(ownerOf(serverUser),'inventory',[{id}],1);
  },
  none: () => rawCache(id),
  corrupt: () => { rawCache(id); localStorage.setItem('fresh-days-offline-hint','{broken'); },
};
test.each((['preflight','reread'] as const).flatMap(entry => (Object.keys(hints) as (keyof typeof hints)[]).map(hint => [entry,hint] as const)))(
  '%s 發現帳號 B（hint %s）只清除其他帳號資料並顯示 mismatch',async (entry,hint) => {
    if (entry === 'preflight') {
      auth();
      await open();
      ask(1);
      hints[hint]();
      session = {...admin,userId:serverUser};
      send();
    } else {
      get = path => path.endsWith('/session') ? json({...admin,isAdmin:'true'}) : handle(path);
      auth();
      await screen.findByText('無法確認管理員身分');
      hints[hint]();
      get = path => path.endsWith('/session') ? json({...admin,userId:serverUser}) : handle(path);
      click('重試');
    }
    await screen.findByText('登入帳號已變更');
    expect(document.querySelector('.admin-shell')).toBeNull();
    expect(posts()).toHaveLength(0);
    expect(readCachedList(ownerOf(id),'inventory')).toBeNull();
    if (hint === 'B') {
      expect(readOfflineHint()?.userId).toBe(serverUser);
      expect(readCachedList(ownerOf(serverUser),'inventory')).not.toBeNull();
    } else {
      expect(readOfflineHint()).toBeNull();
      expect(localStorage.getItem('fresh-days-offline-hint')).toBeNull();
    }
  });

test.each([{},{...admin,userId:''},null])('readProfile 回 200 但帳號 ID 無效 %j：走失敗處理，不觸發 mismatch、不清除離線資料',async body => {
  get = path => path.endsWith('/session') ? json({...admin,isAdmin:'true'}) : handle(path);
  auth();
  await screen.findByText('無法確認管理員身分');
  seedOfflineData();
  const checks = () => fetcher.mock.calls.filter(([path]) => path === '/api/auth/session').length;
  const before = checks();
  get = path => path.endsWith('/session') ? json(body) : handle(path);
  click('重試');
  await waitFor(() => expect(checks()).toBe(before+1));
  await screen.findByText('無法確認管理員身分');
  expect(screen.queryByText('登入帳號已變更')).toBeNull();
  expect(readOfflineHint()?.userId).toBe(id);
  expect(readCachedList(cacheOwner,'inventory')).not.toBeNull();
});

test.each([{isAdmin:true},{...admin,userId:''},null])('啟動時 session 回 200 但帳號 ID 無效 %j：顯示可重試錯誤 Gate、不清除離線資料、不讀取後台，重試成功進入後台',async body => {
  seedOfflineData();
  get = path => path.endsWith('/session') ? json(body) : handle(path);
  auth();
  await screen.findByText('無法確認管理員身分');
  expect(document.querySelector('.admin-shell')).toBeNull();
  expect(fetcher.mock.calls.some(([path]) => String(path).startsWith('/api/admin/'))).toBe(false);
  expect(readOfflineHint()?.userId).toBe(id);
  expect(readCachedList(cacheOwner,'inventory')).not.toBeNull();
  expect(readCachedList(cacheOwner,'shopping')).not.toBeNull();
  get = handle;
  click('重試');
  await screen.findAllByText('小文');
  expect(document.querySelector('.admin-shell')).not.toBeNull();
  expect(readOfflineHint()?.userId).toBe(id);
});

// MF-12：確認窗斷線只在主按鈕即將停用時移交焦點，重連後不遺失焦點。
async function confirmToken() {
  start();
  await open();
  await ready();
  ask(1);
  return {cancel: document.querySelector<HTMLElement>('#confirm [data-cancel]')!, status: document.getElementById('confirm-status')!};
}
test('焦點在取消時斷線與重連都留在取消',async () => {
  const {cancel,status} = await confirmToken();
  expect(cancel).toHaveFocus();
  connection(false);
  expect(cancel).toHaveFocus();
  expect(status).toBeVisible();
  expect(status).toHaveTextContent('目前離線');
  connection(true);
  await waitFor(() => expect(status).not.toBeVisible());
  expect(cancel).toHaveFocus();
  expect(document.getElementById('confirm')).toBeInTheDocument();
});
test.each(['same','changed','failed'] as const)('焦點在主按鈕時斷線移至狀態列，重連 %s 焦點仍在確認或回饋範圍',async outcome => {
  const {cancel,status} = await confirmToken();
  const primary = document.querySelector<HTMLElement>('#confirm .admin-btn-danger')!;
  primary.focus();
  connection(false);
  expect(status).toHaveFocus();
  expect(primary).toBeDisabled();
  if (outcome === 'changed') detail.mcpTokens[0] = {...detail.mcpTokens[0],lastUsedAt:now};
  if (outcome === 'failed') detailStatus = 500;
  connection(true);
  if (outcome === 'same') {
    await waitFor(() => expect(status).not.toBeVisible());
    expect(document.getElementById('confirm')).toBeInTheDocument();
    expect(cancel).toHaveFocus();
  } else if (outcome === 'changed') {
    await screen.findByText('項目狀態已變更，已取消原本的確認');
    expect(document.getElementById('confirm')).toBeNull();
    await waitFor(() => expect(document.getElementById('feedback')).toHaveFocus());
  } else {
    await waitFor(() => expect(status).toHaveTextContent('無法取得最新狀態'));
    expect(status).toBeVisible();
    expect(status).toHaveFocus();
    expect(document.getElementById('confirm')).toContainElement(document.activeElement as HTMLElement);
  }
  expect(document.activeElement).not.toBe(document.body);
  expect(document.activeElement).not.toBe(primary);
});

const detailReads = () => fetcher.mock.calls.filter(([path]) => String(path).endsWith(id));
test.each([200,404])('抽屜初次詳情 GET 進行中斷線，離線期間延遲回傳 %i 不覆寫、不刷新清單，重連後才更新',async status => {
  start();
  const row = (await screen.findAllByText('小文'))[0];
  const late = defer();
  get = path => path.endsWith(id) ? late.promise : handle(path);
  fireEvent.click(row);
  await waitFor(() => expect(detailReads()).toHaveLength(1));
  connection(false);
  expect(drawer().getByText('資料未能重新整理')).toBeVisible();
  fetcher.mockClear();
  await act(async () => late.resolve(json({...user,displayName:'舊名字'},status)));
  expect(fetcher).not.toHaveBeenCalled();
  expect(getRole('heading', {name:'無法載入詳情'}, drawerElement())).toBeVisible();
  expect(drawer().queryByText('基本資料')).toBeNull();
  expect(drawer().queryByText('舊名字')).toBeNull();
  expect(drawer().queryByText('找不到此使用者')).toBeNull();
  get = handle;
  connection(true);
  await drawer().findByText('基本資料');
  await ready();
  expect(detailReads()).toHaveLength(1);
  expect(screen.queryByText('舊名字')).toBeNull();
});

test('抽屜刷新 GET 進行中斷線，延遲回應不覆寫也不解鎖，pending POST 不受影響',async () => {
  start();
  await open();
  await ready();
  const deferred = defer();
  post = () => deferred.promise;
  ask();
  send();
  await waitFor(() => expect(posts()).toHaveLength(1));
  connection(false);
  expect(document.getElementById('confirm')).toBeInTheDocument();
  expect(document.getElementById('confirm-status')).toHaveFocus();
  await act(async () => deferred.resolve(json({revokedCount:1})));
  expect(document.getElementById('confirm')).toBeNull();
  expect(document.getElementById('feedback')).toBeInTheDocument();
  expect(posts()).toHaveLength(1);
  const late = defer();
  get = path => path.endsWith(id) ? late.promise : handle(path);
  fetcher.mockClear();
  connection(true);
  await waitFor(() => expect(detailReads()).toHaveLength(1));
  expect(document.querySelector('[data-action]')).toBeDisabled();
  connection(false);
  fetcher.mockClear();
  await act(async () => late.resolve(json({...user,displayName:'舊名字'})));
  expect(fetcher).not.toHaveBeenCalled();
  expect(drawer().queryByText('舊名字')).toBeNull();
  expect(document.querySelector('[data-action]')).toBeDisabled();
  get = handle;
  connection(true);
  await waitFor(() => expect(detailReads()).toHaveLength(1));
  await ready();
  expect(screen.queryByText('舊名字')).toBeNull();
  expect(posts()).toHaveLength(0);
});

test('預設查詢 400 後斷線，重設按鈕停用且不發出請求，重連後可重設重新載入',async () => {
  pageStatus = 400;
  start();
  await screen.findByText('查詢條件無法使用');
  connection(false);
  fetcher.mockClear();
  const reset = button('重設搜尋與分頁');
  expect(reset).toBeDisabled();
  fireEvent.click(reset);
  expect(fetcher).not.toHaveBeenCalled();
  expect(screen.getByText('查詢條件無法使用')).toBeVisible();
  pageStatus = 200;
  connection(true);
  expect(fetcher).not.toHaveBeenCalled();
  expect(reset).toBeEnabled();
  fireEvent.click(reset);
  await screen.findAllByText('小文');
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/admin/users?page=1&pageSize=20']);
});
test('帶 hint 的後台重連檢查未回應時再次斷線並返回鮮日子，晚到的 401 不清除 hint 與快取、不換掉離線家庭畫面',async () => {
  offlineHint();
  writeCachedList({userId:id,householdId:id},'inventory',[{id:'milk',name:'牛奶'}],1);
  connection(false);
  get=()=>{throw new TypeError();};
  auth('/admin');
  await offlineGate();
  const pending=defer();
  get=path=>path.endsWith('/session') ? pending.promise : handle(path);
  connection(true);
  await waitFor(() => expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/session'))).toBe(true));
  // Offline again: the household view's own list reads cannot reach the server either.
  get=path=>{
    if (path.endsWith('/session')) return pending.promise;
    throw new TypeError();
  };
  connection(false);
  click('返回鮮日子');
  await waitFor(() => expect(location.pathname).toBe('/today'));
  // The cached inventory is shown; the recommendations have no cached copy.
  await screen.findByText('離線中，還沒有可以看的推薦');
  await act(async () => pending.resolve(json({},401)));
  await act(async () => { await new Promise(resolve => setTimeout(resolve,20)); });
  expect(readOfflineHint()?.userId).toBe(id);
  expect(readCachedList({userId:id,householdId:id},'inventory')).not.toBeNull();
  expect(screen.getByText('離線中，還沒有可以看的推薦')).toBeInTheDocument();
  expect(screen.queryByText('今天先吃哪一樣，打開就知道。')).toBeNull();
});
test('帶 hint 的後台重連失敗顯示錯誤 Gate 後返回鮮日子，仍顯示快取的離線家庭畫面',async () => {
  offlineHint();
  writeCachedList({userId:id,householdId:id},'inventory',[{id:'milk',name:'牛奶'}],1);
  connection(false);
  get=()=>{throw new TypeError();};
  auth('/admin');
  await offlineGate();
  get=path=>path.endsWith('/session') ? json({},500) : handle(path);
  connection(true);
  await screen.findByText('無法確認管理員身分');
  get=()=>{throw new TypeError();};
  click('返回鮮日子');
  await waitFor(() => expect(location.pathname).toBe('/today'));
  // The cached inventory is shown; the recommendations have no cached copy.
  await screen.findByText('離線中，還沒有可以看的推薦');
  expect(screen.queryByText('無法連線到鮮日子。')).toBeNull();
  expect(readOfflineHint()?.userId).toBe(id);
});
test.each(['admin','member','fail'])('帶 hint 離線開啟後台，仍離線時按重試不查驗、維持離線 Gate，重連自動重查 → %s',async outcome => {
  offlineHint();
  connection(false);
  get=()=>{throw new TypeError();};
  auth('/admin');
  await offlineGate();
  fetcher.mockClear();
  click('重試');
  await act(async () => { await new Promise(resolve => setTimeout(resolve,20)); });
  expect(fetcher).not.toHaveBeenCalled();
  expect(screen.getByText('系統管理需要網路連線')).toBeInTheDocument();
  expect(screen.queryByText('無法確認管理員身分')).toBeNull();
  get=outcome==='fail' ? path=>path.endsWith('/config') ? json({},500) : handle(path) : handle;
  session=outcome==='member' ? {...admin,isAdmin:false} as unknown as typeof admin : admin;
  connection(true);
  await screen.findByText(outcome==='admin' ? '每日趨勢' : outcome==='member' ? '沒有系統管理權限' : '無法確認管理員身分');
  expect(fetcher.mock.calls.some(([path]) => path==='/api/auth/config')).toBe(true);
  expect(readOfflineHint()?.userId).toBe(id);
});
test.each([['{}',{}],['空 userId',{userId:''}],['null',null],['非字串 userId',{userId:42}]] as const)(
  '未登入後台重試時 session 回 200 %s：顯示可重試錯誤，不清除離線資料、不安裝 session',async (_,body) => {
  session=null;
  auth('/admin');
  await screen.findByText('需要管理員登入');
  seedOfflineData();
  get=path=>path.endsWith('/session') ? json(body) : handle(path);
  click('重新檢查登入狀態');
  await screen.findByText('無法確認管理員身分');
  expect(readOfflineHint()?.userId).toBe(id);
  for (const list of ['inventory','shopping'] as const) expect(readCachedList(cacheOwner,list)).not.toBeNull();
  expect(fetcher.mock.calls.some(([path]) => path.startsWith('/api/admin/'))).toBe(false);
  get=handle;
  session=admin;
  click('重試');
  await screen.findByText('每日趨勢');
});

// Round 30: /admin renders displayName and email as React children (the workbench sidebar, the 403 Gate), so a session
// whose name or email is an object or array is a failed read on every path that admits a session.
const badDisplay = [
  ['物件 displayName',{...admin,displayName:{text:'管理員'}}],
  ['陣列 displayName',{...admin,displayName:['管理員']}],
  ['物件 email',{...admin,email:{address:email}}],
  ['陣列 email',{...admin,email:[email]}],
  ['非管理員的物件 email',{...admin,isAdmin:false,email:{address:email}}],
  // Round 31: users.email is never null, and the household account card falls back to it for the name.
  ['缺少 email',{userId:id,displayName:'管理員',isAdmin:true,canClaimLegacy:false}],
  ['null email',{...admin,email:null}],
  ['數字 email',{...admin,email:7}],
] as const;
test('isSession 檢查帳號 ID 與可顯示的名稱、email',() => {
  for (const [,body] of badDisplay) expect(isSession(body)).toBe(false);
  expect(isSession(admin)).toBe(true);
  expect(isSession({...admin,displayName:undefined})).toBe(true);
  expect(isSession({userId:id,email,displayName:null})).toBe(true);
  expect(isSession({userId:id,email})).toBe(true);
  expect(isSession({userId:id,email:''})).toBe(true);
  expect(isSession({userId:id,email:null,displayName:null})).toBe(false);
  expect(isSession({userId:id})).toBe(false);
  expect(isSession({...admin,email:7})).toBe(false);
  for (const body of [null,undefined,{},{userId:''},{userId:42}]) expect(isSession(body)).toBe(false);
});
test.each(badDisplay)('啟動時 session 回 200 但%s：顯示可重試錯誤 Gate、不清除離線資料，重試成功進入後台',async (_,body) => {
  seedOfflineData();
  get = path => path.endsWith('/session') ? json(body) : handle(path);
  auth('/admin');
  await screen.findByText('無法確認管理員身分');
  expect(document.querySelector('.admin-shell')).toBeNull();
  expect(fetcher.mock.calls.some(([path]) => String(path).startsWith('/api/admin/'))).toBe(false);
  expect(readOfflineHint()?.userId).toBe(id);
  for (const list of ['inventory','shopping'] as const) expect(readCachedList(cacheOwner,list)).not.toBeNull();
  get = handle;
  click('重試');
  await screen.findByText('每日趨勢');
  expect(screen.getByText('管理員')).toBeVisible();
});
test.each(badDisplay)('Google 登入回 200 但%s：顯示登入失敗，不清除離線資料、不安裝 session',async (_,body) => {
  google();
  await screen.findByText('登入測試');
  seedOfflineData();
  post=()=>json(body);
  click('登入測試');
  await screen.findByText('Google 登入失敗，請再試一次。');
  expect(screen.queryByText('登出')).toBeNull();
  expect(readOfflineHint()?.userId).toBe(id);
  for (const list of ['inventory','shopping'] as const) expect(readCachedList(cacheOwner,list)).not.toBeNull();
  post=()=>json(admin);
  click('登入測試');
  await screen.findByText('登出');
});
test.each(badDisplay)('未登入後台重試時 session 回 200 但%s：顯示可重試錯誤，不清除離線資料、不安裝 session',async (_,body) => {
  session=null;
  auth('/admin');
  await screen.findByText('需要管理員登入');
  seedOfflineData();
  get=path=>path.endsWith('/session') ? json(body) : handle(path);
  click('重新檢查登入狀態');
  await screen.findByText('無法確認管理員身分');
  expect(readOfflineHint()?.userId).toBe(id);
  for (const list of ['inventory','shopping'] as const) expect(readCachedList(cacheOwner,list)).not.toBeNull();
  expect(fetcher.mock.calls.some(([path]) => path.startsWith('/api/admin/'))).toBe(false);
  get=handle;
  session=admin;
  click('重試');
  await screen.findByText('每日趨勢');
});
test.each(badDisplay)('readProfile 回 200 但%s：走失敗處理，不觸發 mismatch、不清除離線資料',async (_,body) => {
  get = path => path.endsWith('/session') ? json({...admin,isAdmin:'true'}) : handle(path);
  auth('/admin');
  await screen.findByText('無法確認管理員身分');
  seedOfflineData();
  const checks = () => fetcher.mock.calls.filter(([path]) => path === '/api/auth/session').length;
  const before = checks();
  get = path => path.endsWith('/session') ? json(body) : handle(path);
  click('重試');
  await waitFor(() => expect(checks()).toBe(before+1));
  await screen.findByText('無法確認管理員身分');
  expect(document.querySelector('.admin-shell')).toBeNull();
  expect(screen.queryByText('登入帳號已變更')).toBeNull();
  expect(readOfflineHint()?.userId).toBe(id);
  expect(readCachedList(cacheOwner,'inventory')).not.toBeNull();
  get = handle;
  click('重試');
  await screen.findByText('每日趨勢');
});
test('缺少 displayName 的合法 session 照常進入後台',async () => {
  session = {...admin,displayName:undefined} as unknown as typeof admin;
  auth('/admin');
  await screen.findByText('每日趨勢');
  expect(document.querySelector('.admin-side-who')).toHaveTextContent(email);
});

// Round 31: the route, not the answer's keys, picks the renderer. A validated listing may carry extra fields, so one
// that also carries `series` still renders as a listing (and an out-of-range empty one still returns to the last page).
const withSeries = (path:string) => {
  const answer = handle(path);
  return path.startsWith('/api/admin/overview') ? answer : answer.json().then(body => json({...body,series:[]}));
};
test.each(['users','households','audit-logs'])('%s 清單回應多帶 series 時仍顯示清單',async view => {
  get = withSeries;
  start('/admin/'+view);
  await screen.findByText('1 / 2');
  expect(screen.queryByText('每日趨勢')).toBeNull();
});
test.each(['users','households','audit-logs'])('%s 超出最後一頁且多帶 series 的空清單仍回到最後一頁',async view => {
  get = withSeries;
  const router = start('/admin/'+view+'?page=99');
  await screen.findByText('2 / 2');
  expect(router.state.location.search).toBe('?page=2');
  expect(screen.queryByText('每日趨勢')).toBeNull();
});
test('總覽照常顯示 Dashboard',async () => {
  get = withSeries;
  start('/admin');
  await screen.findByText('每日趨勢');
});
test('家庭詳情多帶 sessions 等使用者欄位，仍依請求的資源類型顯示家庭詳情與抽屜標題',async () => {
  detail = {...structuredClone(home),sessions:user.sessions,email:'extra@example.org',displayName:'不應出現',
    mcpTokens:[{...home.mcpTokens[0],householdName:'不應出現'}],oauthGrants:[{...home.oauthGrants[0],householdName:'不應出現'}]} as unknown as HouseholdDetail;
  start('/admin/households');
  await open(true);
  expect(getRole('heading', {level:2}, drawerElement())).toHaveTextContent('小家庭');
  expect(drawer().getByText('家庭詳情 · 1 位成員')).toBeVisible();
  expect(drawer().getByText('家庭 ID')).toBeVisible();
  expect(drawer().getByText('庫存與採買彙總')).toBeVisible();
  expect(drawer().getByText('invite@example.org')).toBeVisible();
  expect(drawer().queryByText('登入 Session')).toBeNull();
  expect(drawer().queryByText('所屬家庭')).toBeNull();
  expect(drawer().queryByText(/不應出現/)).toBeNull();
  ask(1);
  expect(screen.getByRole('alertdialog')).toHaveTextContent('擁有者 '+email);
  expect(screen.getByRole('alertdialog')).not.toHaveTextContent('不應出現');
});
test('使用者詳情依請求的資源類型照常顯示',async () => {
  start('/admin/users');
  await open();
  expect(getRole('heading', {level:2}, drawerElement())).toHaveTextContent('小文');
  expect(drawer().getByText('使用者詳情 · '+email)).toBeVisible();
  expect(drawer().getByText('使用者 ID')).toBeVisible();
  expect(drawer().getByText('所屬家庭')).toBeVisible();
  expect(drawer().getByText('登入 Session')).toBeVisible();
  expect(drawer().getByText('上線後尚未偵測到登入、Session 或 API 活動。')).toBeVisible();
  expect(drawer().queryByText('庫存與採買彙總')).toBeNull();
  ask(1);
  expect(screen.getByRole('alertdialog')).toHaveTextContent('家庭 小家庭');
});
// Round 32: the LINE row belongs to the household layout picked by the requested view, not to a `line` key in the answer.
test.each([['物件',{isBound:true,bindingCount:3,boundAt:null}],['null',null]] as const)('使用者詳情多帶 line（%s）時不顯示 LINE 通知且不崩潰',async (_,line) => {
  detail = {...structuredClone(user),line} as unknown as UserDetail;
  start('/admin/users');
  await open();
  expect(drawer().getByText('使用者詳情 · '+email)).toBeVisible();
  expect(drawer().getByText('登入 Session')).toBeVisible();
  expect(drawer().queryByText('LINE 通知')).toBeNull();
  expect(drawer().queryByText('已綁定')).toBeNull();
  expect(drawer().queryByText('未綁定')).toBeNull();
});
test('家庭詳情照常顯示 LINE 通知',async () => {
  detail = structuredClone(home);
  start('/admin/households');
  await open(true);
  expect(drawer().getByText('LINE 通知')).toBeVisible();
  expect(drawer().getByText('已綁定')).toBeVisible();
  expect(drawer().getByText(/（最近一次，共 2 個綁定）/)).toBeVisible();
});
test.each([['households',true],['users',false]] as const)('%s 目錄依請求的清單類型選擇列版面（桌機表格與手機卡片），額外欄位不改變意義',async (view,extra) => {
  get = async path => {
    const answer = handle(path);
    if (!extra || new URL(path,location.origin).pathname !== '/api/admin/households') return answer;
    const body = await answer.json();
    return json({...body,items:body.items.map((r: object) => ({...r,email:'extra@example.org',displayName:'不應出現',householdCount:9}))});
  };
  start('/admin/'+view);
  const title = view === 'households' ? '小家庭' : '小文';
  await screen.findAllByText(title);
  const table = document.querySelector('.admin-table')!;
  const card = document.querySelector('.admin-mcard')!;
  expect(table.querySelector('.admin-rowbtn-title')).toHaveTextContent(title);
  expect(card.querySelector('.admin-mcard-title')).toHaveTextContent(title);
  expect(document.body).not.toHaveTextContent('不應出現');
  expect(document.body).not.toHaveTextContent('extra@example.org');
  const cells = table.querySelectorAll('tbody tr:first-child td');
  if (view === 'households') {
    expect(table.querySelector('thead th')).toHaveTextContent('家庭');
    expect(cells).toHaveLength(9);
    expect(table.querySelector('.admin-rowbtn-sub')).toHaveTextContent('建立');
    expect(cells[6]).toHaveTextContent('已綁定');
    expect(card.querySelector('.admin-mcard-sub')).toHaveTextContent('1 位成員 · LINE 已綁定');
    expect(card).toHaveTextContent('庫存 2 · 即期 1 · 過期 1 · 待買 1 · 邀請 1');
  } else {
    expect(table.querySelector('thead th')).toHaveTextContent('使用者');
    expect(cells).toHaveLength(7);
    expect(table.querySelector('.admin-rowbtn-sub')).toHaveTextContent(email);
    expect(card.querySelector('.admin-mcard-sub')).toHaveTextContent(email);
    expect(card).toHaveTextContent('家庭 1 · Session 1 · MCP 1 · OAuth 1');
  }
});

// Round 38: a refresh that finds the page out of range while a drawer is open (another admin removed the last row on
// page 2 mid-revocation) keeps the drawer and its feedback; the replace to the last page waits until the drawer closes.
const shrunk = (path:string) => {
  if (!path.startsWith('/api/admin/users?')) return handle(path);
  const page = Number(new URL(path,location.origin).searchParams.get('page') ?? 1);
  return json({page,pageSize:20,total:20,items:page > 1 ? [] : [rows.users]});
};
test.each(['pending','result','unsure'] as const)('撤銷%s時清單頁碼超界不卸載抽屜，關閉後才修正到最後一頁',async state => {
  const router = start('/admin/users?page=2');
  await screen.findByText('2 / 2');
  await open();
  await ready();
  const deferred = defer();
  post = () => state === 'pending' ? deferred.promise : state === 'unsure' ? json({},500) : json({revokedCount:1});
  ask();
  send();
  get = shrunk;
  if (state === 'pending') {
    // A list refresh that lands mid-POST (the page's 重新整理 sits behind the modal) must not drop the confirmation.
    fireEvent.click(document.querySelector('.admin-pagehead-tools button')!);
    await waitFor(() => expect(fetcher.mock.calls.at(-1)![0]).toBe('/api/admin/users?page=2&pageSize=20'));
    await act(async () => {});
    expect(screen.getByRole('alertdialog')).toHaveTextContent('登出中');
    await act(async () => deferred.resolve(json({revokedCount:1})));
  }
  if (state === 'unsure') {
    await screen.findByText('伺服器發生錯誤，無法確認撤銷結果');
    click('重新整理狀態');
  }
  const outcome = state === 'unsure' ? '狀態已重新整理：此帳號目前仍有活躍 Session' : '已強制登出 1 個 Session';
  expect(await screen.findByText(outcome)).toBeVisible();
  await ready();
  expect(router.state.location.search).toBe('?page=2');
  expect(document.getElementById('drawer')).not.toBeNull();
  expect(document.getElementById('feedback')).toHaveTextContent(outcome);
  fireEvent.click(button('關閉詳情'));
  await screen.findByText('1 / 1');
  expect(router.state.location.search).toBe('');
  expect(document.getElementById('drawer')).toBeNull();
});
test.each(['換頁','搜尋'])('頁碼超界待修正時手動%s仍關閉抽屜，且不被改寫回最後一頁',async kind => {
  const router = start('/admin/users?page=2');
  await screen.findByText('2 / 2');
  await open();
  await ready();
  get = shrunk;
  post = () => json({revokedCount:1});
  ask();
  send();
  await screen.findByText('已強制登出 1 個 Session');
  await ready();
  const target = kind === '換頁' ? '/admin/users' : '/admin/users?q=bob';
  await act(async () => {await router.navigate(target);});
  expect(document.getElementById('drawer')).toBeNull();
  expect(router.state.location.search).toBe(kind === '換頁' ? '' : '?q=bob');
  if (kind === '搜尋') await screen.findByText('1 / 1');
  expect(router.state.location.search).toBe(kind === '換頁' ? '' : '?q=bob');
});

// Round 39 (MF-14): a drawer opened while the reconnect list read is still in flight waits for that read; whichever of the
// detail and the list answers first, a failed list keeps every revocation locked until a full GET round succeeds.
const listRead = (path:string) => path.startsWith('/api/admin/users?');
async function reconnectWithDrawer() {
  start();
  const row = (await screen.findAllByText('小文'))[0];
  connection(false);
  const list = defer(), info = defer();
  get = path => listRead(path) ? list.promise : path.endsWith(id) ? info.promise : handle(path);
  fetcher.mockClear();
  connection(true);
  await waitFor(() => expect(fetcher.mock.calls.map(([path]) => path)).toEqual(['/api/admin/users?page=1&pageSize=20']));
  fireEvent.click(row);
  await waitFor(() => expect(detailReads()).toHaveLength(1));
  return {list,info};
}
const unlocked = () => document.querySelectorAll('[data-action]:not(:disabled)');
test.each(['詳情先','清單先'])('重連清單刷新期間開啟抽屜，%s回應、清單 500 時保持鎖定，重新整理成功才解除',async order => {
  const {list,info} = await reconnectWithDrawer();
  const answers = [() => info.resolve(json(user)),() => list.resolve(json({},500))];
  for (const answer of order === '詳情先' ? answers : answers.reverse()) {
    await act(async () => answer());
    expect(unlocked()).toHaveLength(0);
  }
  await drawer().findByText('資料未能重新整理');
  expect(getRole('heading', {name:'無法載入詳情'}, drawerElement())).toBeVisible();
  // Details from the unconfirmed round are never shown, so no revocation entry exists to press.
  expect(document.querySelectorAll('[data-action]')).toHaveLength(0);
  expect(document.getElementById('confirm')).toBeNull();
  expect(posts()).toHaveLength(0);
  get = handle;
  fireEvent.click(getRole('button', {name:'重新整理'}, drawerElement()));
  await ready();
  expect(screen.queryByText('無法載入小文')).toBeNull();
  post = () => json({revokedCount:1});
  ask();
  send();
  await screen.findByText('已強制登出 1 個 Session');
  expect(posts()).toHaveLength(1);
});
test('重連清單刷新期間開啟抽屜，清單與詳情皆成功時解除鎖定',async () => {
  const {list,info} = await reconnectWithDrawer();
  await act(async () => list.resolve(json({page:1,pageSize:20,total:21,items:[rows.users]})));
  expect(unlocked()).toHaveLength(0);
  await act(async () => info.resolve(json(user)));
  await ready();
  expect(drawer().queryByText('資料未能重新整理')).toBeNull();
});
test('重連清單刷新期間開啟抽屜後再次斷線，晚到的清單與詳情不解除新一輪鎖定',async () => {
  const {list,info} = await reconnectWithDrawer();
  connection(false);
  await act(async () => {
    list.resolve(json({page:1,pageSize:20,total:21,items:[rows.users]}));
    info.resolve(json(user));
  });
  expect(getRole('heading', {name:'無法載入詳情'}, drawerElement())).toBeVisible();
  expect(unlocked()).toHaveLength(0);
  const again = defer();
  get = path => listRead(path) ? again.promise : handle(path);
  connection(true);
  await waitFor(() => expect(detailReads()).toHaveLength(2));
  await act(async () => {});
  expect(getRole('heading', {name:'載入中…'}, drawerElement())).toBeVisible();
  expect(unlocked()).toHaveLength(0);
  await act(async () => again.resolve(json({page:1,pageSize:20,total:21,items:[rows.users]})));
  await ready();
  expect(posts()).toHaveLength(0);
});

// Round 39 (MF-15): an out-of-range answer while the drawer is open never becomes the list on screen, so neither the
// drawer's lifetime nor a delayed or failed correction read can show an impossible range.
const impossible = () => {
  expect(document.body).not.toHaveTextContent('2 / 1');
  expect(document.body).not.toHaveTextContent('第 21–20 筆');
};
async function beyondWithDrawer(list: (path:string) => Response|Promise<Response> = shrunk) {
  const router = start('/admin/users?page=2');
  await screen.findByText('2 / 2');
  await open();
  await ready();
  get = list;
  post = () => json({revokedCount:1});
  ask();
  send();
  await screen.findByText('已強制登出 1 個 Session');
  await ready();
  expect(router.state.location.search).toBe('?page=2');
  impossible();
  return router;
}
test.each(['延遲','500'])('抽屜開啟時頁碼超界，關閉後第 1 頁修正 GET %s期間不顯示無效分頁',async kind => {
  await beyondWithDrawer();
  const first = defer();
  get = path => path === '/api/admin/users?page=1&pageSize=20' ? (kind === '500' ? json({},500) : first.promise) : shrunk(path);
  fireEvent.click(button('關閉詳情'));
  if (kind === '500') await screen.findByText('無法載入使用者管理');
  else await screen.findByText('正在載入目前的查詢結果');
  impossible();
  expect(screen.getByText('2 / 2')).toBeVisible();
  expect(document.querySelector('.admin-rowbtn')).toHaveAttribute('aria-disabled','true');
  if (kind === '500') {
    expect(screen.getByText('目前的查詢結果尚未載入')).toBeVisible();
    get = shrunk;
    click('重試');
  } else {
    await act(async () => first.resolve(await shrunk('/api/admin/users?page=1&pageSize=20')));
  }
  await screen.findByText('1 / 1');
  impossible();
  expect(document.querySelector('.admin-stale')).toBeNull();
});
test('抽屜開啟時頁碼超界後手動搜尋，舊頁碼修正不覆蓋新查詢且不顯示無效分頁',async () => {
  const router = await beyondWithDrawer();
  await act(async () => {await router.navigate('/admin/users?q=bob');});
  await screen.findByText('1 / 1');
  expect(router.state.location.search).toBe('?q=bob');
  impossible();
});
test('抽屜開啟時頁碼超界且總數為 0，關閉後顯示空狀態且不渲染分頁列',async () => {
  await beyondWithDrawer(path => listRead(path)
    ? json({page:Number(new URL(path,location.origin).searchParams.get('page') ?? 1),pageSize:20,total:0,items:[]}) : handle(path));
  expect(screen.getByText('2 / 2')).toBeInTheDocument();
  fireEvent.click(button('關閉詳情'));
  await screen.findByText('目前沒有使用者');
  expect(document.querySelector('.admin-pager')).toBeNull();
  impossible();
});
