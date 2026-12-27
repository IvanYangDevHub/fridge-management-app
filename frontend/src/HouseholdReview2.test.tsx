// @vitest-environment jsdom
/** PR #68 design review round 2 (R2-01–R2-07): permission checks, request generations, read-backs, remounts and focus. */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import AuthApp from './AuthApp';
import { SUMMARY_TIMEOUT } from './HouseholdApp';
import { NETWORK_ERROR_EVENT, UNAUTHORIZED_EVENT } from './network';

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
const writes = (server: ReturnType<typeof serve>) => server.calls.filter((call) => call.method !== 'GET');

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

// ── R2-01 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test('R2-01: while permissions are checked, the account keeps its profile draft but nothing new starts or is sent', async () => {
  const server = serve();
  server.session.canClaimLegacy = true;
  let roster = 0;
  let check: ReturnType<typeof later> | undefined;
  server.handle = (call) => {
    if (call.path === '/api/households/home/members') return ++roster === 1 ? empty(500) : empty(403);
    if (roster > 1 && call.method === 'GET' && call.path === '/api/households') return (check ??= later()).promise;
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  const card = await account();
  const reload = await screen.findByRole('button', { name: '重新載入成員' });
  await user.click(within(card).getByRole('button', { name: '編輯個人資料' }));
  await user.type(within(card).getByLabelText('顯示名稱'), '!');
  await user.click(reload);
  // The roster refused: the household list is read again behind the check.
  await waitFor(() => expect(check).toBeDefined());
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toBeInTheDocument();
  const name = within(card).getByLabelText('顯示名稱');
  expect(name).toHaveValue('小葵!');
  expect(within(card).getByRole('button', { name: '儲存' })).toBeDisabled();
  fireEvent.submit(name.closest('form')!);
  expect(within(card).getByRole('button', { name: '登出' })).toBeDisabled();
  expect(within(card).getByRole('button', { name: '刪除個人帳號' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '認領舊家庭' })).toBeDisabled();
  expect(writes(server)).toEqual([]);

  // Verified again: the draft is still there and may be saved.
  await act(async () => check!.answer(json(server.households)));
  await waitFor(() => expect(within(card).getByRole('button', { name: '儲存' })).toBeEnabled());
  expect(within(card).getByLabelText('顯示名稱')).toHaveValue('小葵!');
  expect(within(card).getByRole('button', { name: '登出' })).toBeEnabled();
});

test('R2-01: a sign-out agreed to while the page goes offline is checked again and sends nothing', async () => {
  const server = serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  const card = await account();
  await ready();
  await user.click(within(card).getByRole('button', { name: '編輯個人資料' }));
  await user.type(within(card).getByLabelText('顯示名稱'), '!');
  vi.spyOn(window, 'confirm').mockImplementation(() => {
    window.dispatchEvent(new Event(NETWORK_ERROR_EVENT));
    return true;
  });
  await user.click(within(card).getByRole('button', { name: '登出' }));
  expect(sent(server, 'POST', '/api/auth/logout')).toHaveLength(0);
  expect(await screen.findByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
});

test('R2-01: "重新載入家庭清單" is announced as unavailable while a write holds the page', async () => {
  const server = serve();
  const put = later();
  server.handle = (call) => {
    if (/\/(oauth-grants|mcp-tokens)$/.test(call.path) && call.method === 'GET') return empty(403);
    if (call.method === 'PUT' && call.path === '/api/households/home') return put.promise;
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  const reloads = await screen.findAllByRole('button', { name: '重新載入家庭清單' });
  expect(reloads).toHaveLength(2);
  for (const reload of reloads) expect(reload).not.toHaveAttribute('aria-disabled');
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  await user.type(screen.getByLabelText('家庭名稱'), '!');
  await user.click(screen.getByRole('button', { name: '儲存' }));
  for (const reload of reloads) expect(reload).toHaveAttribute('aria-disabled', 'true');
  await user.click(reloads[0]);
  expect(sent(server, 'GET', '/api/households')).toHaveLength(1);
  await act(async () => put.answer(json({ ...server.households[0], name: '木村家的冰箱!' })));
  await screen.findByText('家庭名稱已儲存。', { selector: '.hint' });
});

// ── R2-02 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test('R2-02: a household list read before the network dropped again neither reopens the page nor holds up the next reconnect', async () => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  const reads: ReturnType<typeof later>[] = [];
  server.handle = (call) => {
    if (call.method === 'GET' && call.path === '/api/households') {
      const read = later();
      reads.push(read);
      return read.promise;
    }
  };
  await fire('offline');
  expect(guide()).toBeInTheDocument();
  await fire('online');
  await waitFor(() => expect(reads).toHaveLength(1));
  // Gone again while that read is in flight, then back: a new reconnect reads the list again itself.
  await fire('offline');
  await fire('online');
  await waitFor(() => expect(reads).toHaveLength(2));
  // The first read answers late: the page stays closed until the read of this connection answers.
  await act(async () => reads[0].answer(json([server.households[1]])));
  expect(guide()).toBeInTheDocument();
  expect(screen.queryByText('kazu@example.com')).toBeNull();
  await act(async () => reads[1].answer(json(server.households)));
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  expect(screen.getByLabelText('目前家庭')).toHaveValue('home');
});

test('R2-02: a household list read answered after going offline again neither clears the guide nor its cache', async () => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  const read = later();
  server.handle = (call) => call.method === 'GET' && call.path === '/api/households' ? read.promise : undefined;
  await fire('offline');
  await fire('online');
  await waitFor(() => expect(sent(server, 'GET', '/api/households')).toHaveLength(2));
  await fire('offline');
  expect(guide()).toBeInTheDocument();
  const hint = localStorage.getItem(HINT);
  await act(async () => read.answer(json([server.households[1]])));
  expect(guide()).toBeInTheDocument();
  expect(localStorage.getItem(HINT)).toBe(hint);
});

// ── R2-03 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test.each([
  ['401', () => empty(401)],
  ['another account', () => json({ userId: 'kazu', email: 'kazu@example.com', canClaimLegacy: false })],
])('R2-03: a start-up session read answered (%s) after a reconnect checked the session again changes nothing', async (_, late) => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.setItem(HINT, JSON.stringify({ v: 1, userId: 'aoi', householdId: 'home', householdName: '木村家的冰箱', savedAt: Date.now() }));
  const server = serve();
  const startup = later();
  let sessions = 0;
  server.handle = (call) => call.path === '/api/auth/session' && ++sessions === 1 ? startup.promise : undefined;
  render(<AuthApp />);
  // A very slow start opens the app from the offline hint.
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  // The connection is there: the reconnect checks the session again and reads the household list.
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  expect(sessions).toBeGreaterThanOrEqual(2);

  await act(async () => startup.answer(late()));
  expect(screen.getByText('kazu@example.com')).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: '家人邀請你一起管理冰箱' })).toBeNull();
  expect(screen.queryByText('登入已過期，請重新登入。')).toBeNull();
  expect(JSON.parse(localStorage.getItem(HINT)!)).toMatchObject({ userId: 'aoi', householdId: 'home' });
});

// ── R2-04 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test('R2-04: a household list that never answers fails after a while, and the retry moves focus with the read', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const server = serve();
  let retry: ReturnType<typeof later> | undefined;
  server.handle = (call) => {
    if (call.method !== 'GET' || call.path !== '/api/households') return undefined;
    if (!retry) return hang(call.init);
    return retry.promise;
  };
  render(<AuthApp />);
  expect(await screen.findByText('正在載入家庭…')).toBeInTheDocument();
  await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_TIMEOUT); });
  expect(await screen.findByText('無法載入家庭')).toBeInTheDocument();
  // Opening the app takes no focus.
  expect(document.body).toHaveFocus();
  retry = later();
  fireEvent.click(screen.getByRole('button', { name: '重試' }));
  await waitFor(() => expect(screen.getByText('正在載入家庭…')).toHaveFocus());
  await act(async () => retry!.answer(json(server.households)));
  await waitFor(() => expect(screen.getByLabelText('目前家庭')).toHaveFocus());
});

test('R2-04: a reload the family asks for focuses its progress, then the retry when it fails, then creating when there is no household', async () => {
  const server = serve();
  const reads: ReturnType<typeof later>[] = [];
  server.handle = (call) => {
    if (call.path.endsWith('/mcp-tokens') && call.method === 'GET') return empty(403);
    if (call.method === 'GET' && call.path === '/api/households' && server.calls.length > 1 && sent(server, 'GET', '/api/households').length > 1) {
      const read = later();
      reads.push(read);
      return read.promise;
    }
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(await screen.findByRole('button', { name: '重新載入家庭清單' }));
  await waitFor(() => expect(screen.getByText('正在載入家庭…')).toHaveFocus());
  await act(async () => reads[0].answer(empty(500)));
  await waitFor(() => expect(screen.getByRole('button', { name: '重試' })).toHaveFocus());
  await user.click(screen.getByRole('button', { name: '重試' }));
  await waitFor(() => expect(reads).toHaveLength(2));
  await act(async () => reads[1].answer(json([])));
  await waitFor(() => expect(screen.getByLabelText('家庭名稱')).toHaveFocus());
});

test('R2-04: checking permissions again on request focuses its progress, then the switcher', async () => {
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
  refuse = false;
  await user.click(screen.getByRole('button', { name: '重新驗證權限' }));
  await waitFor(() => expect(screen.getByText('正在載入家庭…')).toHaveFocus());
  await act(async () => check!.answer(json(server.households)));
  await waitFor(() => expect(screen.getByLabelText('目前家庭')).toHaveFocus());
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
});

test('R2-04: a join from another page moves focus to that page\'s heading once the household list is read', async () => {
  history.replaceState(null, '', '/today#invite=token-1');
  serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  await user.click(await screen.findByRole('button', { name: '接受家庭邀請' }));
  expect(await screen.findByText('已加入台中小屋。')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: '今天' })).toHaveFocus());
});

// ── R2-05 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test('R2-05: joining another household puts the account deletion confirmation away, and the joined household takes focus', async () => {
  history.replaceState(null, '', '/household#invite=token-1');
  serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  const card = await account();
  await ready();
  await user.click(within(card).getByRole('button', { name: '刪除個人帳號' }));
  expect(within(card).getByRole('button', { name: '確認刪除個人帳號' })).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '接受家庭邀請' }));
  expect(await screen.findByText('已加入台中小屋。')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByLabelText('目前家庭')).toHaveFocus());
  expect(screen.getByLabelText('目前家庭')).toHaveValue('cottage');
  expect(screen.queryByRole('button', { name: '確認刪除個人帳號' })).toBeNull();
});

test('R2-05: a household joined before is not opened again by a claim after switching away', async () => {
  history.replaceState(null, '', '/household#invite=token-1');
  const server = serve();
  server.session.canClaimLegacy = true;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '接受家庭邀請' }));
  await waitFor(() => expect(screen.getByLabelText('目前家庭')).toHaveValue('cottage'));
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'home');
  await screen.findByRole('button', { name: '編輯家庭名稱' });
  await user.click(screen.getByRole('button', { name: '認領舊家庭' }));
  expect(await screen.findByText('已認領舊家庭。')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByLabelText('目前家庭')).toHaveFocus());
  expect(screen.getByLabelText('目前家庭')).toHaveValue('home');
  expect(sent(server, 'GET', '/api/households')).toHaveLength(3);
});

test('R2-05: a join agreed to puts a pending management confirmation away, also when the join fails', async () => {
  history.replaceState(null, '', '/household#invite=token-1');
  const server = serve();
  server.handle = (call) => call.path === '/api/households/invitations/redeem' ? empty(500) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await ready();
  await user.click(within(members).getByRole('button', { name: '刪除家庭' }));
  expect(within(members).getByRole('button', { name: '確認刪除家庭' })).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '接受家庭邀請' }));
  expect(await screen.findByText('無法接受家庭邀請，請確認連結與登入的 Google 帳號。')).toBeInTheDocument();
  expect(within(members).queryByRole('button', { name: '確認刪除家庭' })).toBeNull();
  expect(within(members).getByRole('button', { name: '刪除家庭' })).toBeEnabled();
});

// ── R2-06 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Opens an editor, changes it and saves; the PUT stores nothing and is answered by `answer`. */
async function saveUnclear(server: ReturnType<typeof serve>, editor: 'rename' | 'label', answer: () => Response) {
  const path = editor === 'rename' ? '/api/households/home' : '/api/households/home/members/me';
  server.handle = (call) => call.method === 'PUT' && call.path === path ? answer() : undefined;
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: editor === 'rename' ? '編輯家庭名稱' : '編輯角色標籤' }));
  await user.type(screen.getByLabelText(editor === 'rename' ? '家庭名稱' : '我的角色標籤'), '!');
  await user.click(screen.getByRole('button', { name: '儲存' }));
}
/** The reads that check an unknown outcome: the household list or the roster, never cached. */
const readBacks = (server: ReturnType<typeof serve>) => server.calls.filter((call) => call.init?.cache === 'no-store'
  && (call.path === '/api/households' || call.path === '/api/households/home/members'));

test.each([
  ['the household is gone', (server: ReturnType<typeof serve>) => { server.households = [server.households[1]]; }],
  ['this account is a member now', (server: ReturnType<typeof serve>) => {
    server.households[0] = { ...server.households[0], role: 'member' };
    server.members.home = [ownRow('member'), { ...kazu, role: 'owner' }];
  }],
])('R2-06: a rename whose outcome is unknown and whose read back shows %s checks permissions, and the owner controls go', async (_, change) => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  await saveUnclear(server, 'rename', () => {
    change(server);
    return empty(202);
  });
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toBeInTheDocument();
  expect(readBacks(server)).toHaveLength(1);
  await waitFor(() => expect(sent(server, 'GET', '/api/households').length).toBeGreaterThanOrEqual(3));
  expect(screen.queryByText('無法儲存家庭名稱，請再試一次。')).toBeNull();
  await waitFor(() => expect(screen.queryByRole('heading', { name: '邀請家人' })).toBeNull());
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
  expect(server.calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
});

test('R2-06: a label whose outcome is unknown and whose read back gives this account another role checks permissions', async () => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  await saveUnclear(server, 'label', () => {
    server.households[0] = { ...server.households[0], role: 'member' };
    server.members.home = [ownRow('member', { roleLabel: '!' }), { ...kazu, role: 'owner' }];
    return empty(202);
  });
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toBeInTheDocument();
  expect(screen.queryByText('角色標籤已儲存。')).toBeNull();
  expect(await screen.findByText('成員', { selector: '.badge' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
  expect(server.calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
});

test.each([
  ['rename', () => json({ id: 'home', name: '木村家的冰箱!' }), '家庭名稱已儲存。'],
  ['label', () => json({ userId: 'aoi', roleLabel: '!' }), '角色標籤已儲存。'],
] as const)('R2-06: a %s answered 200 without a required field is read back, and saved when the server shows it', async (editor, answer, saved) => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  await saveUnclear(server, editor, () => {
    // The write landed; only its answer lacks a field.
    if (editor === 'rename') server.households[0].name = '木村家的冰箱!';
    else server.members.home[0].roleLabel = '!';
    return answer();
  });
  expect(await screen.findByText(saved, { selector: '.hint' })).toBeInTheDocument();
  expect(readBacks(server)).toHaveLength(1);
  expect(server.calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
});

// ── R2-07 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test('R2-07: a claim answered after signing out neither changes the session nor unlocks anything', async () => {
  const server = serve();
  server.session.canClaimLegacy = true;
  const claim = later();
  server.handle = (call) => call.path === '/api/households/legacy/claim' ? claim.promise : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '認領舊家庭' }));
  expect(await screen.findByText('認領中…')).toBeInTheDocument();
  await fire(UNAUTHORIZED_EVENT);
  expect(await screen.findByText('登入已過期，請重新登入。')).toBeInTheDocument();
  await act(async () => claim.answer(json({ householdId: 'home' }, 201)));
  expect(screen.getByText('登入已過期，請重新登入。')).toBeInTheDocument();
  expect(screen.queryByText('已認領舊家庭。')).toBeNull();
});

test('R2-07: a claim dropped by going offline leaves the entry and the page as they are when it answers', async () => {
  const server = serve();
  server.session.canClaimLegacy = true;
  const claim = later();
  server.handle = (call) => call.path === '/api/households/legacy/claim' ? claim.promise : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '認領舊家庭' }));
  await fire('offline');
  await fire('online');
  await ready();
  expect(screen.getByRole('button', { name: '認領舊家庭' })).toBeEnabled();
  const reads = sent(server, 'GET', '/api/households').length;
  await act(async () => claim.answer(json({ householdId: 'home' }, 201)));
  expect(screen.getByRole('button', { name: '認領舊家庭' })).toBeEnabled();
  expect(screen.queryByText('已認領舊家庭。')).toBeNull();
  expect(sent(server, 'GET', '/api/households')).toHaveLength(reads);
});

test('R2-07: a profile save answered 401 after going offline and back tells the app nothing', async () => {
  const server = serve();
  const put = later();
  server.handle = (call) => call.method === 'PUT' && call.path === '/api/auth/profile' ? put.promise : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const card = await account();
  await ready();
  await user.click(within(card).getByRole('button', { name: '編輯個人資料' }));
  await user.type(within(card).getByLabelText('顯示名稱'), '!');
  await user.click(within(card).getByRole('button', { name: '儲存' }));
  await waitFor(() => expect(sent(server, 'PUT', '/api/auth/profile')).toHaveLength(1));
  await fire('offline');
  await fire('online');
  await ready();
  const events = countEvents();
  await act(async () => put.answer(empty(401)));
  expect(events).toEqual({ unauthorized: 0, networkError: 0 });
  expect(screen.getByRole('heading', { name: '帳號' })).toBeInTheDocument();
});

// ── Codex review round 31 ──────────────────────────────────────────────────────────────────────────────────────────

test('a start-up product mode answered (phase one) after a reconnect checked the session again changes nothing', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.setItem(HINT, JSON.stringify({ v: 1, userId: 'aoi', householdId: 'home', householdName: '木村家的冰箱', savedAt: Date.now() }));
  const server = serve();
  const config = later();
  let configs = 0;
  server.handle = (call) => call.path === '/api/auth/config' && ++configs === 1 ? config.promise : undefined;
  render(<AuthApp />);
  // A very slow start opens the app from the offline hint; the reconnect reads the product mode and the session again.
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  const before = server.calls.length;

  await act(async () => config.answer(json({ mode: 'phase-one' })));
  expect(screen.getByText('kazu@example.com')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '帳號' })).toBeInTheDocument();
  // Nor does the replaced read go on to read the session.
  expect(server.calls.slice(before).filter((call) => call.path.startsWith('/api/auth'))).toEqual([]);
});

test('creating a household the moment a permission check starts, before React draws it, sends nothing', async () => {
  const server = serve();
  const roster = later();
  let rosters = 0;
  server.handle = (call) => call.method === 'GET' && call.path === '/api/households/home/members' && ++rosters === 1 ? roster.promise : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await user.click(await screen.findByRole('button', { name: '建立新家庭' }));
  await user.type(screen.getByLabelText('家庭名稱'), '海邊小屋');
  const form = screen.getByLabelText('家庭名稱').closest('form')!;
  await act(async () => {
    // The roster contradicts the household list: the check starts, and the form is submitted before React renders it.
    roster.answer(empty(403));
    await new Promise((resolve) => setTimeout(resolve, 0));
    fireEvent.submit(form);
  });
  expect(sent(server, 'POST', '/api/households')).toEqual([]);

  // Once the household list is verified again, the name kept may be created.
  await waitFor(() => expect(screen.getByRole('button', { name: '建立家庭' })).toBeEnabled());
  expect(screen.getByLabelText('家庭名稱')).toHaveValue('海邊小屋');
  await user.click(screen.getByRole('button', { name: '建立家庭' }));
  await waitFor(() => expect(sent(server, 'POST', '/api/households')).toHaveLength(1));
});

test('a management confirmation agreed to the moment the page goes offline asks nothing and sends nothing', async () => {
  const server = serve();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await ready();
  await user.click(within(members).getByRole('button', { name: '刪除家庭' }));
  // A section's draft, begun while the confirmation is open, that deleting the household would lose.
  const invitations = await section('邀請家人');
  await user.click(within(invitations).getByRole('button', { name: '管理家庭邀請' }));
  await user.type(await within(invitations).findByLabelText('受邀者的 Google Email'), 'mei@example.com');
  const agree = within(members).getByRole('button', { name: '確認刪除家庭' });
  await act(async () => {
    window.dispatchEvent(new Event('offline'));
    fireEvent.click(agree);
  });
  expect(confirm).not.toHaveBeenCalled();
  expect(writes(server)).toEqual([]);
});

test('a household name submitted with Enter while an MCP token is being generated is not sent', async () => {
  const server = serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  await user.type(screen.getByLabelText('家庭名稱'), '!');
  const mcp = await section('AI Agent 連線（MCP Token）');
  fireEvent.change(within(mcp).getByLabelText(/名稱/), { target: { value: 'Bot' } });
  await user.click(within(mcp).getByRole('button', { name: '產生 Token' }));
  await waitFor(() => expect(sent(server, 'POST', '/api/households/home/mcp-tokens')).toHaveLength(1));
  // The save button waits for the token, but Enter still submits the form: the page's lock keeps the name from going.
  fireEvent.submit(screen.getByLabelText('家庭名稱').closest('form')!);
  expect(sent(server, 'PUT', '/api/households/home')).toEqual([]);
  expect(screen.getByLabelText('家庭名稱')).toHaveValue('木村家的冰箱!');
});
