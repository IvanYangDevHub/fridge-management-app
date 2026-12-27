// @vitest-environment jsdom
/** PR #68 design review round 3 (R3-01–R3-04): reconnect generations, kept focus and stale profile refusals. */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import AuthApp from './AuthApp';
import { NETWORK_ERROR_EVENT, UNAUTHORIZED_EVENT } from './network';
import { readCachedList } from './offlineData';
import { useLists } from './Shell';

vi.mock('virtual:pwa-register', () => ({ registerSW: () => vi.fn() }));

type Call = { method: string; path: string; body?: Record<string, unknown>; init?: RequestInit };
type Row = { userId: string; email: string; role: string; displayName?: string; avatarId?: string; roleLabel?: string | null };
type Household = { id: string; name: string; role: string };

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const empty = (status: number) => new Response(null, { status });
const ownRow = (role: string, extra: Partial<Row> = {}): Row =>
  ({ userId: 'aoi', email: 'aoi@example.com', role, displayName: '小葵', avatarId: 'milk', roleLabel: null, ...extra });
const kazu: Row = { userId: 'kazu', email: 'kazu@example.com', role: 'member', displayName: '阿和', avatarId: 'egg', roleLabel: '爸爸' };
/** A request that never answers unless aborted, as fetch does once its signal aborts. */
const hang = (init?: RequestInit) => new Promise<Response>((_, reject) => {
  init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
});

/** A fake API routed by method and path; `handle` answers first when it returns something. */
function serve() {
  const server = {
    session: { userId: 'aoi', email: 'aoi@example.com', canClaimLegacy: false, displayName: '小葵', avatarId: 'milk' } as Record<string, unknown>,
    households: [{ id: 'home', name: '木村家的冰箱', role: 'owner' }, { id: 'cottage', name: '台中小屋', role: 'member' }] as Household[],
    members: { home: [ownRow('owner'), kazu], cottage: [ownRow('member'), { ...kazu, role: 'owner' }] } as Record<string, Row[]>,
    calls: [] as Call[],
    handle: undefined as undefined | ((call: Call) => Response | Promise<Response> | undefined),
  };
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? 'GET', path, init, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined };
    server.calls.push(call);
    const custom = server.handle?.(call);
    if (custom) return custom;
    const key = `${call.method} ${path}`;
    if (key === 'GET /api/auth/config') return json({ mode: 'phase-two', googleClientId: 'client' });
    if (key === 'GET /api/auth/session') return json(server.session);
    if (key === 'POST /api/auth/logout') return empty(204);
    if (key === 'GET /api/households') return json(server.households);
    if (key === 'POST /api/households') {
      const created = { id: 'new', name: call.body!.name as string, role: 'owner' };
      server.households.push(created);
      server.members.new = [ownRow('owner')];
      return json(created, 201);
    }
    if (key === 'POST /api/households/legacy/claim') return json({ householdId: 'home' }, 201);
    if (key === 'POST /api/households/invitations/redeem') return json(server.households[1], 201);
    if (key === 'PUT /api/auth/profile') {
      Object.assign(server.session, call.body);
      return json({ id: server.session.userId, email: server.session.email, ...call.body });
    }
    const renamed = /^\/api\/households\/([^/?]+)$/.exec(path);
    if (renamed && call.method === 'PUT') {
      const household = server.households.find((entry) => entry.id === renamed[1])!;
      household.name = call.body!.name as string;
      return json(household);
    }
    const roster = /^\/api\/households\/([^/]+)\/members$/.exec(path);
    if (roster && call.method === 'GET') return json(server.members[roster[1]]);
    const label = /^\/api\/households\/([^/]+)\/members\/me$/.exec(path);
    if (label && call.method === 'PUT') {
      const row = server.members[label[1]].find((entry) => entry.userId === 'aoi')!;
      row.roleLabel = call.body!.roleLabel as string | null;
      return json(row);
    }
    if (/\/members\/[^/]+$/.test(path) && call.method === 'DELETE') return empty(204);
    if (/\/line-binding$/.test(path)) return json({ command: '綁定 code' });
    if (/\/invitations$/.test(path) && call.method === 'POST') {
      return json({ id: 'invite', email: call.body!.email, expiresAt: '2030-01-08T08:00:00Z', token: 'token-x' }, 201);
    }
    if (/\/invitations\/[^/]+$/.test(path)) return empty(204);
    if (/\/mcp-tokens$/.test(path) && call.method === 'POST') return hang(init);
    if (/\/(inventory|shopping|invitations|oauth-grants|mcp-tokens)$/.test(path)) return json([]);
    throw new Error(`unexpected ${key}`);
  }));
  return server;
}
const sent = (server: ReturnType<typeof serve>, method: string, path: string) =>
  server.calls.filter((call) => call.method === method && call.path === path);
const section = async (title: string) => (await screen.findByRole('heading', { name: title })).closest('section')!;
const ready = async () => {
  await screen.findByText('kazu@example.com');
  return section('成員');
};
/** Counts the app-wide 401 and network events from now on. */
function countEvents() {
  const events = { unauthorized: 0, networkError: 0 };
  const unauthorized = () => { events.unauthorized++; };
  const networkError = () => { events.networkError++; };
  window.addEventListener(UNAUTHORIZED_EVENT, unauthorized);
  window.addEventListener(NETWORK_ERROR_EVENT, networkError);
  return events;
}

const HINT = 'fresh-days-offline-hint';
/** Something the test answers by hand; it ignores aborts, as a late answer would. */
function later() {
  let answer!: (response: Response) => void;
  let fail!: (error: unknown) => void;
  const promise = new Promise<Response>((resolve, reject) => { answer = resolve; fail = reject; });
  return { promise, answer, fail };
}
const fire = (type: string) => act(async () => { window.dispatchEvent(new Event(type)); });
const guide = () => screen.queryByRole('heading', { name: '家庭設定需要網路連線' });
const account = async () => (await screen.findByRole('heading', { name: '帳號' })).closest('section')!;

beforeEach(() => history.replaceState(null, '', '/household'));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
});


const hinted = () => localStorage.setItem(HINT, JSON.stringify({ v: 1, userId: 'aoi', householdId: 'home', householdName: '木村家的冰箱', savedAt: Date.now() }));
const signInPage = () => screen.queryByRole('heading', { name: '今天先吃哪一樣，打開就知道。' });

// ── R3-01 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test.each([
  ['the same account', () => json({ userId: 'aoi', email: 'aoi@example.com', canClaimLegacy: false, displayName: '小葵', avatarId: 'milk' })],
  ['401', () => empty(401)],
  ['another account', () => json({ userId: 'kazu', email: 'kazu@example.com', canClaimLegacy: false })],
])('R3-01: a reconnect\'s session check answered (%s) after the network dropped again changes nothing, and the next one checks again', async (_, late) => {
  hinted();
  const server = serve();
  const checks: ReturnType<typeof later>[] = [];
  let configs = 0;
  server.handle = (call) => {
    // Opened offline from the hint: the start-up read cannot reach the server.
    if (call.path === '/api/auth/config' && ++configs === 1) throw new TypeError('Failed to fetch');
    if (call.path === '/api/auth/session' && checks.length === 0) {
      const check = later();
      checks.push(check);
      return check.promise;
    }
  };
  render(<AuthApp />);
  expect(await screen.findByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  await fire('online');
  await waitFor(() => expect(checks).toHaveLength(1));
  // Gone again before the check answers: its answer belongs to a connection that is gone.
  await fire('offline');
  const hint = localStorage.getItem(HINT);
  await act(async () => checks[0].answer(late()));
  expect(guide()).toBeInTheDocument();
  expect(signInPage()).toBeNull();
  expect(screen.queryByText('登入已過期，請重新登入。')).toBeNull();
  expect(localStorage.getItem(HINT)).toBe(hint);
  expect(sent(server, 'GET', '/api/households')).toEqual([]);
  // Still the app opened offline: the session is not the one the late answer named (its e-mail is not shown).
  expect(screen.queryByText('aoi@example.com')).toBeNull();
  expect(screen.queryByText('kazu@example.com')).toBeNull();

  // Back again: the session is checked once more, and only that check opens the page.
  const before = server.calls.length;
  await fire('online');
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  const after = server.calls.slice(before).map((call) => call.path);
  expect(after).toContain('/api/auth/session');
  expect(after.indexOf('/api/auth/session')).toBeLessThan(after.indexOf('/api/households'));
  expect(screen.getAllByText('aoi@example.com').length).toBeGreaterThan(0);
});

test('R3-01: a sync whose check succeeds just as the network drops again reads no list', async () => {
  // The lists never answer, so nothing but the sync itself starts another reconnect.
  const reads = vi.fn((_: string, init?: RequestInit) => hang(init));
  vi.stubGlobal('fetch', reads);
  const beforeSync = vi.fn(async () => {
    window.dispatchEvent(new Event('offline'));
    return true;
  });
  const { result } = renderHook(() => useLists({ householdId: 'home', code: '' }, { startOffline: true, beforeSync }));
  const before = reads.mock.calls.length;
  let ok!: boolean;
  await act(async () => { ok = await result.current.connection.reconnect(); });
  expect(beforeSync).toHaveBeenCalledTimes(1);
  expect(ok).toBe(false);
  expect(reads.mock.calls.slice(before)).toEqual([]);
  expect(result.current.connection.status).toBe('offline');
});

// ── R3-02 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test.each([
  ['the profile', async (user: ReturnType<typeof userEvent.setup>) => {
    const card = await account();
    await user.click(within(card).getByRole('button', { name: '編輯個人資料' }));
    await user.type(within(card).getByLabelText('顯示名稱'), '!');
    return () => within(card).getByLabelText('顯示名稱');
  }],
  ['a household being created', async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole('button', { name: '建立新家庭' }));
    await user.type(screen.getByLabelText('家庭名稱'), '海邊小屋');
    return () => screen.getByLabelText('家庭名稱');
  }],
])('R3-02: a permission check finished while the family is back in %s it kept leaves focus there', async (_, open) => {
  const server = serve();
  let refuse = true;
  let check: ReturnType<typeof later> | undefined;
  server.handle = (call) => {
    if (call.path === '/api/households/home/members' && refuse) return empty(403);
    if (!refuse && call.method === 'GET' && call.path === '/api/households') return (check = later()).promise;
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await screen.findByRole('button', { name: '重新驗證權限' });
  const field = await open(user);
  refuse = false;
  await user.click(screen.getByRole('button', { name: '重新驗證權限' }));
  await waitFor(() => expect(screen.getByText('正在載入家庭…')).toHaveFocus());
  // Back in the kept editor, typing on.
  await user.click(field());
  await user.keyboard('2');
  await act(async () => check!.answer(json(server.households)));
  await waitFor(() => expect(screen.getByLabelText('目前家庭')).toBeInTheDocument());
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  expect(field()).toHaveFocus();
  expect((field() as HTMLInputElement).value).toMatch(/2$/);
});

test('R3-02: a failed permission check still focuses its banner, a kept editor\'s focus included', async () => {
  const server = serve();
  let refuse = true;
  let check: ReturnType<typeof later> | undefined;
  server.handle = (call) => {
    if (call.path === '/api/households/home/members' && refuse) return empty(403);
    if (!refuse && call.method === 'GET' && call.path === '/api/households') return (check = later()).promise;
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await screen.findByRole('button', { name: '重新驗證權限' });
  const card = await account();
  await user.click(within(card).getByRole('button', { name: '編輯個人資料' }));
  refuse = false;
  await user.click(screen.getByRole('button', { name: '重新驗證權限' }));
  await waitFor(() => expect(check).toBeDefined());
  await user.click(within(card).getByLabelText('顯示名稱'));
  await act(async () => check!.answer(empty(500)));
  await waitFor(() => expect(screen.getByRole('button', { name: '重試' })).toHaveFocus());
});

// ── R3-03 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test('R3-03: the offline guide\'s heading, focused by going offline, gives way to the page heading when the connection is back', async () => {
  serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  const card = await account();
  await ready();
  await user.click(within(card).getByRole('button', { name: '編輯個人資料' }));
  await user.click(within(card).getByLabelText('顯示名稱'));
  await fire('offline');
  expect(guide()).toHaveFocus();
  await fire('online');
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  expect(guide()).toBeNull();
  expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
});

test('R3-03: focus the family moved away from the offline guide stays where it is when the connection is back', async () => {
  serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  const card = await account();
  await ready();
  await user.click(within(card).getByRole('button', { name: '編輯個人資料' }));
  await user.click(within(card).getByLabelText('顯示名稱'));
  await fire('offline');
  expect(guide()).toHaveFocus();
  const elsewhere = screen.getAllByRole('link', { name: /今天/ })[0];
  elsewhere.focus();
  await fire('online');
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  expect(elsewhere).toHaveFocus();
});

// ── R3-04 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test.each([
  ['401', (check: ReturnType<typeof later>) => check.answer(empty(401))],
  ['a lost connection', (check: ReturnType<typeof later>) => check.fail(new TypeError('Failed to fetch'))],
])('R3-04: the session check of a refused profile save, answered (%s) after a newer save landed, tells the app nothing', async (_, settle) => {
  const server = serve();
  let puts = 0;
  let check: ReturnType<typeof later> | undefined;
  server.handle = (call) => {
    if (call.method === 'PUT' && call.path === '/api/auth/profile' && ++puts === 1) return empty(403);
    if (puts === 1 && call.path === '/api/auth/session') return (check = later()).promise;
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  const card = await account();
  await ready();
  await user.click(within(card).getByRole('button', { name: '編輯個人資料' }));
  await user.type(within(card).getByLabelText('顯示名稱'), '!');
  await user.click(within(card).getByRole('button', { name: '儲存' }));
  // Refused: the sign-in is checked again, and that check is slow.
  await waitFor(() => expect(check).toBeDefined());
  // The family saves again, and this time it lands.
  await user.click(await within(card).findByRole('button', { name: '重試' }));
  expect(await screen.findByText('個人資料已儲存，已套用到所有家庭。', { selector: '.hint' })).toBeInTheDocument();
  expect(within(card).getByText('小葵!')).toBeInTheDocument();
  const focused = document.activeElement;
  const events = countEvents();
  await act(async () => settle(check!));
  expect(events).toEqual({ unauthorized: 0, networkError: 0 });
  expect(screen.queryByText('登入已過期，請重新登入。')).toBeNull();
  expect(guide()).toBeNull();
  expect(within(card).getByText('小葵!')).toBeInTheDocument();
  expect(document.activeElement).toBe(focused);
});

test('R3-04: the session check of the latest refused profile save still signs out on 401', async () => {
  const server = serve();
  server.handle = (call) => {
    if (call.method === 'PUT' && call.path === '/api/auth/profile') return empty(403);
    if (call.path === '/api/auth/session' && sent(server, 'PUT', '/api/auth/profile').length === 1) return empty(401);
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  const card = await account();
  await ready();
  await user.click(within(card).getByRole('button', { name: '編輯個人資料' }));
  await user.type(within(card).getByLabelText('顯示名稱'), '!');
  await user.click(within(card).getByRole('button', { name: '儲存' }));
  expect(await screen.findByText('登入已過期，請重新登入。')).toBeInTheDocument();
});

// ── Codex review round 33 ──────────────────────────────────────────────────────────────────────────────────────────

test.each(['after', 'before'])('Codex r33: a superseded reconnect\'s list reads failing %s the newer reconnect synced leave the connection back', async (when) => {
  const reads: { path: string; request: ReturnType<typeof later> }[] = [];
  vi.stubGlobal('fetch', vi.fn((path: string) => {
    const request = later();
    reads.push({ path, request });
    return request.promise;
  }));
  const { result } = renderHook(() => useLists({ householdId: 'home', code: '' }, { startOffline: true }));
  // The opening reads cannot reach the server: the app stays offline.
  await waitFor(() => expect(reads).toHaveLength(2));
  await act(async () => { for (const read of reads.splice(0)) read.request.fail(new TypeError('Failed to fetch')); });
  expect(result.current.connection.status).toBe('offline');

  await fire('online');
  await waitFor(() => expect(reads).toHaveLength(2));
  const stale = reads.splice(0);
  // Gone again while both lists are still being read, then back: a newer reconnect reads both again.
  await fire('offline');
  await fire('online');
  await waitFor(() => expect(reads).toHaveLength(2));
  expect(reads.map((read) => read.path).sort()).toEqual(['/api/households/home/inventory', '/api/households/home/shopping']);
  const events = countEvents();
  const failStale = () => act(async () => { for (const read of stale) read.request.fail(new TypeError('Failed to fetch')); });

  if (when === 'before') await failStale();
  await act(async () => { for (const read of reads.splice(0)) read.request.answer(json([])); });
  if (when === 'after') await failStale();
  expect(result.current.connection.status).toBe('done');
  expect(result.current.inventory.unreachable).toBe(false);
  expect(result.current.shopping.unreachable).toBe(false);
  expect(result.current.ready).toBe(true);
  expect(events.networkError).toBe(0);
  // Nothing was sent for the superseded reconnect once it failed.
  expect(reads).toEqual([]);
});

test('Codex r33: a reconnect\'s list read failing while it is still the current one still fails it', async () => {
  const reads: ReturnType<typeof later>[] = [];
  vi.stubGlobal('fetch', vi.fn(() => {
    const request = later();
    reads.push(request);
    return request.promise;
  }));
  const { result } = renderHook(() => useLists({ householdId: 'home', code: '' }, { startOffline: true }));
  await waitFor(() => expect(reads).toHaveLength(2));
  await act(async () => { for (const read of reads.splice(0)) read.fail(new TypeError('Failed to fetch')); });
  await fire('online');
  await waitFor(() => expect(reads).toHaveLength(2));
  const events = countEvents();
  await act(async () => {
    reads[0].answer(json([]));
    reads[1].fail(new TypeError('Failed to fetch'));
  });
  expect(events.networkError).toBe(1);
  expect(result.current.connection.status).not.toBe('done');
  expect(result.current.connection.status).not.toBe('syncing');
});

// ── Codex review round 34 ──────────────────────────────────────────────────────────────────────────────────────────

test('Codex r34: a reconnect\'s list reads answering after the connection dropped again show, cache and time nothing', async () => {
  localStorage.setItem(HINT, JSON.stringify({ v: 1, userId: 'aoi', householdId: 'home', householdName: '木村家的冰箱', savedAt: 1 }));
  const reads: ReturnType<typeof later>[] = [];
  vi.stubGlobal('fetch', vi.fn(() => {
    const request = later();
    reads.push(request);
    return request.promise;
  }));
  const { result } = renderHook(() => useLists({ householdId: 'home', code: '' }, { userId: 'aoi', startOffline: true }));
  await waitFor(() => expect(reads).toHaveLength(2));
  await act(async () => { for (const read of reads.splice(0)) read.fail(new TypeError('Failed to fetch')); });
  await fire('online');
  await waitFor(() => expect(reads).toHaveLength(2));
  // Gone again while both lists are still being read; then both answer late, successfully.
  await fire('offline');
  const events = countEvents();
  await act(async () => { for (const read of reads.splice(0)) read.answer(json([{ id: 'milk', name: '牛奶' }])); });

  expect(result.current.connection.status).toBe('offline');
  expect(result.current.inventory.entries).toEqual([]);
  expect(result.current.shopping.entries).toEqual([]);
  expect(result.current.inventory.unreachable).toBe(true);
  expect(result.current.updatedAt).toBeNull();
  expect(readCachedList({ userId: 'aoi', householdId: 'home' }, 'inventory')).toBeNull();
  expect(readCachedList({ userId: 'aoi', householdId: 'home' }, 'shopping')).toBeNull();
  expect(events.networkError).toBe(0);
  // Nor do they start another reconnect.
  expect(reads).toEqual([]);
});

test('Codex r34: a current reconnect\'s list reads answering still show and cache the lists', async () => {
  localStorage.setItem(HINT, JSON.stringify({ v: 1, userId: 'aoi', householdId: 'home', householdName: '木村家的冰箱', savedAt: 1 }));
  const reads: ReturnType<typeof later>[] = [];
  vi.stubGlobal('fetch', vi.fn(() => {
    const request = later();
    reads.push(request);
    return request.promise;
  }));
  const { result } = renderHook(() => useLists({ householdId: 'home', code: '' }, { userId: 'aoi', startOffline: true }));
  await waitFor(() => expect(reads).toHaveLength(2));
  await act(async () => { for (const read of reads.splice(0)) read.fail(new TypeError('Failed to fetch')); });
  await fire('online');
  await waitFor(() => expect(reads).toHaveLength(2));
  await act(async () => { for (const read of reads.splice(0)) read.answer(json([{ id: 'milk', name: '牛奶' }])); });

  expect(result.current.connection.status).toBe('done');
  expect(result.current.inventory.entries).toEqual([{ id: 'milk', name: '牛奶' }]);
  expect(result.current.updatedAt).not.toBeNull();
  expect(readCachedList({ userId: 'aoi', householdId: 'home' }, 'inventory')?.entries).toEqual([{ id: 'milk', name: '牛奶' }]);
});
