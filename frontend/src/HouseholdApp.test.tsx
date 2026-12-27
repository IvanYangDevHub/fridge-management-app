// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import AuthApp from './AuthApp';
import { UNAUTHORIZED_EVENT } from './network';

const phaseTwo = { mode: 'phase-two', googleClientId: 'test-google-client' };
const session = { userId: 'alice', email: 'alice@gmail.com', canClaimLegacy: false };
const home = { id: 'home', name: '台中家', role: 'owner' };
const cottage = { id: 'cottage', name: '台北家', role: 'member' };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

beforeEach(() => history.replaceState(null, '', '/household'));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});
const openTab = (name: string) => userEvent.click(screen.getByRole('link', { name }));

test.each(['resolve', 'reject'])('switching households ignores a request that later %ss', async (outcome) => {
  let finishHome!: (response: Response) => void;
  let failHome!: (error: Error) => void;
  const oldInventory = new Promise<Response>((resolve, reject) => { finishHome = resolve; failHome = reject; });
  let homeReads = 0;
  const fetcher = vi.fn((path: string) => {
    switch (path) {
      case '/api/auth/config': return Promise.resolve(json(phaseTwo));
      case '/api/auth/session': return Promise.resolve(json(session));
      case '/api/households': return Promise.resolve(json([home, cottage]));
      case '/api/households/home/inventory':
        return homeReads++ === 0 ? oldInventory : Promise.resolve(json([{ id: 'old', name: '台中庫存' }]));
      case '/api/households/home/shopping': return Promise.resolve(json([{ id: 'old', name: '台中採買', completed: false }]));
      case '/api/households/cottage/inventory': return Promise.resolve(json([{ id: 'new', name: '台北庫存' }]));
      case '/api/households/cottage/shopping': return Promise.resolve(json([{ id: 'new', name: '台北採買', completed: false }]));
      default: throw new Error(path);
    }
  });
  vi.stubGlobal('fetch', fetcher);
  render(<AuthApp />);
  const select = await screen.findByLabelText('目前家庭');
  expect(select).toHaveValue(home.id);
  await userEvent.selectOptions(select, cottage.id);
  expect(screen.getByRole('link', { name: '台北家' })).toBeInTheDocument();
  await openTab('庫存');
  expect(await screen.findAllByText('台北庫存')).not.toHaveLength(0);
  await openTab('採買');
  expect(screen.getByText('台北採買')).toBeInTheDocument();

  await act(async () => {
    if (outcome === 'resolve') finishHome(json([{ id: 'old', name: '台中庫存' }]));
    else failHome(new Error('old request failed'));
  });
  expect(screen.queryByText('台中採買')).not.toBeInTheDocument();
  await openTab('庫存');
  expect(screen.queryByText('台中庫存')).not.toBeInTheDocument();
  await openTab('家庭');
  await userEvent.selectOptions(screen.getByLabelText('目前家庭'), home.id);
  await openTab('庫存');
  expect(screen.queryByText('台北庫存')).not.toBeInTheDocument();
  expect(await screen.findAllByText('台中庫存')).not.toHaveLength(0);
  await openTab('採買');
  expect(screen.queryByText('台北採買')).not.toBeInTheDocument();
  expect(screen.getByText('台中採買')).toBeInTheDocument();
});


test('creating a household selects it and opens its inventory and shopping lists', async () => {
  const fetcher = vi.fn((path: string, options?: RequestInit) => {
    switch (path) {
      case '/api/auth/config': return Promise.resolve(json(phaseTwo));
      case '/api/auth/session': return Promise.resolve(json(session));
      case '/api/households': return Promise.resolve(options?.method === 'POST' ? json(home, 201) : json([]));
      case '/api/households/home/inventory':
      case '/api/households/home/shopping': return Promise.resolve(json([]));
      default: throw new Error(path);
    }
  });
  vi.stubGlobal('fetch', fetcher);
  render(<AuthApp />);
  const name = await screen.findByLabelText('家庭名稱');
  const create = screen.getByRole('button', { name: '建立家庭' });
  expect(create).toBeDisabled();
  expect(screen.queryByLabelText('目前家庭')).not.toBeInTheDocument();
  await userEvent.type(name, '  台中家  ');
  await userEvent.click(create);
  expect(fetcher).toHaveBeenCalledWith('/api/households', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ name: '台中家' }),
  }));
  expect(await screen.findByLabelText('目前家庭')).toHaveValue(home.id);
  expect(screen.queryByLabelText('家庭名稱')).toBeNull();
  await openTab('庫存');
  expect(await screen.findByRole('heading', { name: '冰箱還是空的' })).toBeInTheDocument();
  await openTab('採買');
  expect(screen.getByRole('heading', { name: '採買清單' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '採買清單是空的' })).toBeInTheDocument();
});


test('failed household reads and creation can be retried safely', async () => {
  let getCount = 0;
  let postCount = 0;
  let finishCreate!: (response: Response) => void;
  const pendingCreate = new Promise<Response>((resolve) => { finishCreate = resolve; });
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    switch (path) {
      case '/api/auth/config': return json(phaseTwo);
      case '/api/auth/session': return json(session);
      case '/api/households':
        if (options?.method === 'POST') return postCount++ === 0 ? pendingCreate : json(home, 201);
        return getCount++ === 0 ? json({}, 503) : json([]);
      case '/api/households/home/oauth-grants':
      case '/api/households/home/mcp-tokens':
      case '/api/households/home/invitations':
      case '/api/households/home/inventory':
      case '/api/households/home/shopping': return json([]);
      case '/api/households/home/members': return json([{ ...session, role: 'owner', displayName: '小葵', avatarId: 'milk', roleLabel: null }]);
      default: throw new Error(path);
    }
  });
  vi.stubGlobal('fetch', fetcher);
  render(<AuthApp />);
  expect(await screen.findByRole('alert')).toHaveTextContent('無法載入家庭請確認網路連線後再試一次。');
  await userEvent.click(screen.getByRole('button', { name: '重試' }));
  await userEvent.type(await screen.findByLabelText('家庭名稱'), '台中家');
  const create = screen.getByRole('button', { name: '建立家庭' });
  await userEvent.click(create);
  expect(create).toBeDisabled();
  await act(async () => finishCreate(json({}, 503)));
  expect(await screen.findByRole('alert')).toHaveTextContent('無法建立家庭，請再試一次。');
  expect(screen.getByLabelText('家庭名稱')).toHaveValue('台中家');
  await userEvent.click(create);
  expect(await screen.findByLabelText('目前家庭')).toHaveValue(home.id);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test.each(['resolve', 'reject'])('the session ending ignores a household lookup that later %ss', async (outcome) => {
  let finishLookup!: (response: Response) => void;
  let failLookup!: (error: Error) => void;
  let signal!: AbortSignal;
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    switch (path) {
      case '/api/auth/config': return json(phaseTwo);
      case '/api/auth/session': return json(session);
      case '/api/auth/logout': return new Response(null, { status: 204 });
      case '/api/households':
        signal = options!.signal!;
        return new Promise<Response>((resolve, reject) => { finishLookup = resolve; failLookup = reject; });
      default: throw new Error(path);
    }
  });
  vi.stubGlobal('fetch', fetcher);
  render(<AuthApp />);
  expect(await screen.findByText('正在載入家庭…')).toBeInTheDocument();
  // The skeleton is committed before the app's effects run: the lookup being sent shows they have, so the app now
  // listens for the session ending.
  await waitFor(() => expect(fetcher).toHaveBeenCalledWith('/api/households', expect.anything()));
  // The account card (and its 登出) waits with the household list, so the session ends by itself here.
  expect(screen.queryByRole('button', { name: '登出' })).toBeNull();
  act(() => { window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)); });
  expect(await screen.findByRole('heading', { name: '登入' })).toBeInTheDocument();
  expect(signal.aborted).toBe(true);
  await act(async () => {
    if (outcome === 'resolve') finishLookup(json([home]));
    else failLookup(new Error('aborted'));
  });
  expect(screen.queryByLabelText('目前家庭')).not.toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('scoped inventory writes use the active household and report save failures', async () => {
  const counts = new Map<string, number>();
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (options?.method === 'PUT') {
      const current = counts.get(path) ?? 0;
      counts.set(path, current + 1);
      if (current === 0) return json({}, 503);
      if (path.endsWith('/item?id=food')) return json({ id: 'food', name: '牛奶', status: 'consumed', version: 2 });
      return new Response(null, { status: 204 });
    }
    switch (path) {
      case '/api/auth/config': return json(phaseTwo);
      case '/api/auth/session': return json(session);
      case '/api/households': return json([home]);
      case '/api/households/home/inventory':
        return json([{ id: 'food', name: '牛奶', expiresAt: '2000-01-01', status: 'active', category: 'dairy', version: 1 }]);
      case '/api/households/home/shopping':
        return json([{ id: 'shop', name: '米', completed: false }]);
      default: throw new Error(path);
    }
  });
  vi.stubGlobal('fetch', fetcher);
  history.replaceState(null, '', '/inventory');
  render(<AuthApp />);
  await screen.findByRole('button', { name: '用掉 牛奶' });
  await userEvent.click(screen.getByRole('button', { name: '用掉 牛奶' }));
  await userEvent.click(await screen.findByRole('button', { name: '全部用完' }));
  expect((await screen.findAllByText('沒有儲存成功，請再試一次。')).length).toBeGreaterThan(0);
  await userEvent.click(screen.getByRole('button', { name: '全部用完' }));
  expect(await screen.findByText('牛奶 已用完')).toBeInTheDocument();
  expect(fetcher).toHaveBeenCalledWith('/api/households/home/inventory/item?id=food', expect.objectContaining({
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: expect.stringContaining('"status":"consumed"'),
  }));


});

test('phase one still retries a rejected stored pairing code with the new code', async () => {
  sessionStorage.setItem('fresh-days-household-code', 'old-code');
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === '/api/auth/config') return json({ mode: 'phase-one' });
    const headers = new Headers(options?.headers);
    return headers.get('x-household-code') === 'old-code' ? json({}, 401) : json([]);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<AuthApp />);
  expect(await screen.findByText('配對碼不正確')).toBeInTheDocument();
  const input = screen.getByLabelText('家庭配對碼');
  await userEvent.clear(input);
  await userEvent.type(input, 'new-code');
  await userEvent.click(screen.getByRole('button', { name: '連線' }));
  expect(await screen.findByText('已連線到家庭冰箱')).toBeInTheDocument();
  expect(screen.queryByText('配對碼不正確')).toBeNull();
  expect(fetcher).toHaveBeenCalledWith('/api/inventory', expect.objectContaining({
    headers: { 'x-household-code': 'new-code' },
  }));
});

test.each(['switch', 'offline', 'logout', '401', 'pending'])('MCP card placement, permission reload and secret lifecycle on %s', async (action) => {
  let reads = 0;
  let finish!: (response: Response) => void;
  let signal!: AbortSignal;
  const created = {
    id: 'new', name: 'Bot', tokenPrefix: 'fd_mcp_1234', createdAt: '2026-12-21T01:02:03Z',
    lastUsedAt: null, token: 'fd_mcp_1234-test-only', mcpEndpoint: '/mcp',
  };
  vi.stubGlobal('fetch', vi.fn(async (path: string, options?: RequestInit) => {
    switch (path) {
      case '/api/auth/config': return json(phaseTwo);
      case '/api/auth/session': return json(session);
      case '/api/auth/logout': return new Response(null, { status: 204 });
      case '/api/households': return json([home, cottage]);
      case '/api/households/home/mcp-tokens':
        if (options?.method !== 'POST') return reads++ === 0 ? new Response(null, { status: 403 }) : json([]);
        signal = options.signal!;
        if (action === 'pending') return new Promise<Response>((resolve) => { finish = resolve; });
        return json(created, 201);
      case '/api/households/home/mcp-tokens/new': return new Response(null, { status: 401 });
      default: return json([]);
    }
  }));
  render(<AuthApp />);
  const checkOrder = () => {
    const titles = screen.getAllByRole('heading', { level: 2 }).map((node) => node.textContent);
    const index = titles.indexOf('LINE 到期提醒');
    expect(titles.slice(index, index + 4)).toEqual(['LINE 到期提醒', '已授權的 AI 應用程式', 'AI Agent 連線（MCP Token）', '帳號']);
  };
  await userEvent.click(await screen.findByRole('button', { name: '重新載入家庭清單' }));
  await screen.findByText(/尚未建立 API Token/);
  expect(reads).toBe(2);
  checkOrder();
  await userEvent.type(screen.getByPlaceholderText('例如 Grok Bot'), 'Bot');
  await userEvent.click(screen.getByRole('button', { name: '產生 Token' }));
  if (action !== 'pending') expect(await screen.findByLabelText('Token')).toHaveValue(created.token);
  if (action === 'switch' || action === 'pending') {
    await userEvent.selectOptions(screen.getByLabelText('目前家庭'), cottage.id);
    expect(signal.aborted).toBe(true);
    if (action === 'pending') await act(async () => finish(json(created, 201)));
    expect(await screen.findByText(/尚未建立 API Token/)).toHaveTextContent('台北家');
    checkOrder();
  } else if (action === 'offline') {
    act(() => { window.dispatchEvent(new Event('offline')); });
    expect(await screen.findByText('家庭設定需要網路連線')).toBeVisible();
  } else {
    if (action === 'logout') await userEvent.click(screen.getByRole('button', { name: '登出' }));
    else {
      await userEvent.click(screen.getByRole('button', { name: /撤銷「Bot」/ }));
      await userEvent.click(screen.getByRole('button', { name: '確認撤銷' }));
    }
    expect(await screen.findByRole('heading', { name: '登入' })).toBeVisible();
  }
  expect(document.body.innerHTML).not.toContain(created.token);
  expect(JSON.stringify([localStorage, sessionStorage])).not.toContain(created.token);
});
