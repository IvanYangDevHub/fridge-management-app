// @vitest-environment jsdom
/** PR #67 design review round 1 (MF-01–MF-09): drafts, the operation lock, request validity, permissions and focus. */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import AuthApp from './AuthApp';
import { SAVE_TIMEOUT } from './HouseholdEditors';
import { NETWORK_ERROR_EVENT, UNAUTHORIZED_EVENT } from './network';
import styles from './styles.css?raw';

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
const confirmAnswer = (...answers: boolean[]) => {
  const confirm = vi.spyOn(window, 'confirm');
  for (const answer of answers) confirm.mockReturnValueOnce(answer);
  return confirm;
};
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
const unload = () => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};
async function openInvitations(user: ReturnType<typeof userEvent.setup>) {
  const invites = await section('邀請家人');
  await user.click(within(invites).getByRole('button', { name: '管理家庭邀請' }));
  return within(invites).findByLabelText('受邀者的 Google Email');
}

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

// ── MF-01 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test.each(['刪除家庭', '退出家庭'])('r18: %s checks section drafts together and again before sending', async (action) => {
  const server = serve();
  const confirm = confirmAnswer(false, true, false, true);
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  const deleting = action === '刪除家庭';
  if (!deleting) await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  const email = deleting ? await openInvitations(user) : null;
  if (email) await user.type(email, 'mom@example.com');
  const token = await screen.findByPlaceholderText('例如 Grok Bot');
  await user.type(token, 'Bot');
  const start = screen.getByRole('button', { name: action });
  await user.click(start);
  expect(token).toHaveFocus();
  expect(token).toHaveValue('Bot');
  expect(screen.queryByText('確認' + action)).toBeNull();
  await user.click(start);
  expect(token).toHaveValue('');
  if (email) expect(email).toHaveValue('');
  const send = screen.getByRole('button', { name: '確認' + action });
  await user.type(token, 'New');
  await user.click(send);
  expect(token).toHaveFocus();
  expect(token).toHaveValue('New');
  expect(server.calls.filter((call) => call.method === 'DELETE')).toHaveLength(0);
  server.handle = (call) => call.method === 'DELETE' ? empty(204) : undefined;
  await user.click(send);
  expect(server.calls.filter((call) => call.method === 'DELETE')).toHaveLength(1);
  expect(confirm).toHaveBeenCalledTimes(4);
});

test('r18: transfer discards only the invitation, even when the token was edited last', async () => {
  const server = serve();
  const confirm = confirmAnswer(false, true);
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  const email = await openInvitations(user);
  await user.type(email, 'mom@example.com');
  const token = await screen.findByPlaceholderText('例如 Grok Bot');
  await user.type(token, 'Bot');
  const start = screen.getByRole('button', { name: '轉移擁有權' });
  await user.click(start);
  expect(email).toHaveFocus();
  expect(email).toHaveValue('mom@example.com');
  await user.click(start);
  expect(email).toHaveValue('');
  server.handle = (call) => {
    if (call.path.endsWith('/transfer')) {
      server.members.home = server.members.cottage;
      return empty(204);
    }
  };
  await user.click(screen.getByRole('button', { name: '確認轉移擁有權' }));
  expect(await screen.findByText('退出家庭')).toBeInTheDocument();
  expect(token).toHaveValue('Bot');
  expect(confirm).toHaveBeenCalledTimes(2);
});

test('MF-01: an invitation e-mail not sent is asked about once before switching households; kept, the same field keeps it and focus', async () => {
  const server = serve();
  const confirm = confirmAnswer(false, true);
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  const field = await openInvitations(user);
  await user.type(field, 'mom@example.com');
  expect(unload()).toBe(true);
  // An editor opened and cancelled since: focus still finds the e-mail, the draft edited last that would be lost.
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  await user.click(screen.getByRole('button', { name: '取消' }));

  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(screen.getByLabelText('目前家庭')).toHaveValue('home');
  expect(screen.getByLabelText('受邀者的 Google Email')).toBe(field);
  expect(field).toHaveValue('mom@example.com');
  expect(field).toHaveFocus();

  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(screen.getByLabelText('目前家庭')).toHaveValue('cottage');
  expect(unload()).toBe(false);
  expect(sent(server, 'POST', '/api/households/home/invitations')).toHaveLength(0);
});

test('MF-01: drafts in several cards and an editor are asked about once before the OAuth card reads the household list again', async () => {
  const server = serve();
  let refused = true;
  server.handle = (call) => {
    if (call.path === '/api/households/home/oauth-grants' && refused) {
      refused = false;
      return empty(403);
    }
  };
  const confirm = confirmAnswer(false, true);
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  const email = await openInvitations(user);
  await user.type(email, 'mom@example.com');
  const token = await screen.findByPlaceholderText('例如 Grok Bot');
  await user.type(token, 'Bot');
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  await user.type(screen.getByLabelText('家庭名稱'), '!');

  // Kept: nothing is read, every draft stays, and focus goes back to the control edited last.
  await user.click(await screen.findByRole('button', { name: '重新載入家庭清單' }));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(sent(server, 'GET', '/api/households')).toHaveLength(1);
  expect(screen.getByLabelText('家庭名稱')).toHaveFocus();
  expect(screen.getByLabelText('家庭名稱')).toHaveValue('木村家的冰箱!');
  expect(screen.getByLabelText('受邀者的 Google Email')).toBe(email);
  expect(email).toHaveValue('mom@example.com');
  expect(screen.getByPlaceholderText('例如 Grok Bot')).toBe(token);
  expect(token).toHaveValue('Bot');

  // Discarded: one question for all of them, then the list is read again and every draft is gone.
  await user.click(screen.getByRole('button', { name: '重新載入家庭清單' }));
  expect(confirm).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(sent(server, 'GET', '/api/households')).toHaveLength(2));
  expect(await screen.findByPlaceholderText('例如 Grok Bot')).toHaveValue('');
  expect(screen.queryByLabelText('家庭名稱')).toBeNull();
  expect(unload()).toBe(false);
});

test('MF-01: a token name not sent keeps the family on the household page through back and the tab bar, until discarded', async () => {
  serve();
  const confirm = confirmAnswer(false, false, true);
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('link', { name: '庫存' }));
  await user.click(screen.getByRole('link', { name: '家庭' }));
  const token = await screen.findByPlaceholderText('例如 Grok Bot');
  await user.type(token, 'Bot');
  expect(unload()).toBe(true);

  act(() => history.back());
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
  // Kept: the router undoes the browser's step back.
  await waitFor(() => expect(location.pathname).toBe('/household'));
  expect(screen.getByPlaceholderText('例如 Grok Bot')).toHaveValue('Bot');
  await user.click(screen.getByRole('link', { name: '今天' }));
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(location.pathname).toBe('/household');
  expect(screen.getByPlaceholderText('例如 Grok Bot')).toHaveFocus();
  await user.click(screen.getByRole('link', { name: '今天' }));
  expect(location.pathname).toBe('/today');
  expect(unload()).toBe(false);
});

test.each([
  ['認領舊家庭', 'POST', '/api/households/legacy/claim'],
  ['接受家庭邀請', 'POST', '/api/households/invitations/redeem'],
] as const)('MF-01: %s asks before an invitation e-mail not sent is lost; keeping it sends nothing', async (button, method, path) => {
  const server = serve();
  server.session.canClaimLegacy = true;
  history.replaceState(null, '', '/household#invite=token-1');
  const confirm = confirmAnswer(false, true);
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  const email = await openInvitations(user);
  await user.type(email, 'mom@example.com');
  await user.click(screen.getByRole('button', { name: button }));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(sent(server, method, path)).toHaveLength(0);
  expect(email).toHaveFocus();
  expect(email).toHaveValue('mom@example.com');
  await user.click(screen.getByRole('button', { name: button }));
  await waitFor(() => expect(sent(server, method, path)).toHaveLength(1));
});

// ── MF-02 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test('MF-02: a write in any card holds every other write, the household list reload and AuthApp steps until it ends', async () => {
  const server = serve();
  let finish!: (response: Response) => void;
  server.handle = (call) => call.method === 'POST' && call.path === '/api/households/home/invitations'
    ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  server.session.canClaimLegacy = true;
  history.replaceState(null, '', '/household#invite=token-1');
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await ready();
  const email = await openInvitations(user);
  await user.type(email, 'mom@example.com');
  await user.click(screen.getByRole('button', { name: '建立邀請' }));
  for (const name of ['登出', '刪除個人帳號', '認領舊家庭', '接受家庭邀請', '編輯個人資料', '編輯家庭名稱', '產生 LINE 綁定指令']) {
    expect(screen.getByRole('button', { name })).toBeDisabled();
  }
  expect(within(members).getByRole('button', { name: '移除成員' })).toBeDisabled();
  expect(screen.getByLabelText('目前家庭')).toBeDisabled();

  await act(async () => finish(json({ id: 'invite', email: 'mom@example.com', expiresAt: '2030-01-08T08:00:00Z', token: 'token-x' }, 201)));
  expect(await screen.findByLabelText('邀請連結')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '產生 LINE 綁定指令' })).toBeEnabled();
  expect(screen.getByRole('button', { name: '登出' })).toBeEnabled();
});

test('MF-02: an AuthApp step holds every card write; an MCP token being generated holds writes but not switching households', async () => {
  const server = serve();
  let finish!: (response: Response) => void;
  server.handle = (call) => call.path === '/api/households/legacy/claim' ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  server.session.canClaimLegacy = true;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '認領舊家庭' }));
  expect(screen.getByRole('button', { name: '產生 LINE 綁定指令' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '管理家庭邀請' })).toBeDisabled();
  expect(screen.getByLabelText('目前家庭')).toBeDisabled();
  await act(async () => finish(json({ householdId: 'home' }, 201)));
  expect(await screen.findByText('已認領舊家庭。')).toBeInTheDocument();

  await ready();
  await user.type(await screen.findByPlaceholderText('例如 Grok Bot'), 'Bot');
  await user.click(screen.getByRole('button', { name: '產生 Token' }));
  expect(screen.getByRole('button', { name: '產生 LINE 綁定指令' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '登出' })).toBeDisabled();
  expect(screen.getByLabelText('目前家庭')).toBeEnabled();
  // A token being generated is no draft any more: switching aborts it without asking, and the lock goes with it.
  const confirm = vi.spyOn(window, 'confirm');
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  expect(confirm).not.toHaveBeenCalled();
  expect(await screen.findByRole('button', { name: '產生 LINE 綁定指令' })).toBeEnabled();
  expect(screen.getByRole('button', { name: '登出' })).toBeEnabled();
});

test('MF-02: a lock taken while the discard is being confirmed stops the step once it is agreed', async () => {
  const server = serve();
  const user = userEvent.setup();
  server.session.canClaimLegacy = true;
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  await user.type(screen.getByLabelText('家庭名稱'), '!');
  // While the question is open, another card starts its write.
  vi.spyOn(window, 'confirm').mockImplementation(() => {
    fireEvent.click(screen.getByRole('button', { name: '產生 LINE 綁定指令' }));
    return true;
  });
  await user.click(screen.getByRole('button', { name: '認領舊家庭' }));
  expect(sent(server, 'POST', '/api/households/home/line-binding')).toHaveLength(1);
  expect(sent(server, 'POST', '/api/households/legacy/claim')).toHaveLength(0);
});

test('MF-02: writes reached in the same moment the connection drops are not sent', async () => {
  const server = serve();
  server.session.canClaimLegacy = true;
  history.replaceState(null, '', '/household#invite=token-1');
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const email = await openInvitations(user);
  await user.type(email, 'mom@example.com');
  await user.click(screen.getByRole('button', { name: '建立新家庭' }));
  await user.type(screen.getByLabelText('家庭名稱'), '小屋');
  const buttons = {
    line: screen.getByRole('button', { name: '產生 LINE 綁定指令' }),
    reload: screen.getByRole('button', { name: '重新載入待處理邀請' }),
    invite: screen.getByRole('button', { name: '建立邀請' }),
    join: screen.getByRole('button', { name: '接受家庭邀請' }),
    create: screen.getByRole('button', { name: '建立家庭' }),
    token: screen.getByRole('button', { name: '產生 Token' }),
  };
  await user.type(screen.getByPlaceholderText('例如 Grok Bot'), 'Bot');
  const before = server.calls.length;
  act(() => {
    window.dispatchEvent(new Event('offline'));
    for (const button of Object.values(buttons)) fireEvent.click(button);
  });
  expect(await screen.findByText('家庭設定需要網路連線')).toBeInTheDocument();
  expect(server.calls.slice(before).filter((call) => call.method !== 'GET')).toEqual([]);
  expect(server.calls.slice(before).filter((call) => /invitations$/.test(call.path))).toEqual([]);
});

test('MF-02: a confirmed member write, a save and an invitation revoke reached as the connection drops are not sent', async () => {
  const server = serve();
  server.handle = (call) => call.path === '/api/households/home/invitations' && call.method === 'GET'
    ? json([{ id: 'old', email: 'old@example.com', expiresAt: '2030-01-08T08:00:00Z' }]) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await ready();
  await openInvitations(user);
  await user.click(within(members).getByRole('button', { name: '移除成員' }));
  const remove = screen.getByRole('button', { name: '確認移除成員' });
  const revoke = screen.getByRole('button', { name: '撤銷邀請' });
  act(() => {
    window.dispatchEvent(new Event('offline'));
    fireEvent.click(remove);
    fireEvent.click(revoke);
  });
  expect(await screen.findByText('家庭設定需要網路連線')).toBeInTheDocument();
  expect(server.calls.filter((call) => call.method === 'DELETE')).toEqual([]);

  // Back online, a save submitted in the moment it drops again is not sent either.
  act(() => { window.dispatchEvent(new Event('online')); });
  await user.click(await screen.findByRole('button', { name: '編輯家庭名稱' }));
  await user.type(screen.getByLabelText('家庭名稱'), '!');
  const form = screen.getByLabelText('家庭名稱').closest('form')!;
  act(() => {
    window.dispatchEvent(new Event('offline'));
    fireEvent.submit(form);
  });
  expect(await screen.findByText('家庭設定需要網路連線')).toBeInTheDocument();
  expect(sent(server, 'PUT', '/api/households/home')).toHaveLength(0);
});

test('MF-02: an invitation without an e-mail is not sent even when its form is submitted', async () => {
  const server = serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  const email = await openInvitations(user);
  fireEvent.submit(email.closest('form')!);
  expect(sent(server, 'POST', '/api/households/home/invitations')).toHaveLength(0);
});

test('MF-02: OAuth and MCP revokes wait for another card\'s write', async () => {
  const server = serve();
  let finish!: (response: Response) => void;
  const grant = { grantId: 'g1', clientId: 'client-1234567', clientName: 'Claude', scopes: [], createdAt: '2026-12-01T00:00:00Z', lastUsedAt: null, expiresAt: '' };
  const token = { id: 't1', name: 'Bot', tokenPrefix: 'fd_mcp_1', createdAt: '2026-12-01T00:00:00Z', lastUsedAt: null };
  server.handle = (call) => {
    if (call.path === '/api/households/home/oauth-grants' && call.method === 'GET') return json([grant]);
    if (call.path === '/api/households/home/mcp-tokens' && call.method === 'GET') return json([token]);
    if (call.path === '/api/households/home/line-binding') return new Promise<Response>((resolve) => { finish = resolve; });
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(await screen.findByRole('button', { name: /撤銷「Claude」的授權/ }));
  await user.click(await screen.findByRole('button', { name: /撤銷「Bot」的 Token/ }));
  const confirms = screen.getAllByRole('button', { name: '確認撤銷' });
  await user.click(screen.getByRole('button', { name: '產生 LINE 綁定指令' }));
  for (const button of confirms) {
    expect(button).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(button);
  }
  expect(server.calls.filter((call) => call.method === 'DELETE')).toEqual([]);
  await act(async () => finish(json({ command: '綁定 code' })));
  expect(await screen.findByLabelText('LINE 綁定指令')).toHaveValue('綁定 code');
});

// ── MF-03 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test.each(['401', 'network'])('MF-03: a roster read for a household switched away from that answers %s tells the app nothing', async (late) => {
  const server = serve();
  let finish!: (response: Response) => void;
  let fail!: (error: Error) => void;
  server.handle = (call) => call.path === '/api/households/home/members'
    ? new Promise<Response>((resolve, reject) => { finish = resolve; fail = reject; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await screen.findByText('正在載入家庭成員…');
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  await screen.findByText('kazu@example.com');
  const events = countEvents();
  await act(async () => (late === '401' ? finish(empty(401)) : fail(new TypeError('Failed to fetch'))));
  expect(events).toEqual({ unauthorized: 0, networkError: 0 });
  expect(screen.getByLabelText('目前家庭')).toHaveValue('cottage');
  expect(screen.queryByText('家庭設定需要網路連線')).toBeNull();
});

test.each(['401', 'network'])('MF-03: a household list read replaced by a reconnect that answers %s afterwards tells the app nothing', async (late) => {
  const server = serve();
  let reads = 0;
  let finishOld!: (response: Response) => void;
  let failOld!: (error: Error) => void;
  let finishNew!: (response: Response) => void;
  let refused = true;
  server.handle = (call) => {
    if (call.path === '/api/households/home/oauth-grants' && refused) {
      refused = false;
      return empty(403);
    }
    if (call.path !== '/api/households' || call.method !== 'GET') return undefined;
    reads++;
    if (reads === 2) return new Promise<Response>((resolve, reject) => { finishOld = resolve; failOld = reject; });
    if (reads === 3) return new Promise<Response>((resolve) => { finishNew = resolve; });
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  // The family reads the household list again; meanwhile the connection drops and returns, which reads it once more.
  await user.click(await screen.findByRole('button', { name: '重新載入家庭清單' }));
  act(() => { window.dispatchEvent(new Event('offline')); });
  act(() => { window.dispatchEvent(new Event('online')); });
  await waitFor(() => expect(reads).toBe(3));
  // The newer read answers first, then the older one: only the newer one counts.
  server.households[0].name = '木村家';
  await act(async () => finishNew(json(server.households)));
  expect(await screen.findByText('木村家', { selector: 'strong.home' })).toBeInTheDocument();
  const events = countEvents();
  await act(async () => (late === '401' ? finishOld(empty(401)) : failOld(new TypeError('Failed to fetch'))));
  expect(events).toEqual({ unauthorized: 0, networkError: 0 });
  expect(screen.getByText('木村家', { selector: 'strong.home' })).toBeInTheDocument();
  expect(screen.queryByText('家庭設定需要網路連線')).toBeNull();
  expect(screen.queryByRole('heading', { name: '登入' })).toBeNull();
});

// ── MF-04 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test.each([
  ['not a list', { households: [] }],
  ['a household without a role', [{ id: 'home', name: '木村家的冰箱' }]],
  ['a household without a name', [{ id: 'home', name: '', role: 'owner' }]],
  ['a household without an id', [{ id: '', name: '木村家的冰箱', role: 'owner' }]],
  ['a null entry', [null]],
  ['a household listed twice', [{ id: 'home', name: '木村家的冰箱', role: 'owner' }, { id: 'home', name: '別家', role: 'member' }]],
])('MF-04: a household list that is %s is not applied: the failure banner shows and nothing private does', async (_, answer) => {
  const server = serve();
  server.session.canClaimLegacy = true;
  server.handle = (call) => call.path === '/api/households' && call.method === 'GET' ? json(answer) : undefined;
  render(<AuthApp />);
  expect(await screen.findByText('無法載入家庭')).toBeInTheDocument();
  expect(screen.queryByLabelText('目前家庭')).toBeNull();
  expect(screen.queryByRole('heading', { name: '帳號' })).toBeNull();
  expect(screen.queryByRole('button', { name: '認領舊家庭' })).toBeNull();
  expect(sent(server, 'GET', '/api/households/home/members')).toHaveLength(0);
});

test('MF-04: a reconnect whose household list fails is no success: the page stays unverified until a retry reads it', async () => {
  const server = serve();
  let fail = false;
  server.handle = (call) => call.path === '/api/households' && call.method === 'GET' && fail ? empty(500) : undefined;
  history.replaceState(null, '', '/household#invite=token-1');
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  fail = true;
  act(() => { window.dispatchEvent(new Event('offline')); });
  act(() => { window.dispatchEvent(new Event('online')); });
  expect(await screen.findByText('無法載入家庭')).toBeInTheDocument();
  // The lists were not read again (the sync stopped at the household list) and nothing private is back.
  expect(sent(server, 'GET', '/api/households/home/inventory')).toHaveLength(1);
  expect(screen.queryByRole('heading', { name: '帳號' })).toBeNull();
  expect(screen.queryByRole('button', { name: '接受家庭邀請' })).toBeNull();

  fail = false;
  await user.click(screen.getByRole('button', { name: '重試' }));
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '帳號' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '接受家庭邀請' })).toBeInTheDocument();
  await waitFor(() => expect(sent(server, 'GET', '/api/households/home/inventory')).toHaveLength(2));
});

test('MF-04: a household created with an answer that is not a household fails and keeps the name', async () => {
  const server = serve();
  server.handle = (call) => call.method === 'POST' && call.path === '/api/households' ? json({ id: 'new' }, 201) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '建立新家庭' }));
  await user.type(screen.getByLabelText('家庭名稱'), '小屋');
  await user.click(screen.getByRole('button', { name: '建立家庭' }));
  expect(await screen.findByText('無法建立家庭，請再試一次。')).toBeInTheDocument();
  expect(screen.getByLabelText('家庭名稱')).toHaveValue('小屋');
  expect(screen.getByLabelText('目前家庭')).toHaveValue('home');
});

// ── MF-05 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Joins the cottage, which (like home) is named "我們家", through an invitation link. */
async function joinSameName(server: ReturnType<typeof serve>) {
  server.households = [{ id: 'home', name: '我們家', role: 'owner' }];
  server.handle = (call) => {
    if (call.path === '/api/households/invitations/redeem') {
      server.households.push({ id: 'cottage', name: '我們家', role: 'member' });
      return json({ id: 'cottage', name: '我們家' }, 201);
    }
  };
  history.replaceState(null, '', '/household#invite=token-1');
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '接受家庭邀請' }));
  expect(await screen.findByText('已加入我們家。')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByLabelText('目前家庭')).toHaveValue('cottage'));
  return user;
}

test('MF-05: "已加入" follows the household joined, not its name: switching to another of the same name clears it', async () => {
  const server = serve();
  const user = await joinSameName(server);
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'home');
  expect(screen.queryByText('已加入我們家。')).toBeNull();
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  expect(screen.queryByText('已加入我們家。')).toBeNull();
});

test('MF-05: going offline clears "已加入" for good: the reconnect that reads the household list never brings it back', async () => {
  const server = serve();
  await joinSameName(server);
  const answer = server.handle;
  let finish: ((response: Response) => void) | undefined;
  server.handle = (call) => call.path === '/api/households' && call.method === 'GET' && !finish
    ? new Promise<Response>((resolve) => { finish = resolve; }) : answer?.(call);
  act(() => { window.dispatchEvent(new Event('offline')); });
  expect(screen.queryByText('已加入我們家。')).toBeNull();
  act(() => { window.dispatchEvent(new Event('online')); });
  await waitFor(() => expect(finish).toBeDefined());
  await act(async () => finish!(json(server.households)));
  expect(await screen.findByLabelText('目前家庭')).toHaveValue('cottage');
  expect(screen.queryByText('已加入我們家。')).toBeNull();
});

test('MF-05: "已加入" hides while the family reads the household list again, and shows again for the same household', async () => {
  const server = serve();
  server.households = [{ id: 'home', name: '我們家', role: 'owner' }];
  let refused = true;
  let finish: ((response: Response) => void) | undefined;
  let joined = false;
  server.handle = (call) => {
    if (call.path === '/api/households/invitations/redeem') {
      joined = true;
      server.households.push({ id: 'cottage', name: '我們家', role: 'member' });
      return json({ id: 'cottage', name: '我們家' }, 201);
    }
    if (call.path === '/api/households/cottage/mcp-tokens' && call.method === 'GET' && refused) {
      refused = false;
      return empty(403);
    }
    if (joined && call.path === '/api/households' && call.method === 'GET' && sent(server, 'GET', '/api/households').length === 3) {
      return new Promise<Response>((resolve) => { finish = resolve; });
    }
  };
  history.replaceState(null, '', '/household#invite=token-1');
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '接受家庭邀請' }));
  expect(await screen.findByText('已加入我們家。')).toBeInTheDocument();
  await user.click(await screen.findByRole('button', { name: '重新載入家庭清單' }));
  await waitFor(() => expect(finish).toBeDefined());
  expect(screen.queryByText('已加入我們家。')).toBeNull();
  await act(async () => finish!(json(server.households)));
  expect(await screen.findByText('已加入我們家。')).toBeInTheDocument();
  expect(screen.getByLabelText('目前家庭')).toHaveValue('cottage');
});

test('MF-05: leaving the household just joined clears "已加入" and the account deletion confirmation with it', async () => {
  const server = serve();
  const user = await joinSameName(server);
  await user.click(screen.getByRole('button', { name: '刪除個人帳號' }));
  expect(screen.getByRole('button', { name: '確認刪除個人帳號' })).toBeInTheDocument();
  const members = await section('成員');
  await user.click(within(members).getByRole('button', { name: '退出家庭' }));
  await user.click(screen.getByRole('button', { name: '確認退出家庭' }));
  await waitFor(() => expect(screen.getByLabelText('目前家庭')).toHaveValue('home'));
  expect(screen.queryByText('已加入我們家。')).toBeNull();
  expect(screen.queryByRole('button', { name: '確認刪除個人帳號' })).toBeNull();
});

test('MF-05: an invitation answered with a household that is not one, or not 201, is a failure and joins nothing', async () => {
  const server = serve();
  let answer = json({ id: 'cottage' }, 201);
  server.handle = (call) => call.path === '/api/households/invitations/redeem' ? answer : undefined;
  history.replaceState(null, '', '/household#invite=token-1');
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '接受家庭邀請' }));
  expect(await screen.findByText('無法接受家庭邀請，請確認連結與登入的 Google 帳號。')).toBeInTheDocument();
  answer = json(server.households[1], 200);
  await user.click(screen.getByRole('button', { name: '接受家庭邀請' }));
  await waitFor(() => expect(sent(server, 'POST', '/api/households/invitations/redeem')).toHaveLength(2));
  expect(await screen.findByText('無法接受家庭邀請，請確認連結與登入的 Google 帳號。')).toBeInTheDocument();
  expect(screen.getByLabelText('目前家庭')).toHaveValue('home');
  expect(location.hash).toBe('#invite=token-1');
});

test('MF-05: a claim answered 200 instead of 201 is no claim', async () => {
  const server = serve();
  server.session.canClaimLegacy = true;
  server.handle = (call) => call.path === '/api/households/legacy/claim' ? json({ householdId: 'home' }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '認領舊家庭' }));
  expect(await screen.findByText('無法認領舊家庭，請再試一次。')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '認領舊家庭' })).toBeEnabled();
});

// ── MF-06 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const editors = {
  profile: { path: '/api/auth/profile', open: '編輯個人資料', field: '顯示名稱', saved: '個人資料已儲存，已套用到所有家庭。', failure: '無法儲存個人資料，請再試一次。' },
  rename: { path: '/api/households/home', open: '編輯家庭名稱', field: '家庭名稱', saved: '家庭名稱已儲存。', failure: '無法儲存家庭名稱，請再試一次。' },
  label: { path: '/api/households/home/members/me', open: '編輯角色標籤', field: '我的角色標籤', saved: '角色標籤已儲存。', failure: '無法儲存角色標籤，請再試一次。' },
};
type Editor = keyof typeof editors;
const editorNames = Object.keys(editors) as Editor[];

/** Opens an editor, types `!` and saves; the PUT is first handled by the fake server, then answered by `answer`. */
async function save(server: ReturnType<typeof serve>, editor: Editor, answer: (stored: Response) => Response | Promise<Response>) {
  const pending = server.handle;
  let handled = false;
  server.handle = (call) => {
    if (call.method !== 'PUT' || call.path !== editors[editor].path || handled) return pending?.(call);
    handled = true;
    // Let the fake server store it first (or not), then answer as the test says.
    server.handle = pending;
    return (async () => {
      const stored = await (globalThis.fetch as unknown as (path: string, init?: RequestInit) => Promise<Response>)(call.path, call.init);
      server.calls.pop();
      return answer(stored);
    })();
  };
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: editors[editor].open }));
  await user.type(screen.getByLabelText(editors[editor].field), '!');
  await user.click(screen.getByRole('button', { name: '儲存' }));
}

test.each(editorNames)('MF-06: a %s answered 202 is confirmed by reading it back: landed, it is saved', async (editor) => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  await save(server, editor, () => empty(202));
  expect(await screen.findByText(editors[editor].saved, { selector: '.hint' })).toBeInTheDocument();
  expect(server.calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
});

test.each(editorNames)('MF-06: a %s answered 202 that the server does not show is a failure to retry, not saved', async (editor) => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  // Not stored: the read back shows the old value.
  const pending = server.handle;
  server.handle = (call) => call.method === 'PUT' && call.path === editors[editor].path ? empty(202) : pending?.(call);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: editors[editor].open }));
  await user.type(screen.getByLabelText(editors[editor].field), '!');
  await user.click(screen.getByRole('button', { name: '儲存' }));
  expect(await screen.findByText(editors[editor].failure)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '重試' })).toBeEnabled();
  expect(screen.queryByText(editors[editor].saved)).toBeNull();
});

test.each(editorNames)('MF-06: a %s whose 200 body cannot be read, and whose read back fails too, is a failure', async (editor) => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  const reads = { '/api/auth/profile': '/api/auth/session', '/api/households/home': '/api/households', '/api/households/home/members/me': '/api/households/home/members' };
  const back = reads[editors[editor].path as keyof typeof reads];
  await save(server, editor, () => {
    const pending = server.handle;
    server.handle = (call) => call.path === back && call.init?.signal && call.init.cache === 'no-store' && !call.init.method ? empty(500) : pending?.(call);
    return new Response('<html>', { status: 200 });
  });
  expect(await screen.findByText(editors[editor].failure)).toBeInTheDocument();
});

test.each(editorNames)('MF-06: a %s whose read back cannot reach the server is a failure', async (editor) => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  const reads = { '/api/auth/profile': '/api/auth/session', '/api/households/home': '/api/households', '/api/households/home/members/me': '/api/households/home/members' };
  const back = reads[editors[editor].path as keyof typeof reads];
  await save(server, editor, () => {
    const pending = server.handle;
    server.handle = (call) => {
      if (call.path === back && call.init?.signal && call.init.cache === 'no-store' && !call.init.method) throw new DOMException('aborted', 'AbortError');
      return pending?.(call);
    };
    return new Response('<html>', { status: 200 });
  });
  expect(await screen.findByText(editors[editor].failure)).toBeInTheDocument();
});

test.each(editorNames)('MF-06: a %s the server stored but never answered in time is saved once read back, not sent twice', async (editor) => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  await save(server, editor, () => hang(server.calls.at(-1)!.init));
  await waitFor(() => expect(server.calls.filter((call) => call.method === 'PUT')).toHaveLength(1));
  await act(async () => { await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT); });
  expect(await screen.findByText(editors[editor].saved, { selector: '.hint' })).toBeInTheDocument();
  expect(server.calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
});

test('MF-06: a rename answered with another role saves the name and shows the new permission at once', async () => {
  const server = serve();
  server.handle = (call) => {
    if (call.method !== 'PUT' || call.path !== '/api/households/home') return undefined;
    // Ownership moved meanwhile: the household list read after says member too.
    server.households[0] = { id: 'home', name: call.body!.name as string, role: 'member' };
    server.members.home = [ownRow('member'), { ...kazu, role: 'owner' }];
    return json(server.households[0]);
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  await user.type(screen.getByLabelText('家庭名稱'), '!');
  await user.click(screen.getByRole('button', { name: '儲存' }));
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toBeInTheDocument();
  expect(await screen.findByText('木村家的冰箱!', { selector: 'strong.home' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
  expect(screen.getByText('成員', { selector: '.badge' })).toBeInTheDocument();
  expect(screen.queryByText('家庭名稱已儲存。')).toBeNull();
  await waitFor(() => expect(sent(server, 'GET', '/api/households')).toHaveLength(2));
  expect(screen.queryByRole('heading', { name: '邀請家人' })).toBeNull();
});

test('MF-06: a rename answered without a role is a failure that keeps the draft', async () => {
  const server = serve();
  server.handle = (call) => call.method === 'PUT' ? json({ id: 'home', name: call.body!.name }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  await user.type(screen.getByLabelText('家庭名稱'), '!');
  await user.click(screen.getByRole('button', { name: '儲存' }));
  expect(await screen.findByText('無法儲存家庭名稱，請再試一次。')).toBeInTheDocument();
  expect(screen.getByLabelText('家庭名稱')).toHaveValue('木村家的冰箱!');
});

test('MF-06: a label read back with two own rows confirms nothing and takes the management controls away', async () => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  await save(server, 'label', () => {
    server.members.home = [ownRow('owner', { roleLabel: '!' }), ownRow('owner', { roleLabel: '!' })];
    return empty(202);
  });
  // R2-06: two rows claiming this account contradict its permissions, as a 403 would: they are checked again.
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toBeInTheDocument();
  expect(screen.queryByText('角色標籤已儲存。')).toBeNull();
  expect(screen.queryByText('無法儲存角色標籤，請再試一次。')).toBeNull();
  // The roster read after the check still lists this account twice: the owner controls stay away.
  expect(await screen.findByText('無法確認你在這個家庭的權限，管理功能已暫停。')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
  expect(screen.queryByRole('button', { name: '移除成員' })).toBeNull();
  expect(screen.queryByRole('button', { name: '刪除家庭' })).toBeNull();
  expect(screen.queryByRole('heading', { name: '邀請家人' })).toBeNull();
  expect(server.calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
});

test('MF-06: a label read back as something that is not a roster confirms nothing', async () => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  await save(server, 'label', () => {
    const pending = server.handle;
    server.handle = (call) => call.path === '/api/households/home/members' && call.init?.cache === 'no-store' ? json({ rows: [] }) : pending?.(call);
    return empty(202);
  });
  expect(await screen.findByText('無法儲存角色標籤，請再試一次。')).toBeInTheDocument();
});

test('MF-06: a rename read back as something that is not a household list confirms nothing', async () => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  await save(server, 'rename', () => {
    const pending = server.handle;
    server.handle = (call) => call.path === '/api/households' && call.init?.cache === 'no-store' ? json({ households: [] }) : pending?.(call);
    return empty(202);
  });
  expect(await screen.findByText('無法儲存家庭名稱，請再試一次。')).toBeInTheDocument();
});

test('MF-06: a profile read back as another account, or as nothing, confirms nothing', async () => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  await save(server, 'profile', () => {
    const pending = server.handle;
    server.handle = (call) => call.path === '/api/auth/session' && call.init?.cache === 'no-store' && call.init.signal && !call.init.method
      ? json(null) : pending?.(call);
    return empty(202);
  });
  expect(await screen.findByText('無法儲存個人資料，請再試一次。')).toBeInTheDocument();
});

test.each(['null', 'omitted', '200'])('MF-06: a cleared label is saved with %s in the roster or PUT response', async (result) => {
  const server = serve();
  server.members.home = [ownRow('owner', { roleLabel: '媽媽' }), kazu];
  server.handle = (call) => {
    if (call.method !== 'PUT' || call.path !== '/api/households/home/members/me') return undefined;
    if (result === 'null') server.members.home[0].roleLabel = null;
    else delete server.members.home[0].roleLabel;
    if (result === '200') return json(server.members.home[0]);
    return empty(202);
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '編輯角色標籤' }));
  await user.clear(screen.getByLabelText('我的角色標籤'));
  await user.click(screen.getByRole('button', { name: '儲存' }));
  expect(await screen.findByText('角色標籤已儲存。', { selector: '.hint' })).toBeInTheDocument();
  expect(sent(server, 'PUT', '/api/households/home/members/me')[0].body).toEqual({ roleLabel: null });
});

// ── Codex review round 17: what an unknown outcome's read back is told apart from, and what it may confirm ─────────

const readsBack = { '/api/auth/profile': '/api/auth/session', '/api/households/home': '/api/households', '/api/households/home/members/me': '/api/households/home/members' };
/** The read that confirms an unknown outcome: the endpoint read back, uncached and with its own timeout signal. */
const isReadBack = (call: Call, editor: Editor) => call.path === readsBack[editors[editor].path as keyof typeof readsBack]
  && call.init?.cache === 'no-store' && Boolean(call.init.signal) && !call.init.method;
/** Saves with `editor` answered 202, and answers its read back with `answer`. */
async function saveReadBack(server: ReturnType<typeof serve>, editor: Editor, answer: () => Response | Promise<Response>) {
  await save(server, editor, () => {
    const pending = server.handle;
    server.handle = (call) => isReadBack(call, editor) ? answer() : pending?.(call);
    return empty(202);
  });
}

test.each(['rename', 'label'] as const)('r17: a %s whose read back is refused with 403 checks permissions again, as its PUT would', async (editor) => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  await saveReadBack(server, editor, () => empty(403));
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toBeInTheDocument();
  // The household list is read again for the permission check, besides the read back itself.
  await waitFor(() => expect(sent(server, 'GET', '/api/households').filter((call) => call.init?.cache !== 'no-store')).toHaveLength(2));
  expect(screen.queryByText(editors[editor].failure)).toBeNull();
  expect(screen.queryByText(editors[editor].saved)).toBeNull();
});

test('r17: a profile whose read back is refused with 403 checks the sign-in again, as its PUT would', async () => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  const rechecks = () => sent(server, 'GET', '/api/auth/session').filter((call) => call.init?.cache === 'no-store' && !call.init.signal);
  expect(rechecks()).toHaveLength(0);
  await saveReadBack(server, 'profile', () => empty(403));
  expect(await screen.findByText(editors.profile.failure)).toBeInTheDocument();
  await waitFor(() => expect(rechecks()).toHaveLength(1));
  expect(screen.getByLabelText('顯示名稱')).toHaveValue('小葵!');
});

test.each(editorNames)('r17: a %s whose read back is answered 401 signs out, as its PUT would', async (editor) => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  const events = countEvents();
  await saveReadBack(server, editor, () => {
    // Signed out on the server: the app reads the session again and finds nobody.
    server.handle = (call) => call.path === '/api/auth/session' ? empty(401) : undefined;
    return empty(401);
  });
  expect(await screen.findByRole('heading', { name: '登入' })).toBeInTheDocument();
  expect(events.unauthorized).toBeGreaterThan(0);
  expect(screen.queryByText(editors[editor].failure)).toBeNull();
});

test.each(editorNames)('r17: a %s whose read back never reaches the server goes offline, as its PUT would', async (editor) => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  const events = countEvents();
  await saveReadBack(server, editor, () => { throw new TypeError('Failed to fetch'); });
  expect(await screen.findByText('家庭設定需要網路連線')).toBeInTheDocument();
  expect(events.networkError).toBe(1);
  expect(screen.queryByText(editors[editor].failure)).toBeNull();
});

test.each(editorNames)('r17: a %s whose read back is a 200 that cannot be read confirms nothing', async (editor) => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  await saveReadBack(server, editor, () => new Response('<html>', { status: 200 }));
  expect(await screen.findByText(editors[editor].failure)).toBeInTheDocument();
  expect(screen.getByLabelText(editors[editor].field)).toHaveValue(editor === 'profile' ? '小葵!' : editor === 'rename' ? '木村家的冰箱!' : '!');
});

test.each([
  ['the household listed twice, renamed and with another role', [{ id: 'home', name: '木村家的冰箱!', role: 'member' }, { id: 'home', name: '木村家的冰箱!', role: 'owner' }]],
  ['the household listed twice, once renamed', [{ id: 'home', name: '木村家的冰箱!', role: 'owner' }, { id: 'home', name: '木村家的冰箱', role: 'owner' }]],
  ['a malformed row besides the renamed household', [{ id: 'home', name: '木村家的冰箱!', role: 'owner' }, { id: 'cottage', name: '', role: 'guest' }]],
])('r17: a rename read back with %s confirms nothing and keeps the draft', async (_, list) => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  await saveReadBack(server, 'rename', () => json(list));
  expect(await screen.findByText(editors.rename.failure)).toBeInTheDocument();
  expect(screen.getByLabelText('家庭名稱')).toHaveValue('木村家的冰箱!');
  expect(screen.getByRole('button', { name: '重試' })).toBeEnabled();
  expect(screen.queryByText('權限已變更，請重新載入家庭。')).toBeNull();
  expect(screen.getByLabelText('目前家庭')).toHaveDisplayValue('木村家的冰箱（擁有者）');
});

test.each([
  ['another member listed twice', [ownRow('owner', { roleLabel: '!' }), kazu, { ...kazu, role: 'owner' }]],
  ['a malformed row', [ownRow('owner', { roleLabel: '!' }), { userId: 'kazu', role: 'guest' }]],
  ['a row that is not a member', [ownRow('owner', { roleLabel: '!' }), null]],
])('r17: a label read back from a roster with %s confirms nothing and keeps the draft', async (_, roster) => {
  const server = serve();
  render(<AuthApp />);
  await ready();
  await saveReadBack(server, 'label', () => json(roster));
  expect(await screen.findByText(editors.label.failure)).toBeInTheDocument();
  expect(screen.getByLabelText('我的角色標籤')).toHaveValue('!');
});

test.each([
  ['something that is not a list', { rows: [] }],
  ['another member listed twice', [ownRow('owner'), kazu, { ...kazu, displayName: '另一個阿和' }]],
  ['a row without a role', [ownRow('owner'), { userId: 'kazu', email: 'kazu@example.com' }]],
  ['a row without an id', [ownRow('owner'), { ...kazu, userId: '' }]],
  ['a row whose name cannot be shown', [ownRow('owner'), { ...kazu, displayName: { text: '阿和' } }]],
  ['a row whose label the backend would not keep', [ownRow('owner'), { ...kazu, roleLabel: '一二三四五六七八九十一二三四五六七八九十一' }]],
  ['a row that is not a member', [ownRow('owner'), null]],
])('r17: a roster answered with %s fails and can be retried, showing none of it', async (_, roster) => {
  const server = serve();
  server.handle = (call) => call.path === '/api/households/home/members' ? json(roster) : undefined;
  render(<AuthApp />);
  const members = await section('成員');
  expect(await within(members).findByText('無法載入家庭成員，請再試一次。')).toBeInTheDocument();
  expect(within(members).queryByText('kazu@example.com')).toBeNull();
  expect(screen.queryByText('權限已變更，請重新載入家庭。')).toBeNull();
  server.handle = undefined;
  await userEvent.setup().click(within(members).getByRole('button', { name: '重新載入成員' }));
  expect(await within(members).findByText('kazu@example.com')).toBeInTheDocument();
});

test('r17: a roster whose own rows repeat is still a permission contradiction, not a roster that cannot be read', async () => {
  const server = serve();
  server.members.home = [ownRow('owner'), ownRow('owner', { email: 'aoi2@example.com' }), kazu];
  render(<AuthApp />);
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toBeInTheDocument();
});

test('MF-02: retrying a failed household list waits for a save still in flight', async () => {
  const server = serve();
  let finishSave!: (response: Response) => void;
  let finishMembers!: (response: Response) => void;
  let reads = 0;
  server.handle = (call) => {
    if (call.method === 'PUT') return new Promise<Response>((resolve) => { finishSave = resolve; });
    if (call.path === '/api/households/home/members' && !finishMembers) return new Promise<Response>((resolve) => { finishMembers = resolve; });
    if (call.path === '/api/households' && call.method === 'GET' && ++reads === 2) return empty(500);
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await screen.findByLabelText('目前家庭');
  await user.click(screen.getByRole('button', { name: '編輯個人資料' }));
  await user.type(screen.getByLabelText('顯示名稱'), '!');
  await user.click(screen.getByRole('button', { name: '儲存' }));
  // The roster is refused while the profile is saved, and the household list read to check permissions fails.
  await act(async () => finishMembers(empty(403)));
  const retry = await screen.findByRole('button', { name: '重試' });
  expect(retry).toHaveAttribute('aria-disabled', 'true');
  await user.click(retry);
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  await act(async () => finishSave(json({ id: 'aoi', email: 'aoi@example.com', displayName: '小葵!', avatarId: 'milk' })));
  expect(retry).toHaveAttribute('aria-disabled', 'false');
  await user.click(retry);
  expect(await screen.findByLabelText('目前家庭')).toBeInTheDocument();
  expect(sent(server, 'GET', '/api/households')).toHaveLength(3);
});

// ── MF-07 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test('MF-07: two rows claiming this account identify nobody: no "你" twice, no owner controls, and permissions are checked', async () => {
  const server = serve();
  server.members.home = [ownRow('owner'), ownRow('member', { email: 'aoi2@example.com' }), kazu];
  render(<AuthApp />);
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toBeInTheDocument();
  const members = await section('成員');
  expect(await within(members).findByRole('alert')).toHaveTextContent('無法載入家庭成員，請再試一次。');
  await waitFor(() => expect(sent(server, 'GET', '/api/households/home/members')).toHaveLength(2));
  expect(within(members).queryByText('你')).toBeNull();
  expect(within(members).queryByRole('button', { name: '移除成員' })).toBeNull();
  // Still unresolved after one check: the owner controls the household list offers stay away.
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
  expect(screen.queryByRole('heading', { name: '邀請家人' })).toBeNull();
  expect(within(members).queryByRole('button', { name: '刪除家庭' })).toBeNull();
  expect(screen.getByRole('button', { name: '重新驗證權限' })).toBeInTheDocument();
});

test('MF-07: a roster refused twice keeps owner controls away until the family checks again and the roster agrees', async () => {
  const server = serve();
  let refuse = true;
  server.handle = (call) => call.path === '/api/households/home/members' && refuse ? empty(403) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const recheck = await screen.findByRole('button', { name: '重新驗證權限' });
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
  // Switching away and back does not restore them either.
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  expect(await screen.findByRole('button', { name: '退出家庭' })).toBeInTheDocument();
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'home');
  expect(await screen.findByRole('button', { name: '重新驗證權限' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
  expect(recheck).not.toBeInTheDocument();

  refuse = false;
  await user.click(screen.getByRole('button', { name: '重新驗證權限' }));
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '編輯家庭名稱' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '邀請家人' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '刪除家庭' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '重新驗證權限' })).toBeNull();
});

test('MF-07: checking permissions again keeps a token name unless the family discards it', async () => {
  const server = serve();
  let refuse = true;
  server.handle = (call) => call.path === '/api/households/home/members' && refuse ? empty(403) : undefined;
  const confirm = confirmAnswer(false, true);
  const user = userEvent.setup();
  render(<AuthApp />);
  await screen.findByRole('button', { name: '重新驗證權限' });
  await user.type(await screen.findByPlaceholderText('例如 Grok Bot'), 'Bot');
  await user.click(screen.getByRole('button', { name: '重新驗證權限' }));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  expect(screen.getByPlaceholderText('例如 Grok Bot')).toHaveValue('Bot');
  refuse = false;
  await user.click(screen.getByRole('button', { name: '重新驗證權限' }));
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  expect(sent(server, 'GET', '/api/households')).toHaveLength(3);
  expect(await screen.findByPlaceholderText('例如 Grok Bot')).toHaveValue('');
});

// ── MF-08 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test('MF-08: focus moved by the household page keeps the 2px outline of every keyboard focus', () => {
  expect(styles).toContain(':focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }');
  expect(styles).toContain('.household-settings [tabindex="-1"]:focus { outline: 2px solid var(--primary); outline-offset: 2px; }');
  expect(styles).not.toMatch(/\.household-settings \[tabindex="-1"\]:focus \{ outline: none/);
});

test.each([
  ['認領舊家庭', '認領中…'],
  ['接受家庭邀請', '加入家庭中…'],
])('MF-08: %s moves focus to the notice only once it says "%s"', async (button, text) => {
  const server = serve();
  server.session.canClaimLegacy = true;
  server.handle = (call) => call.path === '/api/households/legacy/claim' || call.path === '/api/households/invitations/redeem'
    ? new Promise<Response>(() => {}) : undefined;
  history.replaceState(null, '', '/household#invite=token-1');
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  const notice = document.querySelector<HTMLElement>('.notice')!;
  expect(notice).toBeEmptyDOMElement();
  // What the notice says at the moment it takes focus.
  const said: string[] = [];
  const focus = notice.focus.bind(notice);
  vi.spyOn(notice, 'focus').mockImplementation(() => {
    said.push(notice.textContent!);
    focus();
  });
  await user.click(screen.getByRole('button', { name: button }));
  expect(said).toEqual([text]);
  expect(notice).toHaveFocus();
});

test('MF-08: retrying the roster moves focus to the members heading, which stays when the read ends', async () => {
  const server = serve();
  let finish!: (response: Response) => void;
  let reads = 0;
  server.handle = (call) => {
    if (call.path !== '/api/households/home/members') return undefined;
    reads++;
    if (reads === 1) return empty(500);
    return new Promise<Response>((resolve) => { finish = resolve; });
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await section('成員');
  await user.click(await within(members).findByRole('button', { name: '重新載入成員' }));
  const heading = screen.getByRole('heading', { name: '成員' });
  expect(heading).toHaveFocus();
  expect(within(members).getByRole('status')).toHaveTextContent('正在載入家庭成員…');
  await act(async () => finish(json(server.members.home)));
  expect(await within(members).findByText('kazu@example.com')).toBeInTheDocument();
  expect(heading).toHaveFocus();
});

// ── MF-09 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test('MF-09: after a server failure, fixing a field error clears its message and description but keeps the retry', async () => {
  const server = serve();
  server.handle = (call) => call.method === 'PUT' ? empty(500) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  const field = screen.getByLabelText('家庭名稱');
  await user.type(field, '!');
  await user.click(screen.getByRole('button', { name: '儲存' }));
  expect(await screen.findByText('無法儲存家庭名稱，請再試一次。')).toBeInTheDocument();
  // Typing keeps the server's failure: the value is still unsaved.
  await user.type(field, '?');
  expect(screen.getByText('無法儲存家庭名稱，請再試一次。')).toBeInTheDocument();
  expect(field).not.toHaveAttribute('aria-invalid');

  await user.clear(field);
  await user.click(screen.getByRole('button', { name: '重試' }));
  const error = screen.getByRole('alert');
  expect(error).toHaveTextContent('請輸入家庭名稱（1–100 字）。');
  expect(field).toHaveAttribute('aria-invalid', 'true');
  expect(field.getAttribute('aria-describedby')).toContain(error.id);

  await user.type(field, '新家');
  expect(screen.queryByText('請輸入家庭名稱（1–100 字）。')).toBeNull();
  expect(screen.queryByText('無法儲存家庭名稱，請再試一次。')).toBeNull();
  expect(field).not.toHaveAttribute('aria-invalid');
  expect(field.getAttribute('aria-describedby')).not.toContain(error.id);
  expect(screen.getByRole('button', { name: '重試' })).toBeEnabled();
  expect(sent(server, 'PUT', '/api/households/home')).toHaveLength(1);
});

test('MF-09: a 400 marks the field, and editing it clears the mark and the message', async () => {
  const server = serve();
  server.handle = (call) => call.method === 'PUT' ? empty(400) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '編輯角色標籤' }));
  const field = screen.getByLabelText('我的角色標籤');
  await user.type(field, '媽');
  await user.click(screen.getByRole('button', { name: '儲存' }));
  expect(await screen.findByText('請檢查輸入內容後再試一次。')).toBeInTheDocument();
  expect(field).toHaveAttribute('aria-invalid', 'true');
  await user.type(field, '媽');
  expect(screen.queryByText('請檢查輸入內容後再試一次。')).toBeNull();
  expect(field).not.toHaveAttribute('aria-invalid');
});

// ── Codex review round 16 ──────────────────────────────────────────────────────────────────────────────────────────

const pendingInvite = { id: 'p1', email: 'kazu@example.com', expiresAt: '2030-01-08T08:00:00Z' };
const reviewGrant = { grantId: 'g1', clientId: 'client-1234567', clientName: 'Claude', scopes: [], createdAt: '2026-12-01T00:00:00Z', lastUsedAt: null, expiresAt: '' };
const reviewToken = { id: 't1', name: 'Bot', tokenPrefix: 'fd_mcp_1', createdAt: '2026-12-01T00:00:00Z', lastUsedAt: null };

test('R16: reading pending invitations holds no page lock: a list that never answers leaves switching, saving, signing out and other writes free', async () => {
  const server = serve();
  server.handle = (call) => call.method === 'GET' && call.path === '/api/households/home/invitations' ? hang(call.init) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  const invites = await section('邀請家人');
  await user.click(within(invites).getByRole('button', { name: '管理家庭邀請' }));
  // Only this card waits for its own read.
  expect(within(invites).getByRole('button', { name: '管理家庭邀請' })).toBeDisabled();
  for (const name of ['登出', '刪除個人帳號', '編輯個人資料', '編輯家庭名稱', '產生 LINE 綁定指令']) {
    expect(screen.getByRole('button', { name })).toBeEnabled();
  }
  expect(screen.getByLabelText('目前家庭')).toBeEnabled();
  await user.click(screen.getByRole('button', { name: '產生 LINE 綁定指令' }));
  expect(await screen.findByLabelText('LINE 綁定指令')).toHaveValue('綁定 code');
  // Switching households drops the card with its read; the other household's card starts clean.
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  expect(await screen.findByRole('button', { name: '退出家庭' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '登出' })).toBeEnabled();
});

test('R16: the invitation card runs one request at a time: a write reached while its read is still out is not sent', async () => {
  const server = serve();
  let finish!: (response: Response) => void;
  let reads = 0;
  server.handle = (call) => call.method === 'GET' && call.path === '/api/households/home/invitations' && ++reads === 2
    ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  const email = await openInvitations(user);
  await user.type(email, 'mom@example.com');
  const reload = screen.getByRole('button', { name: '重新載入待處理邀請' });
  const invite = screen.getByRole('button', { name: '建立邀請' });
  // Both reached in the same render: the read starts, the write waits for it.
  act(() => {
    reload.click();
    invite.click();
  });
  expect(sent(server, 'GET', '/api/households/home/invitations')).toHaveLength(2);
  expect(sent(server, 'POST', '/api/households/home/invitations')).toHaveLength(0);
  expect(invite).toBeDisabled();
  expect(screen.getByRole('button', { name: '登出' })).toBeEnabled();
  await act(async () => finish(json([])));
  expect(invite).toBeEnabled();
  expect(email).toHaveValue('mom@example.com');
  await user.click(invite);
  expect(await screen.findByLabelText('邀請連結')).toBeInTheDocument();
});

test('R16: while joining holds the page after its discard was agreed, the invitation e-mail and token name take no new input', async () => {
  const server = serve();
  let finish!: (response: Response) => void;
  server.handle = (call) => call.path === '/api/households/invitations/redeem'
    ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  history.replaceState(null, '', '/household#invite=token-1');
  const confirm = confirmAnswer(true);
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  const email = await openInvitations(user);
  await user.type(email, 'mom@example.com');
  await user.click(screen.getByRole('button', { name: '接受家庭邀請' }));
  expect(confirm).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(sent(server, 'POST', '/api/households/invitations/redeem')).toHaveLength(1));
  const token = screen.getByPlaceholderText('例如 Grok Bot');
  expect(email).toHaveAttribute('readonly');
  expect(token).toHaveAttribute('readonly');
  await user.type(email, 'dad@example.com');
  await user.type(token, 'Bot');
  expect(email).toHaveValue('');
  expect(token).toHaveValue('');
  expect(unload()).toBe(false);
  await act(async () => finish(json(server.households[1], 201)));
  expect(await screen.findByText(/已加入/)).toBeInTheDocument();
});

test('R16: another card\'s write keeps the e-mail and the token name read-only until it ends', async () => {
  const server = serve();
  let finish!: (response: Response) => void;
  server.handle = (call) => call.path === '/api/households/home/line-binding'
    ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  const email = await openInvitations(user);
  const token = screen.getByPlaceholderText('例如 Grok Bot');
  expect(email).not.toHaveAttribute('readonly');
  expect(token).not.toHaveAttribute('readonly');
  await user.click(screen.getByRole('button', { name: '產生 LINE 綁定指令' }));
  expect(email).toHaveAttribute('readonly');
  expect(token).toHaveAttribute('readonly');
  await act(async () => finish(json({ command: '綁定 code' })));
  expect(email).not.toHaveAttribute('readonly');
  expect(token).not.toHaveAttribute('readonly');
  await user.type(email, 'mom@example.com');
  expect(email).toHaveValue('mom@example.com');
});

test('R16: unresolved permissions are kept per household: another household found unresolved does not trust this one again', async () => {
  const server = serve();
  server.households[1].role = 'owner';
  server.members.cottage = [ownRow('owner'), kazu];
  let refuse = true;
  let finishHome: ((response: Response) => void) | undefined;
  let holdHome = false;
  server.handle = (call) => {
    const roster = /^\/api\/households\/(home|cottage)\/members$/.exec(call.path);
    if (!roster || call.method !== 'GET') return undefined;
    if (roster[1] === 'home' && holdHome) return new Promise<Response>((resolve) => { finishHome = resolve; });
    return refuse ? empty(403) : undefined;
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await screen.findByRole('button', { name: '重新驗證權限' });
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  // The other household's roster keeps contradicting too: checked once, then left unresolved.
  await waitFor(() => expect(sent(server, 'GET', '/api/households')).toHaveLength(3));
  expect(await screen.findByRole('button', { name: '重新驗證權限' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();

  // Back to the first household, before any roster of it agrees: its owner controls stay away.
  holdHome = true;
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'home');
  await waitFor(() => expect(finishHome).toBeDefined());
  expect(screen.getByLabelText('目前家庭')).toHaveValue('home');
  expect(screen.getByRole('button', { name: '重新驗證權限' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
  expect(screen.queryByRole('heading', { name: '邀請家人' })).toBeNull();

  // A roster of it that agrees trusts only it again; the other household stays unresolved.
  refuse = false;
  await act(async () => finishHome!(json(server.members.home)));
  expect(await screen.findByRole('button', { name: '編輯家庭名稱' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '重新驗證權限' })).toBeNull();
  holdHome = false;
  let finishCottage!: (response: Response) => void;
  server.handle = (call) => call.path === '/api/households/cottage/members'
    ? new Promise<Response>((resolve) => { finishCottage = resolve; }) : undefined;
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  expect(await screen.findByRole('button', { name: '重新驗證權限' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
  await act(async () => finishCottage(json(server.members.cottage)));
  expect(await screen.findByRole('button', { name: '編輯家庭名稱' })).toBeInTheDocument();
});

test.each([
  ['an invitation', 'DELETE /api/households/home/invitations/p1', 204],
  ['an OAuth grant', 'DELETE /api/households/home/oauth-grants/g1', 204],
  ['an OAuth grant gone meanwhile', 'DELETE /api/households/home/oauth-grants/g1', 404],
  ['an MCP token', 'DELETE /api/households/home/mcp-tokens/t1', 204],
] as const)('R16: revoking %s keeps the page\'s lock after leaving the household page, until it is answered', async (what, request, status) => {
  const server = serve();
  let finish!: (response: Response) => void;
  server.handle = (call) => {
    if (`${call.method} ${call.path}` === request) return new Promise<Response>((resolve) => { finish = resolve; });
    if (call.method !== 'GET') return undefined;
    if (call.path === '/api/households/home/invitations') return json([pendingInvite]);
    if (call.path === '/api/households/home/oauth-grants') return json([reviewGrant]);
    if (call.path === '/api/households/home/mcp-tokens') return json([reviewToken]);
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  if (what === 'an invitation') {
    await openInvitations(user);
    await user.click(screen.getByRole('button', { name: '撤銷邀請' }));
  } else {
    await user.click(await screen.findByRole('button', { name: what === 'an MCP token' ? /撤銷「Bot」的 Token/ : /撤銷「Claude」的授權/ }));
    await user.click(screen.getByRole('button', { name: '確認撤銷' }));
  }
  await waitFor(() => expect(server.calls.filter((call) => `${call.method} ${call.path}` === request)).toHaveLength(1));
  const events = countEvents();
  // Nothing typed: leaving for another tab is allowed, and the cards go while the revocation is still out.
  await user.click(screen.getByRole('link', { name: '庫存' }));
  expect(location.pathname).toBe('/inventory');
  await user.click(screen.getByRole('link', { name: '家庭' }));
  await ready();
  for (const name of ['登出', '編輯家庭名稱', '產生 LINE 綁定指令']) expect(screen.getByRole('button', { name })).toBeDisabled();
  expect(screen.getByLabelText('目前家庭')).toBeDisabled();

  const revoke = what === 'an MCP token' ? /撤銷「Bot」的 Token/ : /撤銷「Claude」的授權/;
  if (what === 'an invitation') {
    expect(screen.getByRole('button', { name: '管理家庭邀請' })).toBeDisabled();
  } else {
    expect(await screen.findByRole('button', { name: revoke })).toBeInTheDocument();
  }
  const list = request.slice(7, request.lastIndexOf('/'));
  server.handle = (call) => call.path === list ? json([]) : undefined;
  await act(async () => finish(empty(status)));
  await waitFor(() => expect(screen.getByRole('button', { name: '登出' })).toBeEnabled());
  expect(screen.getByRole('button', { name: '產生 LINE 綁定指令' })).toBeEnabled();
  expect(screen.getByLabelText('目前家庭')).toBeEnabled();
  if (what === 'an invitation') {
    await openInvitations(user);
    expect(screen.getByText('目前沒有待處理的邀請。')).toBeInTheDocument();
  } else {
    expect(sent(server, 'GET', list)).toHaveLength(3);
    await waitFor(() => expect(screen.queryByRole('button', { name: revoke })).toBeNull());
  }
  expect(events).toEqual({ unauthorized: 0, networkError: 0 });
});

test.each(['編輯家庭名稱', '建立新家庭'])('R19: declining discard during %s focuses the most recent affected draft only', async (action) => {
  serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  const email = await openInvitations(user);
  await user.click(screen.getByRole('button', { name: action }));
  const name = screen.getByLabelText('家庭名稱');
  const initial = (name as HTMLInputElement).value;
  await user.type(name, '!');
  await user.type(email, 'mom@example.com');
  const confirm = confirmAnswer(false, false, false);
  await user.click(screen.getByRole('button', { name: '編輯個人資料' }));
  expect(name).toHaveFocus();
  expect(name).toHaveValue(initial + '!');
  await user.click(screen.getByRole('link', { name: '庫存' }));
  expect(email).toHaveFocus();
  await user.clear(name);
  if (initial) await user.type(name, initial);
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  expect(email).toHaveFocus();
  expect(confirm).toHaveBeenCalledTimes(3);
});

test.each(['loading', 'edited', 'unreadable'])('R19: a late 201 refreshes metadata when the new token card is %s', async (state) => {
  const server = serve();
  let finish!: (response: Response) => void;
  server.handle = (call) => call.method === 'POST' && call.path.endsWith('/mcp-tokens')
    ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.type(screen.getByPlaceholderText('例如 Grok Bot'), 'Bot');
  await user.click(screen.getByRole('button', { name: '產生 Token' }));
  await user.click(screen.getByRole('link', { name: '庫存' }));
  let oldRead: AbortSignal | undefined;
  if (state === 'loading') server.handle = (call) => {
    if (call.path.endsWith('/mcp-tokens')) {
      oldRead = call.init!.signal!;
      return hang(call.init);
    }
  };
  await user.click(screen.getByRole('link', { name: '家庭' }));
  await ready();
  const draft = screen.getByPlaceholderText('例如 Grok Bot');
  if (state === 'edited') await user.type(draft, 'New');
  server.handle = (call) => call.path.endsWith('/mcp-tokens') ? json([reviewToken]) : undefined;
  await act(async () => finish(state === 'unreadable' ? empty(201) : json({ ...reviewToken, token: 'secret' }, 201)));
  expect(await screen.findByRole('button', { name: /撤銷「Bot」的 Token/ })).toBeInTheDocument();
  if (state === 'edited') expect(draft).toHaveValue('New');
  if (state === 'loading') expect(oldRead!.aborted).toBe(true);
  expect(screen.queryByText('secret')).toBeNull();
});

test.each(['編輯家庭名稱', '編輯個人資料', '編輯角色標籤'])('R20: leaving during LINE generation closes a clean %s editor', async (name) => {
  const server = serve();
  let finish!: (response: Response) => void;
  server.handle = (call) => call.path.endsWith('/line-binding')
    ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name }));
  await user.click(screen.getByRole('button', { name: '產生 LINE 綁定指令' }));
  await user.click(screen.getByRole('link', { name: '庫存' }));
  await user.click(screen.getByRole('link', { name: '家庭' }));
  await ready();
  await act(async () => finish(json({ command: '綁定 code' })));
  expect(screen.getByRole('button', { name })).toBeEnabled();
});

test('R20: leaving during a clean rename keeps the editor until its own save completes', async () => {
  const server = serve();
  let finish!: (response: Response) => void;
  server.handle = (call) => call.method === 'PUT' ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  await user.click(screen.getByRole('button', { name: '儲存' }));
  await user.click(screen.getByRole('link', { name: '庫存' }));
  await user.click(screen.getByRole('link', { name: '家庭' }));
  await ready();
  expect(screen.getByRole('button', { name: '儲存' })).toBeDisabled();
  await act(async () => finish(json(server.households[0])));
  expect(screen.getByRole('button', { name: '編輯家庭名稱' })).toBeEnabled();
});

// ── Round 22 ───────────────────────────────────────────────────────────────────────────────────────────────────────

test('R22: a reconnect whose household list is read but whose lists cannot reach the server shows the guide, not refused controls', async () => {
  const server = serve();
  let drop = false;
  server.handle = (call) => {
    if (drop && call.path === '/api/households/home/inventory') throw new TypeError('Failed to fetch');
    return undefined;
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  drop = true;
  act(() => { window.dispatchEvent(new Event('offline')); });
  act(() => { window.dispatchEvent(new Event('online')); });
  await waitFor(() => expect(sent(server, 'GET', '/api/households')).toHaveLength(2));
  // The household list was read, but the sync failed on the lists: the page stays closed behind the guide.
  expect(await screen.findByText('家庭設定需要網路連線')).toBeInTheDocument();
  await waitFor(() => expect(sent(server, 'GET', '/api/households/home/inventory')).toHaveLength(2));
  expect(screen.getByText('家庭設定需要網路連線')).toBeInTheDocument();
  expect(screen.queryByLabelText('目前家庭')).toBeNull();
  expect(screen.queryByRole('button', { name: '產生 LINE 綁定指令' })).toBeNull();

  // Retrying reads the household list again before the page and its writes come back.
  drop = false;
  await user.click(screen.getByRole('button', { name: '重試' }));
  await ready();
  expect(sent(server, 'GET', '/api/households')).toHaveLength(3);
  await user.click(screen.getByRole('button', { name: '產生 LINE 綁定指令' }));
  await waitFor(() => expect(sent(server, 'POST', '/api/households/home/line-binding')).toHaveLength(1));
});

const tokenRow = (id: number) => ({ id: String(id), name: 'Bot', tokenPrefix: `fd_mcp_${id}`, createdAt: '2026-01-01T00:00:00Z', lastUsedAt: null });
/** A token name refused with 409, after which the list reads full: the name stays a draft in a disabled field. */
async function fullTokenName(server: ReturnType<typeof serve>, user: ReturnType<typeof userEvent.setup>) {
  let full = false;
  server.handle = (call) => {
    if (call.path !== '/api/households/home/mcp-tokens') return undefined;
    if (call.method === 'POST') {
      full = true;
      return json({ error: 'token_limit_reached' }, 409);
    }
    return full ? json(Array.from({ length: 10 }, (_, i) => tokenRow(i))) : undefined;
  };
  const field = await screen.findByPlaceholderText('例如 Grok Bot');
  await user.type(field, 'Bot');
  await user.click(screen.getByRole('button', { name: '產生 Token' }));
  expect(await screen.findByText('10／10 把・已達上限')).toBeInTheDocument();
  expect(field).toBeDisabled();
  expect(field).toHaveValue('Bot');
  return field;
}

test('R22: declining discard skips a token name disabled at the limit and focuses the next affected draft', async () => {
  const server = serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  const email = await openInvitations(user);
  await user.type(email, 'mom@example.com');
  const token = await fullTokenName(server, user);
  const confirm = confirmAnswer(false, false);
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  expect(screen.getByLabelText('目前家庭')).toHaveValue('home');
  expect(email).toHaveFocus();
  await user.click(screen.getByRole('link', { name: '庫存' }));
  expect(location.pathname).toBe('/household');
  expect(email).toHaveFocus();
  expect(token).toHaveValue('Bot');
  expect(confirm).toHaveBeenCalledTimes(2);
});

test('R22: declining discard when the only affected draft is disabled focuses the heading of its card', async () => {
  const server = serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  const token = await fullTokenName(server, user);
  const confirm = confirmAnswer(false, false);
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  const heading = screen.getByRole('heading', { name: 'AI Agent 連線（MCP Token）' });
  expect(heading).toHaveFocus();
  await user.click(screen.getByRole('link', { name: '庫存' }));
  expect(location.pathname).toBe('/household');
  expect(heading).toHaveFocus();
  expect(token).toHaveValue('Bot');
  expect(confirm).toHaveBeenCalledTimes(2);
});

test('R22: declining a switch while a token is generated focuses the heading of the rename editor it disabled', async () => {
  serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  const name = screen.getByLabelText('家庭名稱');
  await user.type(name, '!');
  await user.type(await screen.findByPlaceholderText('例如 Grok Bot'), 'Bot');
  await user.click(screen.getByRole('button', { name: '產生 Token' }));
  expect(name).toBeDisabled();
  const confirm = confirmAnswer(false);
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(screen.getByLabelText('目前家庭')).toHaveValue('home');
  expect(screen.getByRole('heading', { name: '目前家庭' })).toHaveFocus();
  expect(name).toHaveValue('木村家的冰箱!');
});

test('R23: a household section that cannot reach the server while the lists still sync ends that reconnect offline, and the guide reads the household list again', async () => {
  const server = serve();
  let reconnecting = false;
  let release!: () => void;
  const lists = new Promise<void>((resolve) => { release = resolve; });
  server.handle = (call) => {
    if (!reconnecting) return undefined;
    // The household list answers, the remounted roster cannot reach the server, and the lists answer only afterwards.
    if (call.path === '/api/households/home/members') throw new TypeError('Failed to fetch');
    if (/\/(inventory|shopping)$/.test(call.path)) return lists.then(() => json([]));
    return undefined;
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  reconnecting = true;
  act(() => { window.dispatchEvent(new Event('offline')); });
  act(() => { window.dispatchEvent(new Event('online')); });
  await waitFor(() => expect(sent(server, 'GET', '/api/households/home/members')).toHaveLength(2));
  expect(await screen.findByText('家庭設定需要網路連線')).toBeInTheDocument();
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);

  // Both lists then sync: the reconnect missed the roster's failure, so it ends offline rather than done.
  await act(async () => release());
  await user.click(screen.getByRole('link', { name: '庫存' }));
  expect(await screen.findByText('離線模式')).toBeInTheDocument();
  expect(screen.queryByText('已更新至最新資料')).toBeNull();
  await user.click(screen.getByRole('link', { name: '家庭' }));
  expect(screen.getByText('家庭設定需要網路連線')).toBeInTheDocument();
  expect(screen.queryByLabelText('目前家庭')).toBeNull();
  expect(screen.queryByRole('button', { name: '產生 LINE 綁定指令' })).toBeNull();

  // The guide's retry is a real reconnect: it reads the household list again before the page and its writes come back.
  reconnecting = false;
  await user.click(screen.getByRole('button', { name: '重試' }));
  await ready();
  expect(sent(server, 'GET', '/api/households')).toHaveLength(3);
  await user.click(screen.getByRole('button', { name: '產生 LINE 綁定指令' }));
  await waitFor(() => expect(sent(server, 'POST', '/api/households/home/line-binding')).toHaveLength(1));
});

// ── Round 24 ───────────────────────────────────────────────────────────────────────────────────────────────────────

test('R24: unresolved permissions outlast the household page remounted by a claim, and go with signing out', async () => {
  const server = serve();
  server.session.canClaimLegacy = true;
  let refuse = true;
  let holdHome = false;
  let finishHome: ((response: Response) => void) | undefined;
  server.handle = (call) => {
    if (`${call.method} ${call.path}` === 'POST /api/auth/google') return json(server.session);
    if (`${call.method} ${call.path}` !== 'GET /api/households/home/members') return undefined;
    if (holdHome) return new Promise<Response>((resolve) => { finishHome = resolve; });
    return refuse ? empty(403) : undefined;
  };
  let credential!: (answer: { credential: string }) => void;
  vi.stubGlobal('google', { accounts: { id: {
    initialize: ({ callback }: { callback: typeof credential }) => { credential = callback; },
    renderButton: () => {},
  } } });
  const user = userEvent.setup();
  render(<AuthApp />);
  await screen.findByRole('button', { name: '重新驗證權限' });
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();

  // Claiming remounts the household page; before a roster of home agrees, its owner controls stay away.
  holdHome = true;
  await user.click(screen.getByRole('button', { name: '認領舊家庭' }));
  expect(await screen.findByText('已認領舊家庭。')).toBeInTheDocument();
  await waitFor(() => expect(finishHome).toBeDefined());
  expect(screen.getByLabelText('目前家庭')).toHaveValue('home');
  expect(screen.getByRole('button', { name: '重新驗證權限' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
  expect(screen.queryByRole('heading', { name: '邀請家人' })).toBeNull();

  // Signing out drops them: signed in again, the household list's role stands until a roster says otherwise.
  finishHome = undefined;
  await user.click(screen.getByRole('button', { name: '登出' }));
  await waitFor(() => expect(credential).toBeDefined());
  refuse = false;
  await act(async () => credential({ credential: 'google-token' }));
  expect(await screen.findByRole('button', { name: '編輯家庭名稱' })).toBeInTheDocument();
  await waitFor(() => expect(finishHome).toBeDefined());
  expect(screen.queryByRole('button', { name: '重新驗證權限' })).toBeNull();
  await act(async () => finishHome!(json(server.members.home)));
  expect(screen.getByRole('button', { name: '編輯家庭名稱' })).toBeInTheDocument();
});

test('R24: a LINE command being generated keeps the page\'s lock after its section is gone, until its POST is answered', async () => {
  const server = serve();
  let finish!: (response: Response) => void;
  server.handle = (call) => call.path === '/api/households/home/line-binding'
    ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '產生 LINE 綁定指令' }));
  // Switching households waits: the POST is not aborted, so it is not cut short like an MCP token.
  expect(screen.getByLabelText('目前家庭')).toBeDisabled();

  // Going offline unmounts the section; back online, the page still waits for that POST.
  act(() => { window.dispatchEvent(new Event('offline')); });
  expect(screen.queryByRole('button', { name: '產生 LINE 綁定指令' })).toBeNull();
  act(() => { window.dispatchEvent(new Event('online')); });
  const line = await screen.findByRole('button', { name: '產生 LINE 綁定指令' });
  expect(line).toBeDisabled();
  expect(screen.getByLabelText('目前家庭')).toBeDisabled();
  fireEvent.click(line);
  expect(sent(server, 'POST', '/api/households/home/line-binding')).toHaveLength(1);

  await act(async () => finish(json({ command: '綁定 code' })));
  expect(line).toBeEnabled();
  expect(screen.getByLabelText('目前家庭')).toBeEnabled();
  // The answer landed after its section went: no command shows in the remounted one.
  expect(screen.queryByLabelText('LINE 綁定指令')).toBeNull();
});

// ── Codex review round 25 ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * The open household's roster answers 403 to its first read (so permissions are checked again) and holds the read
 * that follows the check until `finish` answers it.
 */
function refuseThenHold(server: ReturnType<typeof serve>, id: string) {
  const held: { finish?: (response: Response) => void } = {};
  let reads = 0;
  server.handle = (call) => {
    if (call.method !== 'GET' || call.path !== `/api/households/${id}/members`) return undefined;
    if (++reads === 1) return empty(403);
    return new Promise<Response>((resolve) => { held.finish = resolve; });
  };
  return held;
}
/** Lets every pending answer and its continuations run without React rendering in between. */
const settleQuietly = () => new Promise((resolve) => setTimeout(resolve, 0));

test.each([
  ['刪除家庭', 'owner', 'DELETE /api/households/home?confirm=true'],
  ['退出家庭', 'member', 'DELETE /api/households/home/members/me'],
])('R25: %s confirmed while the roster is read again is put away once its second 403 leaves permissions unresolved', async (action, role, write) => {
  const server = serve();
  server.households[0].role = role;
  server.members.home = role === 'owner' ? [ownRow('owner'), kazu] : [ownRow('member'), { ...kazu, role: 'owner' }];
  const held = refuseThenHold(server, 'home');
  const user = userEvent.setup();
  render(<AuthApp />);
  // Checked once: the household list is read again, and the roster read that follows it is still on the way.
  await waitFor(() => expect(held.finish).toBeDefined());
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  const members = await section('成員');
  await user.click(within(members).getByRole('button', { name: action }));
  expect(within(members).getByRole('button', { name: '確認' + action })).toBeInTheDocument();

  await act(async () => held.finish!(empty(403)));
  expect(await screen.findByRole('button', { name: '重新驗證權限' })).toBeInTheDocument();
  expect(within(members).queryByRole('button', { name: '確認' + action })).toBeNull();
  expect(within(members).queryByRole('button', { name: action })).toBeNull();
  const [method, path] = write.split(' ');
  expect(sent(server, method, path)).toHaveLength(0);

  // Checked again and agreed: the control is offered anew, but nothing pending comes back with it.
  server.handle = undefined;
  await user.click(screen.getByRole('button', { name: '重新驗證權限' }));
  expect(await within(await section('成員')).findByRole('button', { name: action })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '確認' + action })).toBeNull();
  expect(sent(server, method, path)).toHaveLength(0);
});

test('R25: a deletion confirmed in the moment its roster leaves permissions unresolved is not sent', async () => {
  const server = serve();
  const held = refuseThenHold(server, 'home');
  const user = userEvent.setup();
  render(<AuthApp />);
  await waitFor(() => expect(held.finish).toBeDefined());
  const members = await section('成員');
  await user.click(within(members).getByRole('button', { name: '刪除家庭' }));
  const confirm = within(members).getByRole('button', { name: '確認刪除家庭' });
  await act(async () => {
    held.finish!(empty(403));
    await settleQuietly();
    // The refusal has been handled, but the page has not been drawn again: the confirmation drawn before is clicked.
    confirm.click();
  });
  expect(sent(server, 'DELETE', '/api/households/home?confirm=true')).toHaveLength(0);
  expect(screen.getByRole('button', { name: '重新驗證權限' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '確認刪除家庭' })).toBeNull();
});

test('R25: a household name submitted in the moment its roster has permissions checked again is not sent', async () => {
  const server = serve();
  const held = refuseThenHold(server, 'home');
  const user = userEvent.setup();
  render(<AuthApp />);
  await waitFor(() => expect(held.finish).toBeDefined());
  await user.click(await screen.findByRole('button', { name: '編輯家庭名稱' }));
  const field = screen.getByLabelText('家庭名稱');
  await user.clear(field);
  await user.type(field, '新的名字');
  const form = field.closest('form')!;
  await act(async () => {
    held.finish!(empty(403));
    await settleQuietly();
    // The refusal has been handled, but the editor drawn before is still there: its save is submitted.
    form.requestSubmit();
  });
  expect(sent(server, 'PUT', '/api/households/home')).toHaveLength(0);
  expect(screen.queryByLabelText('家庭名稱')).toBeNull();
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toBeInTheDocument();
});

// ── Codex review round 26 ──────────────────────────────────────────────────────────────────────────────────────────

/** The cottage's roster answers 403 to its first read and agrees after that: one check settles it. */
function refuseCottageOnce(server: ReturnType<typeof serve>, before?: (call: Call) => Response | Promise<Response> | undefined) {
  let reads = 0;
  server.handle = (call) => {
    if (call.method === 'GET' && call.path === '/api/households/cottage/members' && ++reads === 1) return empty(403);
    return before?.(call);
  };
}
/** The cottage is open and trusted: its first contradiction read the household list again, and its roster agreed. */
async function cottageChecked(server: ReturnType<typeof serve>, reads: number) {
  // Queried from the page each time: the members section goes while the household list is read again.
  await waitFor(() => expect(sent(server, 'GET', '/api/households/cottage/members')).toHaveLength(2));
  expect(await screen.findByRole('button', { name: '退出家庭' })).toBeInTheDocument();
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  expect(screen.getByLabelText('目前家庭')).toHaveValue('cottage');
  expect(sent(server, 'GET', '/api/households')).toHaveLength(reads);
  expect(screen.queryByRole('button', { name: '重新驗證權限' })).toBeNull();
}

test('R26: a household opened by itself once the one checked is no longer listed has its own contradiction checked', async () => {
  const server = serve();
  // The home roster refuses, and the household list read again no longer has the home: the cottage opens by itself.
  refuseCottageOnce(server, (call) => {
    if (call.method !== 'GET' || call.path !== '/api/households/home/members') return undefined;
    server.households = server.households.filter((household) => household.id !== 'home');
    return empty(403);
  });
  render(<AuthApp />);
  await cottageChecked(server, 3);
  expect(screen.queryByRole('option', { name: /木村家的冰箱/ })).toBeNull();
});

test.each([
  ['刪除家庭', 'owner', 'DELETE /api/households/home?confirm=true'],
  ['退出家庭', 'member', 'DELETE /api/households/home/members/me'],
])('R26: the household opened after %s while its check was unsettled has its own contradiction checked', async (action, role, write) => {
  const server = serve();
  server.households[0].role = role;
  server.members.home = role === 'owner' ? [ownRow('owner'), kazu] : [ownRow('member'), { ...kazu, role: 'owner' }];
  const [method, path] = write.split(' ');
  // The home was checked once and its roster read that follows is still on the way when the family leaves it.
  let homeReads = 0;
  refuseCottageOnce(server, (call) => {
    if (call.method === method && call.path === path) {
      server.households = server.households.filter((household) => household.id !== 'home');
      return empty(204);
    }
    if (call.method !== 'GET' || call.path !== '/api/households/home/members') return undefined;
    return ++homeReads === 1 ? empty(403) : hang(call.init);
  });
  const user = userEvent.setup();
  render(<AuthApp />);
  await waitFor(() => expect(homeReads).toBe(2));
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  const members = await section('成員');
  await user.click(within(members).getByRole('button', { name: action }));
  await user.click(within(members).getByRole('button', { name: '確認' + action }));
  await cottageChecked(server, 3);
  expect(sent(server, method, path)).toHaveLength(1);
});

test('R26: a household created while another stays unresolved has its own contradiction checked', async () => {
  const server = serve();
  let reads = 0;
  server.handle = (call) => {
    if (call.method !== 'GET') return undefined;
    if (call.path === '/api/households/home/members') return empty(403);
    return call.path === '/api/households/new/members' && ++reads === 1 ? empty(403) : undefined;
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await screen.findByRole('button', { name: '重新驗證權限' });
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  await user.click(screen.getByRole('button', { name: '建立新家庭' }));
  await user.type(screen.getByLabelText('家庭名稱'), '新家');
  await user.click(screen.getByRole('button', { name: '建立家庭' }));
  expect(await within(await section('成員')).findByRole('button', { name: '刪除家庭' })).toBeInTheDocument();
  expect(screen.getByLabelText('目前家庭')).toHaveValue('new');
  expect(sent(server, 'GET', '/api/households')).toHaveLength(3);
  expect(sent(server, 'GET', '/api/households/new/members')).toHaveLength(2);
  expect(screen.getByRole('button', { name: '編輯家庭名稱' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '重新驗證權限' })).toBeNull();
});

test('R26: a household switched to while another stays unresolved has its own contradiction checked', async () => {
  const server = serve();
  refuseCottageOnce(server, (call) => call.method === 'GET' && call.path === '/api/households/home/members' ? empty(403) : undefined);
  const user = userEvent.setup();
  render(<AuthApp />);
  await screen.findByRole('button', { name: '重新驗證權限' });
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  await cottageChecked(server, 3);
});
