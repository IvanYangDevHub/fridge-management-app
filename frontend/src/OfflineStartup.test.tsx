// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import AuthApp from './AuthApp';
import { UNAUTHORIZED_EVENT } from './network';

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const empty = (status: number) => new Response(null, { status });
const milk = { id: 'milk', name: '鮮奶', quantity: 1, unit: '瓶', location: 'fridge', category: 'dairy', expiresAt: null, status: 'active', version: 1 };
const egg = { id: 'egg', name: '雞蛋', quantity: 6, unit: '個', location: 'fridge', category: 'protein', expiresAt: null, status: 'active', version: 1 };
const salt = { id: 'salt', name: '鹽', completed: false, version: 1 };
const home = { id: 'home', name: '台中家', role: 'owner' };
const cottage = { id: 'cottage', name: '台北家', role: 'member' };
const HINT = 'fresh-days-offline-hint';
const cacheKey = (user: string, household: string) => `fresh-days-list-cache:${user}:${household}`;

type Handler = (path: string, init?: RequestInit) => Response | Promise<Response> | undefined;
/** A fake API: everything answers until `offline`, which fails like fetch without a network. */
function serve() {
  const server = {
    offline: false,
    user: 'alice',
    session: 200,
    households: [home, cottage] as unknown[],
    householdsStatus: 200,
    lists: {
      home: { inventory: [milk] as unknown[], shopping: [salt] as unknown[] },
      cottage: { inventory: [egg] as unknown[], shopping: [] as unknown[] },
    } as Record<string, { inventory: unknown[]; shopping: unknown[] }>,
    handle: undefined as Handler | undefined,
    calls: [] as string[],
  };
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    server.calls.push(`${init?.method ?? 'GET'} ${path}`);
    const custom = server.handle?.(path, init);
    if (custom) return custom;
    if (server.offline) throw new TypeError('Failed to fetch');
    if (path === '/api/auth/config') return json({ mode: 'phase-two', googleClientId: 'client' });
    if (path === '/api/auth/session') return server.session === 200 ? json({ userId: server.user, email: `${server.user}@gmail.com`, canClaimLegacy: false, displayName: 'Alice', avatarId: 'milk' }) : empty(server.session);
    if (path === '/api/auth/logout' || path.startsWith('/api/auth/account')) return empty(204);
    if (path === '/api/households') return server.householdsStatus === 200 ? json(server.households) : empty(server.householdsStatus);
    const list = /^\/api\/households\/([^/]+)\/(inventory|shopping)$/.exec(path);
    if (list) return json(server.lists[list[1]][list[2] as 'inventory' | 'shopping']);
    const roster = /^\/api\/households\/([^/]+)\/members$/.exec(path);
    // The signed-in account's own row, with the role it has in that household.
    const role = (server.households as { id: string; role: string }[]).find((household) => household.id === roster?.[1])?.role;
    if (roster) return json([{ userId: server.user, email: 'alice-member@gmail.com', role, displayName: 'Alice', avatarId: 'milk', roleLabel: null }]);
    if (path.endsWith('/invitations')) return json([]);
    throw new Error(`unexpected ${path}`);
  });
  vi.stubGlobal('fetch', fetcher);
  return server;
}
/** The GIS stand-in of Landing.test: the rendered button answers with a credential once clicked. */
function installGoogle() {
  let receive: (response: { credential: string }) => void;
  const initialize = vi.fn(({ callback }: { client_id: string; callback: typeof receive }) => { receive = callback; });
  const renderButton = vi.fn((node: HTMLElement) => {
    const button = document.createElement('button');
    button.textContent = '使用 Google 登入';
    button.onclick = () => receive({ credential: 'google-token' });
    node.append(button);
  });
  vi.stubGlobal('google', { accounts: { id: { initialize, renderButton } } });
  return initialize;
}
const configCalls = (server: { calls: string[] }) => server.calls.filter((call) => call === 'GET /api/auth/config').length;
/** Signs in again from the sign-in page: the Google button must have been set up with the real client ID. */
async function signInAgain(server: ReturnType<typeof serve>, initialize: ReturnType<typeof installGoogle>) {
  expect(initialize).toHaveBeenLastCalledWith(expect.objectContaining({ client_id: 'client' }));
  expect(initialize).not.toHaveBeenCalledWith(expect.objectContaining({ client_id: '' }));
  server.handle = (path) => path === '/api/auth/google'
    ? json({ userId: 'alice', email: 'alice@gmail.com', canClaimLegacy: false, displayName: 'Alice', avatarId: 'milk' }) : undefined;
  fireEvent.click(screen.getByRole('button', { name: '使用 Google 登入' }));
  await settle();
  expect(server.calls).toContain('POST /api/auth/google');
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
  expect(bar()).toBeNull();
}
const setOnline = (online: boolean) => Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function settle() {
  for (let index = 0; index < 8; index++) await tick();
}
const at = new Date(2026, 11, 20, 14, 32).getTime();
const hint = (household = home, user = 'alice') => JSON.stringify({ v: 1, userId: user, householdId: household.id, householdName: household.name, savedAt: at });
const cache = (inventory?: unknown[], shopping?: unknown[]) => JSON.stringify({
  v: 1, ...(inventory && { inventory, inventoryFetchedAt: at }), ...(shopping && { shopping, shoppingFetchedAt: at + 60_000 }),
});
const openTab = async (name: string) => {
  fireEvent.click(screen.getByRole('link', { name }));
  await settle();
};
const bar = () => document.getElementById('offline-status');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 20, 18, 0));
  history.replaceState(null, '', '/inventory');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  setOnline(true);
});

test('online, each list read is cached for the account and household, and the hint follows the open household', async () => {
  serve();
  render(<AuthApp />);
  await settle();
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
  expect(JSON.parse(localStorage.getItem(HINT)!)).toEqual({ v: 1, userId: 'alice', householdId: 'home', householdName: '台中家', savedAt: Date.now() });
  expect(JSON.parse(localStorage.getItem(cacheKey('alice', 'home'))!)).toEqual({
    v: 1, inventory: [milk], inventoryFetchedAt: Date.now(), shopping: [salt], shoppingFetchedAt: Date.now(),
  });
  expect(bar()).toBeNull();
});

test('opened offline with a cached household, the lists show with the last update and the household page explains', async () => {
  localStorage.setItem(HINT, hint());
  localStorage.setItem(cacheKey('alice', 'home'), cache([milk], [salt]));
  const server = serve();
  server.offline = true;
  render(<AuthApp />);
  await settle();
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
  expect(bar()).toHaveTextContent('離線模式・最後更新 今天 14:32目前僅供瀏覽，連線後可編輯');
  expect(bar()!.querySelector('time')).toHaveAttribute('datetime', expect.stringMatching(/^2026-12-20T14:32:00[+-]\d\d:\d\d$/));
  expect(screen.getByRole('link', { name: '台中家' })).toBeInTheDocument();
  // The side bar has no email: the hint never stores one.
  expect(document.querySelector('.side-foot')).toHaveTextContent(/^台中家$/);
  await openTab('採買');
  expect(screen.getByText('鹽')).toBeInTheDocument();
  await openTab('家庭');
  expect(screen.getByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  expect(screen.getByText('可以先到「今天」「庫存」「採買」瀏覽上次的清單。')).toBeInTheDocument();
  expect(bar()).toBeNull();
  expect(screen.queryByText('alice-member@gmail.com')).not.toBeInTheDocument();
  expect(server.calls.filter((call) => call.includes('/api/households') && !/(inventory|shopping)$/.test(call))).toEqual([]);
  // Nothing from the failed reads replaced the cached copy.
  expect(JSON.parse(localStorage.getItem(cacheKey('alice', 'home'))!).inventoryFetchedAt).toBe(at);
});

test('opened offline without cached lists, each list page offers a retry that never spins forever', async () => {
  localStorage.setItem(HINT, hint());
  const server = serve();
  server.offline = true;
  history.replaceState(null, '', '/today');
  render(<AuthApp />);
  await settle();
  expect(screen.getByRole('heading', { name: '今天' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '目前沒有網路' })).toBeInTheDocument();
  expect(screen.getByText('本機還沒有可以瀏覽的清單資料。連線後會自動載入。')).toBeInTheDocument();
  expect(bar()).toBeNull();
  expect(document.querySelector('.fab')).toBeNull();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();

  const retry = screen.getByRole('button', { name: '重試' });
  retry.focus();
  fireEvent.click(retry);
  expect(retry).toHaveTextContent('重試中…');
  await settle();
  await tick(600);
  expect(retry).toHaveTextContent(/^重試$/);
  await tick(50);
  expect(document.querySelector('.empty-feedback')).toHaveTextContent('仍然沒有網路，請連線後再試。');

  server.offline = false;
  fireEvent.click(retry);
  await settle();
  await tick(600);
  expect(screen.getByRole('heading', { name: '今天' })).toHaveFocus();
  expect(screen.queryByRole('heading', { name: '目前沒有網路' })).not.toBeInTheDocument();
  expect(document.querySelector('.summary-line')).toHaveTextContent('1項庫存');
  expect(document.querySelector('.side-foot')).toHaveTextContent('台中家alice@gmail.com');
  expect(bar()).toHaveTextContent('已更新至最新資料');
  await tick(2000);
  await tick(180);
  expect(bar()).toBeNull();
});

test('with only the inventory cached, the inventory shows and the shopping page explains', async () => {
  localStorage.setItem(HINT, hint());
  localStorage.setItem(cacheKey('alice', 'home'), cache([milk]));
  serve().offline = true;
  render(<AuthApp />);
  await settle();
  expect(screen.getByRole('heading', { name: '庫存' }).nextElementSibling).toHaveTextContent('1 項');
  expect(bar()).toHaveTextContent('最後更新 今天 14:32');
  await openTab('採買');
  expect(screen.getByRole('heading', { name: '目前沒有網路' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '採買清單' }).nextElementSibling).toBeEmptyDOMElement();
});

test('with only the shopping list cached, today and inventory explain while shopping shows', async () => {
  localStorage.setItem(HINT, hint());
  localStorage.setItem(cacheKey('alice', 'home'), cache(undefined, [salt]));
  serve().offline = true;
  render(<AuthApp />);
  await settle();
  expect(screen.getByRole('heading', { name: '目前沒有網路' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '庫存' }).nextElementSibling).toBeEmptyDOMElement();
  await openTab('採買');
  expect(screen.getByText('鹽')).toBeInTheDocument();
  expect(bar()).toHaveTextContent('最後更新 今天 14:33');
});

test('another account\'s or household\'s cache is never shown', async () => {
  localStorage.setItem(HINT, hint());
  localStorage.setItem(cacheKey('bob', 'home'), cache([egg], [salt]));
  localStorage.setItem(cacheKey('alice', 'cottage'), cache([egg], [salt]));
  serve().offline = true;
  render(<AuthApp />);
  await settle();
  expect(screen.getByRole('heading', { name: '目前沒有網路' })).toBeInTheDocument();
  expect(screen.queryByText('雞蛋')).not.toBeInTheDocument();
});

test.each([
  ['a network error without a hint', false, () => { throw new TypeError('Failed to fetch'); }],
  ['a server error, even with a hint', true, () => empty(503)],
])('%s keeps "無法連線到鮮日子。"', async (_case, hinted, answer) => {
  if (hinted) localStorage.setItem(HINT, hint());
  const server = serve();
  server.handle = (path) => path === '/api/auth/session' ? answer() : undefined;
  render(<AuthApp />);
  await settle();
  expect(screen.getByRole('alert')).toHaveTextContent('無法連線到鮮日子。');
  await tick(10_000);
  expect(screen.getByRole('alert')).toHaveTextContent('無法連線到鮮日子。');
});

test('an expired session clears the hint and every cached list and cannot be bypassed', async () => {
  localStorage.setItem(HINT, hint());
  localStorage.setItem(cacheKey('alice', 'home'), cache([milk], [salt]));
  serve().session = 401;
  render(<AuthApp />);
  await settle();
  expect(screen.getByRole('heading', { name: '登入' })).toBeInTheDocument();
  expect(localStorage.length).toBe(0);
});

test('another account signing in starts from a clean device', async () => {
  localStorage.setItem(HINT, hint(home, 'bob'));
  localStorage.setItem(cacheKey('bob', 'home'), cache([egg], [salt]));
  serve();
  render(<AuthApp />);
  await settle();
  expect(localStorage.getItem(cacheKey('bob', 'home'))).toBeNull();
  expect(JSON.parse(localStorage.getItem(HINT)!).userId).toBe('alice');
  expect(screen.queryByText('雞蛋')).not.toBeInTheDocument();
});

test('with storage switched off the app still starts and loads its lists, just without an offline copy', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage')!;
  Object.defineProperty(window, 'localStorage', { configurable: true, get: () => { throw new DOMException('blocked', 'SecurityError'); } });
  try {
    serve();
    render(<AuthApp />);
    await settle();
    expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
    expect(document.querySelector('.side-foot')).toHaveTextContent('台中家alice@gmail.com');
  } finally {
    Object.defineProperty(window, 'localStorage', descriptor);
  }
});

test('phase one neither reads nor writes the hint or any cache', async () => {
  localStorage.setItem(HINT, hint());
  sessionStorage.setItem('fresh-days-household-code', 'family');
  vi.stubGlobal('fetch', vi.fn(async (path: string) => path === '/api/auth/config' ? json({ mode: 'phase-one' }) : json([milk])));
  render(<AuthApp />);
  await settle();
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
  expect(Object.keys(localStorage)).toEqual([HINT]);
  expect(localStorage.getItem(HINT)).toBe(hint());
});

test('phase one offline: the pairing form becomes the household notice, and the lists stay in memory only', async () => {
  sessionStorage.setItem('fresh-days-household-code', 'family');
  let offline = false;
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (offline) throw new TypeError('Failed to fetch');
    return path === '/api/auth/config' ? json({ mode: 'phase-one' }) : json([milk]);
  }));
  render(<AuthApp />);
  await settle();
  offline = true;
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  expect(bar()).toHaveTextContent('離線模式・最後更新 今天 18:00');
  await openTab('家庭');
  expect(screen.getByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  expect(screen.queryByLabelText('家庭配對碼')).not.toBeInTheDocument();
  expect(localStorage.length).toBe(0);
  offline = false;
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await settle();
  expect(screen.getByLabelText('家庭配對碼')).toBeInTheDocument();
});

test('a start still unanswered after 10 s opens offline with a hint; the late answer then takes over in place', async () => {
  localStorage.setItem(HINT, hint());
  localStorage.setItem(cacheKey('alice', 'home'), cache([milk], [salt]));
  const server = serve();
  let answer!: (response: Response) => void;
  server.handle = (path) => path === '/api/auth/session' ? new Promise<Response>((resolve) => { answer = resolve; }) as never : undefined;
  render(<AuthApp />);
  await settle();
  expect(screen.getByRole('status')).toHaveTextContent('正在連線…');
  await tick(9_999);
  expect(screen.getByRole('status')).toHaveTextContent('正在連線…');
  // The lists are only requested once the app shell opens.
  server.offline = true;
  await tick(1);
  await settle();
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
  expect(bar()).toHaveTextContent('離線模式');
  server.offline = false;
  await act(async () => answer(json({ userId: 'alice', email: 'alice@gmail.com', canClaimLegacy: false })));
  await settle();
  expect(document.querySelector('.side-foot')).toHaveTextContent('台中家alice@gmail.com');
});

test('without a hint a slow start keeps waiting on "正在連線…"', async () => {
  const server = serve();
  server.handle = (path) => path === '/api/auth/session' ? new Promise<Response>(() => {}) as never : undefined;
  render(<AuthApp />);
  await tick(20_000);
  expect(screen.getByRole('status')).toHaveTextContent('正在連線…');
});

test('a late server error after opening offline keeps the offline app', async () => {
  localStorage.setItem(HINT, hint());
  localStorage.setItem(cacheKey('alice', 'home'), cache([milk], [salt]));
  const server = serve();
  let answer!: (response: Response) => void;
  server.handle = (path) => path === '/api/auth/session' ? new Promise<Response>((resolve) => { answer = resolve; }) as never : undefined;
  render(<AuthApp />);
  server.offline = true;
  await tick(10_000);
  await settle();
  await act(async () => answer(empty(503)));
  await settle();
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
  // A late network failure changes nothing either.
  expect(screen.queryByText('無法連線到鮮日子。')).not.toBeInTheDocument();
});

test('a late network failure after opening offline keeps the offline app', async () => {
  localStorage.setItem(HINT, hint());
  localStorage.setItem(cacheKey('alice', 'home'), cache([milk], [salt]));
  const server = serve();
  let fail!: (error: Error) => void;
  server.handle = (path) => path === '/api/auth/session' ? new Promise<Response>((_resolve, reject) => { fail = reject; }) as never : undefined;
  render(<AuthApp />);
  server.offline = true;
  await tick(10_000);
  await settle();
  await act(async () => fail(new TypeError('Failed to fetch')));
  await settle();
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
});

async function openOffline() {
  localStorage.setItem(HINT, hint());
  localStorage.setItem(cacheKey('alice', 'home'), cache([milk], [salt]));
  const server = serve();
  server.offline = true;
  render(<AuthApp />);
  await settle();
  expect(bar()).toHaveTextContent('離線模式');
  return server;
}

test('coming back online to an app opened offline checks the session, then reads households and lists in place', async () => {
  const server = await openOffline();
  server.offline = false;
  server.lists.home.inventory = [milk, egg];
  server.calls = [];
  act(() => { window.dispatchEvent(new Event('online')); });
  expect(bar()).toHaveTextContent('已恢復連線，正在更新資料…畫面仍是 今天 14:32 的資料');
  await settle();
  expect(server.calls.slice(0, 3)).toEqual(['GET /api/auth/config', 'GET /api/auth/session', 'GET /api/households']);
  expect(screen.getByText('雞蛋', { selector: 'strong' })).toBeInTheDocument();
  expect(bar()).toHaveTextContent('已更新至最新資料');
  expect(document.querySelector('.side-foot')).toHaveTextContent('台中家alice@gmail.com');
  await openTab('家庭');
  expect(screen.getByLabelText('目前家庭')).toHaveValue('home');
  const account = screen.getByRole('heading', { name: '帳號' }).closest('section')!;
  expect(within(account).getByText('alice@gmail.com')).toBeInTheDocument();
  expect(within(account).getByText('Alice', { selector: 'strong' })).toBeInTheDocument();
});

test('coming back to an app opened offline: the hinted household stays open when it is not the first one', async () => {
  localStorage.setItem(HINT, hint(cottage));
  localStorage.setItem(cacheKey('alice', 'cottage'), cache([egg], []));
  const server = serve();
  server.offline = true;
  render(<AuthApp />);
  await settle();
  expect(screen.getByText('雞蛋', { selector: 'strong' })).toBeInTheDocument();
  server.offline = false;
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await settle();
  expect(screen.getByRole('link', { name: '台北家' })).toBeInTheDocument();
  expect(localStorage.getItem(cacheKey('alice', 'cottage'))).not.toBeNull();
});

test('coming back with an expired session goes to sign-in and clears everything', async () => {
  const server = await openOffline();
  server.offline = false;
  server.session = 401;
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await settle();
  expect(screen.getByRole('heading', { name: '登入' })).toBeInTheDocument();
  expect(localStorage.length).toBe(0);
});

test('coming back signed in as another account clears the old account and opens the new one', async () => {
  const server = await openOffline();
  server.offline = false;
  server.user = 'bob';
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await settle();
  expect(localStorage.getItem(cacheKey('alice', 'home'))).toBeNull();
  expect(JSON.parse(localStorage.getItem(HINT)!).userId).toBe('bob');
  expect(document.querySelector('.side-foot')).toHaveTextContent('bob@gmail.com');
});

test('still without a network, the app opened offline stays as it was', async () => {
  const server = await openOffline();
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await settle();
  expect(bar()).toHaveTextContent('已恢復連線，但無法更新資料');
  expect(server.calls.filter((call) => call.endsWith('/api/households'))).toEqual([]);
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
});

test('coming back when the hinted household is gone clears its lists and opens the first household', async () => {
  const server = await openOffline();
  server.offline = false;
  server.households = [cottage];
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await settle();
  expect(localStorage.getItem(cacheKey('alice', 'home'))).toBeNull();
  expect(JSON.parse(localStorage.getItem(HINT)!)).toMatchObject({ householdId: 'cottage', householdName: '台北家' });
  expect(screen.getByText('雞蛋', { selector: 'strong' })).toBeInTheDocument();
});

test('signing out clears the hint and every cached list', async () => {
  serve();
  history.replaceState(null, '', '/household');
  render(<AuthApp />);
  await settle();
  expect(localStorage.length).toBe(2);
  fireEvent.click(screen.getByRole('button', { name: '登出' }));
  await settle();
  expect(screen.getByRole('heading', { name: '登入' })).toBeInTheDocument();
  expect(localStorage.length).toBe(0);
});

test('deleting the account clears the hint and every cached list', async () => {
  serve();
  history.replaceState(null, '', '/household');
  render(<AuthApp />);
  await settle();
  fireEvent.click(screen.getByRole('button', { name: '刪除個人帳號' }));
  fireEvent.click(screen.getByRole('button', { name: '確認刪除個人帳號' }));
  await settle();
  expect(screen.getByText('已刪除鮮日子帳號。')).toBeInTheDocument();
  expect(localStorage.length).toBe(0);
});

test('any app request answered 401 ends the session and clears everything', async () => {
  const server = serve();
  render(<AuthApp />);
  await settle();
  expect(localStorage.length).toBe(2);
  server.handle = (path) => path.endsWith('/inventory') ? empty(401) : undefined;
  await tick(15_000);
  await settle();
  expect(screen.getByRole('heading', { name: '登入' })).toBeInTheDocument();
  expect(screen.getByText('登入已過期，請重新登入。')).toBeInTheDocument();
  expect(localStorage.length).toBe(0);
});

test('switching households clears the old household\'s lists and moves the hint', async () => {
  serve();
  history.replaceState(null, '', '/household');
  render(<AuthApp />);
  await settle();
  expect(localStorage.getItem(cacheKey('alice', 'home'))).not.toBeNull();
  fireEvent.change(screen.getByLabelText('目前家庭'), { target: { value: 'cottage' } });
  await settle();
  expect(localStorage.getItem(cacheKey('alice', 'home'))).toBeNull();
  expect(JSON.parse(localStorage.getItem(cacheKey('alice', 'cottage'))!).inventory).toEqual([egg]);
  expect(JSON.parse(localStorage.getItem(HINT)!)).toMatchObject({ householdId: 'cottage', householdName: '台北家' });
});

test('without any household nothing is kept for offline', async () => {
  localStorage.setItem(HINT, hint());
  const server = serve();
  server.households = [];
  render(<AuthApp />);
  await settle();
  expect(screen.getByRole('heading', { name: '還沒有家庭' })).toBeInTheDocument();
  expect(localStorage.length).toBe(0);
});

test('a household list that cannot be reached at start uses the hinted household for the lists', async () => {
  localStorage.setItem(HINT, hint());
  localStorage.setItem(cacheKey('alice', 'home'), cache([milk], [salt]));
  const server = serve();
  server.handle = (path) => {
    if (path === '/api/households' || path.includes('/home/')) throw new TypeError('Failed to fetch');
    return undefined;
  };
  render(<AuthApp />);
  await settle();
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
  expect(bar()).toHaveTextContent('離線模式');
  expect(document.querySelector('.side-foot')).toHaveTextContent('台中家alice@gmail.com');
});

test('a household list that cannot be reached without a hint says so instead of "no household"', async () => {
  const server = serve();
  server.handle = (path) => { if (path === '/api/households') throw new TypeError('Failed to fetch'); return undefined; };
  render(<AuthApp />);
  await settle();
  expect(screen.getByRole('heading', { name: '目前沒有網路' })).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: '還沒有家庭' })).not.toBeInTheDocument();
  server.handle = undefined;
  fireEvent.click(screen.getByRole('button', { name: '重試' }));
  await settle();
  await tick(600);
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
});

test('the household page offline unmounts every private section at once and comes back only after a fresh household list', async () => {
  const server = serve();
  history.replaceState(null, '', '/household');
  render(<AuthApp />);
  await settle();
  expect(screen.getByText('alice-member@gmail.com')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '編輯角色標籤' }));
  fireEvent.change(screen.getByLabelText('我的角色標籤'), { target: { value: '草稿稱呼' } });
  expect(screen.getByLabelText('我的角色標籤')).toHaveFocus();

  server.offline = true;
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  const guide = screen.getByRole('heading', { name: '家庭設定需要網路連線' });
  expect(guide).toHaveFocus();
  const main = screen.getByRole('main');
  for (const gone of ['alice-member@gmail.com', 'alice@gmail.com', 'Google 帳號', 'LINE 到期提醒', '邀請家人', '目前家庭']) {
    expect(within(main).queryByText(gone)).not.toBeInTheDocument();
  }
  expect(main.innerHTML).not.toContain('草稿稱呼');
  expect(main.querySelector('.portrait')).toBeNull();
  expect(document.querySelector('.side-foot')).toHaveTextContent('台中家alice@gmail.com');
  expect(screen.queryByLabelText('目前家庭')).not.toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: '帳號' })).not.toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '家庭' })).toBeInTheDocument();
  expect(screen.getByRole('navigation', { name: '主要導覽' })).toBeInTheDocument();

  const retry = screen.getByRole('button', { name: '重試' });
  fireEvent.click(retry);
  await settle();
  await tick(600);
  await tick(50);
  expect(screen.getByText('仍然沒有網路，請連線後再試。')).toBeInTheDocument();
  expect(screen.queryByLabelText('目前家庭')).not.toBeInTheDocument();

  server.offline = false;
  server.calls = [];
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await settle();
  expect(server.calls).toContain('GET /api/households');
  expect(screen.getByLabelText('目前家庭')).toHaveValue('home');
  expect(screen.queryByRole('heading', { name: '家庭設定需要網路連線' })).not.toBeInTheDocument();
});

test('a household section request that cannot reach the server closes the household page', async () => {
  const server = serve();
  history.replaceState(null, '', '/household');
  // The network goes away just as the roster is read: that read and everything after it cannot reach the server.
  let down = false;
  server.handle = (path) => {
    down ||= path.endsWith('/members');
    if (down) throw new TypeError('Failed to fetch');
    return undefined;
  };
  render(<AuthApp />);
  await settle();
  expect(screen.getByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  expect(screen.queryByText('alice@gmail.com', { selector: 'main *' })).not.toBeInTheDocument();
});

test('a server error when the household page comes back shows the household banner', async () => {
  const server = serve();
  history.replaceState(null, '', '/household');
  render(<AuthApp />);
  await settle();
  server.offline = true;
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  server.offline = false;
  server.householdsStatus = 503;
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await settle();
  expect(within(screen.getByRole('alert')).getByText('無法載入家庭')).toBeInTheDocument();
  server.householdsStatus = 200;
  fireEvent.click(screen.getByRole('button', { name: '重試' }));
  await settle();
  expect(screen.getByLabelText('目前家庭')).toHaveValue('home');
});

test('entering the household page offline sends no household request', async () => {
  const server = serve();
  render(<AuthApp />);
  await settle();
  server.offline = true;
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  server.calls = [];
  await openTab('家庭');
  expect(screen.getByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  // Arriving on the page puts focus on its title, not on the notice.
  expect(screen.getByRole('heading', { name: '家庭' })).toHaveFocus();
  expect(server.calls).toEqual([]);
});

test('opened offline, retrying from the household page checks the session first; an expired one goes to sign-in and clears everything', async () => {
  const server = await openOffline();
  await openTab('家庭');
  expect(screen.getByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  server.offline = false;
  server.session = 401;
  server.calls = [];
  fireEvent.click(screen.getByRole('button', { name: '重試' }));
  await settle();
  expect(server.calls.slice(0, 2)).toEqual(['GET /api/auth/config', 'GET /api/auth/session']);
  expect(server.calls).not.toContain('GET /api/households');
  expect(screen.getByRole('heading', { name: '登入' })).toBeInTheDocument();
  expect(localStorage.length).toBe(0);
});

test('opened offline on the household page, the page opens only after the session and the household list are read again', async () => {
  history.replaceState(null, '', '/household');
  localStorage.setItem(HINT, hint());
  const server = serve();
  server.offline = true;
  render(<AuthApp />);
  await settle();
  expect(screen.getByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  server.offline = false;
  server.calls = [];
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await settle();
  expect(server.calls.slice(0, 3)).toEqual(['GET /api/auth/config', 'GET /api/auth/session', 'GET /api/households']);
  expect(screen.getByLabelText('目前家庭')).toHaveValue('home');
});

test('a session that expires while a reconnect checks it stays signed out, whatever that check answers later', async () => {
  const initialize = installGoogle();
  const server = await openOffline();
  server.offline = false;
  let answer!: () => void;
  server.handle = (path) => path === '/api/auth/session'
    ? new Promise<Response>((resolve) => { answer = () => resolve(json({ userId: 'alice', email: 'alice@gmail.com', canClaimLegacy: false })); })
    : undefined;
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await settle();
  // Another app request is answered 401 before the reconnect's session read.
  act(() => { window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)); });
  await settle();
  expect(screen.getByRole('heading', { name: '登入' })).toBeInTheDocument();
  server.handle = undefined;
  await act(async () => answer());
  await settle();
  expect(screen.getByRole('heading', { name: '登入' })).toBeInTheDocument();
  expect(screen.getByText('登入已過期，請重新登入。')).toBeInTheDocument();
  expect(localStorage.length).toBe(0);
  expect(server.calls).not.toContain('GET /api/households');
  // The product mode is read again for the sign-in page, which signs in without reloading.
  expect(configCalls(server)).toBe(3);
  await signInAgain(server, initialize);
  // Online now: a later 401 keeps the client ID it has and reads nothing again.
  server.handle = undefined;
  act(() => { window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)); });
  await settle();
  expect(screen.getByRole('heading', { name: '登入' })).toBeInTheDocument();
  expect(configCalls(server)).toBe(3);
  expect(initialize).toHaveBeenLastCalledWith(expect.objectContaining({ client_id: 'client' }));
});

test('a session that expires after a slow start opened offline stays signed out when the start answers late', async () => {
  const initialize = installGoogle();
  localStorage.setItem(HINT, hint());
  localStorage.setItem(cacheKey('alice', 'home'), cache([milk], [salt]));
  const server = serve();
  let answer!: () => void;
  server.handle = (path) => path === '/api/auth/session'
    ? new Promise<Response>((resolve) => {
      const previous = answer;
      answer = () => { previous?.(); resolve(json({ userId: 'alice', email: 'alice@gmail.com', canClaimLegacy: false })); };
    })
    : undefined;
  render(<AuthApp />);
  // Still unanswered after 10 s: the app opens offline, and its reconnect's session read waits as well.
  await tick(10_000);
  await settle();
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
  act(() => { window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)); });
  await settle();
  expect(screen.getByRole('heading', { name: '登入' })).toBeInTheDocument();
  server.handle = undefined;
  await act(async () => answer());
  await settle();
  expect(screen.getByRole('heading', { name: '登入' })).toBeInTheDocument();
  expect(localStorage.length).toBe(0);
  // The start, its reconnect and the sign-in page's own read.
  expect(configCalls(server)).toBe(3);
  await signInAgain(server, initialize);
});

test('a session that expires offline, with the product mode unreachable, offers a retry and then signs in', async () => {
  const initialize = installGoogle();
  const server = await openOffline();
  let fail!: () => void;
  server.handle = (path) => path === '/api/auth/config'
    ? new Promise<Response>((_, reject) => { fail = () => reject(new TypeError('Failed to fetch')); })
    : undefined;
  // Two 401s in a row read the product mode once.
  act(() => { window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)); });
  act(() => { window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)); });
  await settle();
  expect(screen.getByRole('heading', { name: '登入' })).toBeInTheDocument();
  expect(screen.getByText('登入已過期，請重新登入。')).toBeInTheDocument();
  expect(configCalls(server)).toBe(2);
  // Until it answers, Google Identity Services is not set up, and nothing fails yet.
  expect(initialize).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  await act(async () => fail());
  await settle();
  expect(screen.getByRole('alert')).toHaveTextContent('無法載入 Google 登入，請再試一次。');
  expect(initialize).not.toHaveBeenCalled();
  server.handle = undefined;
  server.offline = false;
  fireEvent.click(screen.getByRole('button', { name: '重試' }));
  await settle();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByText('登入已過期，請重新登入。')).toBeInTheDocument();
  expect(configCalls(server)).toBe(3);
  await signInAgain(server, initialize);
});

test('a session that expires offline, the product now in phase one, opens the pairing form', async () => {
  const server = await openOffline();
  server.handle = (path) => path === '/api/auth/config' ? json({ mode: 'phase-one' }) : undefined;
  act(() => { window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)); });
  await settle();
  expect(screen.queryByRole('heading', { name: '登入' })).not.toBeInTheDocument();
  expect(document.querySelector('.side-foot')).toHaveTextContent(/^尚未連線$/);
  await openTab('家庭');
  expect(screen.getByLabelText('家庭配對碼')).toBeInTheDocument();
});
