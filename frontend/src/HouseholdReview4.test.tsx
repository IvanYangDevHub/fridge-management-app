// @vitest-environment jsdom
/** PR #68 design review round 4 (R4-01): a request's network error during a reconnect ends that reconnect. */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import AuthApp from './AuthApp';
import { NETWORK_ERROR_EVENT } from './network';
import { readCachedList, writeCachedList } from './offlineData';
import { getRole, findRole } from './test/roles';

vi.mock('virtual:pwa-register', () => ({ registerSW: () => vi.fn() }));

type Call = { method: string; path: string };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const empty = (status: number) => new Response(null, { status });
const aoi = { userId: 'aoi', email: 'aoi@example.com', canClaimLegacy: false, displayName: '小葵', avatarId: 'milk' };
const rows = [
  { userId: 'aoi', email: 'aoi@example.com', role: 'owner', displayName: '小葵', avatarId: 'milk', roleLabel: null },
  { userId: 'kazu', email: 'kazu@example.com', role: 'member', displayName: '阿和', avatarId: 'egg', roleLabel: '爸爸' },
];

/** Something the test answers by hand; it ignores aborts, as a late answer would. */
function later() {
  let answer!: (response: Response) => void;
  let fail!: (error: unknown) => void;
  const promise = new Promise<Response>((resolve, reject) => { answer = resolve; fail = reject; });
  return { promise, answer, fail };
}

/** A fake API; `handle` answers first when it returns something. */
function serve() {
  const server = { calls: [] as Call[], handle: undefined as undefined | ((call: Call) => Promise<Response> | Response | undefined) };
  vi.stubGlobal('fetch', vi.fn((path: string, init?: RequestInit) => {
    const call = { method: init?.method ?? 'GET', path };
    server.calls.push(call);
    const custom = server.handle?.(call);
    if (custom) return custom;
    const key = `${call.method} ${path}`;
    if (key === 'GET /api/auth/config') return Promise.resolve(json({ mode: 'phase-two', googleClientId: 'client' }));
    if (key === 'GET /api/auth/session') return Promise.resolve(json(aoi));
    if (key === 'GET /api/households') return Promise.resolve(json([{ id: 'home', name: '木村家的冰箱', role: 'owner' }]));
    if (key === 'GET /api/households/home/members') return Promise.resolve(json(rows));
    if (/\/(inventory|shopping|invitations|oauth-grants|mcp-tokens)$/.test(path)) return Promise.resolve(json([]));
    return Promise.reject(new Error(`unexpected ${key}`));
  }));
  return server;
}

const HINT = 'fresh-days-offline-hint';
const owner = { userId: 'aoi', householdId: 'home' };
const fire = (type: string) => act(async () => { window.dispatchEvent(new Event(type)); });
const guide = () => screen.queryByRole('heading', { name: '家庭設定需要網路連線' });
const signInPage = () => screen.queryByRole('heading', { name: '今天先吃哪一樣，打開就知道。' });
const after = (server: ReturnType<typeof serve>, from: number) => server.calls.slice(from).map((call) => `${call.method} ${call.path}`);

beforeEach(() => {
  history.replaceState(null, '', '/household');
  localStorage.setItem(HINT, JSON.stringify({ v: 1, userId: 'aoi', householdId: 'home', householdName: '木村家的冰箱', savedAt: 1 }));
  writeCachedList(owner, 'inventory', [{ id: 'milk', name: '牛奶' }], 1);
  writeCachedList(owner, 'shopping', [{ id: 'egg', name: '雞蛋' }], 1);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
});

/**
 * Renders the app opened offline from the hint, then waits until its opening reads have gone out (`sent()`) and the
 * network errors of those that failed have been handled. The guide can be found before the page's effects have run
 * (they send those reads and listen for `online`), so going online any earlier could reach no listener, or have an
 * opening read's network error end the reconnect it starts.
 */
async function openOffline(sent: () => boolean, failed: number) {
  const networkErrors = vi.fn();
  window.addEventListener(NETWORK_ERROR_EVENT, networkErrors);
  render(<AuthApp />);
  expect(await findRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  await waitFor(() => {
    expect(sent()).toBe(true);
    expect(networkErrors).toHaveBeenCalledTimes(failed);
  });
  window.removeEventListener(NETWORK_ERROR_EVENT, networkErrors);
}

/**
 * Opened offline from the hint, with the opening inventory read still unanswered; then back online, with the reconnect's
 * session check unanswered too.
 */
async function reconnectWithInventoryPending() {
  const server = serve();
  const inventory = later();
  const check = later();
  let configs = 0;
  let inventories = 0;
  let shoppings = 0;
  let sessions = 0;
  server.handle = (call) => {
    if (call.path === '/api/auth/config' && ++configs === 1) return Promise.reject(new TypeError('Failed to fetch'));
    if (call.path === '/api/households/home/inventory' && ++inventories === 1) return inventory.promise;
    if (call.path === '/api/households/home/shopping' && ++shoppings === 1) return Promise.reject(new TypeError('Failed to fetch'));
    if (call.path === '/api/auth/session' && ++sessions === 1) return check.promise;
    return undefined;
  };
  await openOffline(() => inventories === 1 && shoppings === 1, 1);
  await fire('online');
  await waitFor(() => expect(sessions).toBe(1));
  return { server, inventory, check };
}

/** As above, but the reconnect's session check has its answer and waits only for its body. */
async function reconnectWithBodyPending() {
  const server = serve();
  const inventory = later();
  let configs = 0;
  let inventories = 0;
  let shoppings = 0;
  let sessions = 0;
  let body!: (value: unknown) => void;
  server.handle = (call) => {
    if (call.path === '/api/auth/config' && ++configs === 1) return Promise.reject(new TypeError('Failed to fetch'));
    if (call.path === '/api/households/home/inventory' && ++inventories === 1) return inventory.promise;
    if (call.path === '/api/households/home/shopping' && ++shoppings === 1) return Promise.reject(new TypeError('Failed to fetch'));
    if (call.path === '/api/auth/session' && ++sessions === 1) {
      const response = json(aoi);
      vi.spyOn(response, 'json').mockReturnValue(new Promise((resolve) => { body = resolve; }));
      return Promise.resolve(response);
    }
    return undefined;
  };
  await openOffline(() => inventories === 1 && shoppings === 1, 1);
  await fire('online');
  await waitFor(() => expect(body).toBeDefined());
  return { server, inventory, body };
}

// ── R4-01 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test.each([
  ['the same account', () => json(aoi)],
  ['401', () => empty(401)],
  ['another account', () => json({ userId: 'kazu', email: 'kazu@example.com', canClaimLegacy: false })],
])('R4-01: a reconnect\'s session check answered (%s) after a list read could not reach the server changes nothing, and the next one checks again', async (_, late) => {
  const { server, inventory, check } = await reconnectWithInventoryPending();
  const networkErrors = vi.fn();
  window.addEventListener(NETWORK_ERROR_EVENT, networkErrors);
  // The opening inventory read, sent before the reconnect, now fails: the network is gone again.
  await act(async () => inventory.fail(new TypeError('Failed to fetch')));
  expect(networkErrors).toHaveBeenCalledTimes(1);
  window.removeEventListener(NETWORK_ERROR_EVENT, networkErrors);
  const hint = localStorage.getItem(HINT);
  const before = server.calls.length;
  await act(async () => check.answer(late()));

  expect(guide()).toBeInTheDocument();
  expect(signInPage()).toBeNull();
  expect(screen.queryByText('登入已過期，請重新登入。')).toBeNull();
  expect(localStorage.getItem(HINT)).toBe(hint);
  expect(readCachedList(owner, 'inventory')?.entries).toEqual([{ id: 'milk', name: '牛奶' }]);
  expect(readCachedList(owner, 'shopping')?.entries).toEqual([{ id: 'egg', name: '雞蛋' }]);
  expect(screen.queryByText('aoi@example.com')).toBeNull();
  expect(screen.queryByText('kazu@example.com')).toBeNull();
  // Neither the household list nor the lists are read for the reconnect that ended.
  expect(after(server, before)).toEqual([]);

  // Back again: the session is checked first, and only that check opens the page.
  const next = server.calls.length;
  await fire('online');
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  const calls = after(server, next);
  expect(calls).toContain('GET /api/auth/session');
  expect(calls.indexOf('GET /api/auth/session')).toBeLessThan(calls.indexOf('GET /api/households'));
});

test('R4-01: a new reconnect starts at once after a request\'s network error, without waiting for the one it ended', async () => {
  const { server, inventory, check } = await reconnectWithInventoryPending();
  await act(async () => inventory.fail(new TypeError('Failed to fetch')));
  // The guide's retry is free again and starts a reconnect of its own, which checks the session again.
  const user = userEvent.setup();
  const before = server.calls.length;
  await user.click(getRole('button', { name: '重試' }));
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  const calls = after(server, before);
  expect(calls.slice(0, 2)).toEqual(['GET /api/auth/config', 'GET /api/auth/session']);
  expect(calls.indexOf('GET /api/auth/session')).toBeLessThan(calls.indexOf('GET /api/households'));
  // The ended reconnect's check answering at last changes nothing.
  await act(async () => check.answer(empty(401)));
  expect(signInPage()).toBeNull();
  expect(screen.getByText('kazu@example.com')).toBeInTheDocument();
});

test('R4-01: the session answering in the very turn a list read fails does not open the page', async () => {
  const { server, inventory, body } = await reconnectWithBodyPending();
  const before = server.calls.length;
  // The session check passes its own last check, then the list read's failure comes before it is applied.
  await act(async () => {
    body(aoi);
    inventory.fail(new TypeError('Failed to fetch'));
  });
  expect(guide()).toBeInTheDocument();
  expect(screen.queryByText('aoi@example.com')).toBeNull();
  expect(after(server, before)).toEqual([]);
});

test('R4-01: a check that passed just before a list read fails reads no household list for its reconnect', async () => {
  const { server, inventory, body } = await reconnectWithBodyPending();
  const networkErrors = vi.fn();
  window.addEventListener(NETWORK_ERROR_EVENT, networkErrors);
  const before = server.calls.length;
  // The check is applied, then the list read fails before the reconnect goes on to the household list.
  await act(async () => {
    body(aoi);
    void Promise.resolve().then(() => inventory.fail(new TypeError('Failed to fetch')));
  });
  window.removeEventListener(NETWORK_ERROR_EVENT, networkErrors);
  expect(networkErrors).toHaveBeenCalledTimes(1);
  expect(guide()).toBeInTheDocument();
  expect(after(server, before)).toEqual([]);
});

test('R4-01: a reconnect\'s own list read failing still ends it failed, with its retry', async () => {
  const server = serve();
  let configs = 0;
  let inventories = 0;
  let shoppings = 0;
  server.handle = (call) => {
    if (call.path === '/api/auth/config' && ++configs === 1) return Promise.reject(new TypeError('Failed to fetch'));
    // The opening reads cannot reach the server; the reconnect's own inventory read cannot either.
    if (call.path === '/api/households/home/inventory' && ++inventories <= 2) return Promise.reject(new TypeError('Failed to fetch'));
    if (call.path === '/api/households/home/shopping' && ++shoppings === 1) return Promise.reject(new TypeError('Failed to fetch'));
    return undefined;
  };
  const user = userEvent.setup();
  await openOffline(() => inventories === 1 && shoppings === 1, 2);
  await fire('online');
  await waitFor(() => expect(inventories).toBe(2));
  await user.click(getRole('link', { name: '庫存' }));
  expect(await screen.findByText('已恢復連線，但無法更新資料')).toBeInTheDocument();
  // Its retry reads both lists again; the session checked by that reconnect stays checked.
  const before = server.calls.length;
  await user.click(getRole('button', { name: '重試' }));
  expect(await screen.findByText('已更新至最新資料')).toBeInTheDocument();
  expect(after(server, before)).toEqual(expect.arrayContaining(['GET /api/households/home/inventory', 'GET /api/households/home/shopping']));
  expect(after(server, before)).not.toContain('GET /api/auth/session');
});
