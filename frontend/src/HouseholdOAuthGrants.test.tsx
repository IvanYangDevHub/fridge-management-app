// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import HouseholdOAuthGrants from './HouseholdOAuthGrants';
import { UNAUTHORIZED_EVENT } from './network';
import { getRole } from './test/roles';

const grant = { grantId: 'abcdefgh1', clientName: 'App', clientId: '12345678-a', createdAt: '2026-01-01T12:00:00Z',
  lastUsedAt: null, expiresAt: '2099-01-01T00:00:00Z', scopes: ['mcp'] };
const second = { ...grant, grantId: 'abcdefgh2', clientName: 'App\u202e', expiresAt: grant.createdAt, lastUsedAt: grant.createdAt };
const third = { ...grant, grantId: 'third', createdAt: '2025-01-01T00:00:00Z', expiresAt: null };
const json = (value: unknown) => Response.json(value);
const status = (code: number) => new Response(null, { status: code });
const button = (name: string) => getRole('button', { name });
const title = () => screen.getByRole('heading');
const initialList = (rows: unknown[]) => vi.fn().mockResolvedValueOnce(json(rows))
  .mockResolvedValueOnce(json({ userId: 'me' }));
const start = (fetcher: ReturnType<typeof vi.fn>, onForbidden = vi.fn()) => {
  vi.stubGlobal('fetch', fetcher);
  return render(<HouseholdOAuthGrants userId="me" householdId="home" householdName="家" onForbidden={onForbidden} />);
};
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test('distinguishes grants, orders them, locks confirmation and removes only the chosen grant', async () => {
  let finish!: (r: Response) => void;
  const fetcher = initialList([third, second, grant])
    .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; })).mockImplementation(() => status(204));
  start(fetcher);
  expect(screen.getByRole('status')).toHaveTextContent('正在載入');
  expect(screen.getByLabelText('MCP 連線網址')).toHaveValue(location.origin + '/mcp');
  const [first, next, last] = await screen.findAllByText('撤銷');
  expect(fetcher).toHaveBeenCalledWith('/api/households/home/oauth-grants', expect.objectContaining({ cache: 'no-store' }));
  expect(first).toHaveAccessibleName(/用戶端 12345678…，授權識別碼 abcdefgh1/);
  expect(next).toHaveAccessibleName(/abcdefgh2/);
  expect(last).toHaveAccessibleName(/用戶端 12345678…$/);
  expect(screen.getByText('已失效')).toBeVisible();
  expect(screen.getByText(/授權有效/)).toBeVisible();
  fireEvent.keyDown(first, { key: 'Enter' });
  fireEvent.keyDown(first, { key: 'Escape' });
  fireEvent.click(first);
  expect(button('取消')).toHaveFocus();
  expect(button('取消')).toHaveAccessibleDescription(/abcdefgh1/);
  fireEvent.keyDown(button('取消'), { key: 'Escape' });
  expect(first).toHaveFocus();
  fireEvent.click(first);
  fireEvent.click(button('確認撤銷'));
  fireEvent.click(button('撤銷中…'));
  fireEvent.click(next);
  fireEvent.click(button('取消'));
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(fetcher).toHaveBeenLastCalledWith('/api/households/home/oauth-grants/abcdefgh1', expect.objectContaining({ method: 'DELETE' }));
  await act(async () => finish(status(204)));
  expect(next).toHaveFocus();
  expect(screen.getAllByText('撤銷')).toHaveLength(2);
  expect(document.querySelector('.oauth-grant-status')).toHaveTextContent('已撤銷「App」');
  fireEvent.click(last);
  fireEvent.click(button('確認撤銷'));
  await screen.findByText('1 個');
  await waitFor(() => expect(next).toHaveFocus());
  fireEvent.click(next);
  fireEvent.click(button('確認撤銷'));
  await screen.findByText(/還沒有授權/);
  await waitFor(() => expect(title()).toHaveFocus());
  await waitFor(() => expect(document.querySelector('#oauth-grants-live')).toHaveTextContent('已撤銷「App」'));
});

test.each(['switched', 'expired', 'offline'])('withholds DELETE 404 confirmation when session is %s', async (scenario) => {
  const expired = vi.fn();
  window.addEventListener(UNAUTHORIZED_EVENT, expired);
  const fetcher = initialList([grant]).mockResolvedValueOnce(status(404));
  if (scenario === 'offline') fetcher.mockRejectedValueOnce(new TypeError('offline'));
  else fetcher.mockResolvedValueOnce(scenario === 'expired' ? status(401) : json({ userId: 'other' }));
  start(fetcher);
  const revoke = await screen.findByText('撤銷');
  fireEvent.click(revoke);
  await act(async () => { fireEvent.click(button('確認撤銷')); });
  window.removeEventListener(UNAUTHORIZED_EVENT, expired);
  expect(fetcher).toHaveBeenLastCalledWith('/api/auth/session', expect.objectContaining({ method: 'GET', cache: 'no-store' }));
  expect(revoke).toBeVisible();
  expect(screen.queryByText(/已失效或已被撤銷/)).toBeNull();
  if (scenario === 'offline') {
    expect(expired).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('無法撤銷授權');
    expect(button('確認撤銷')).toHaveFocus();
  } else expect(expired).toHaveBeenCalledOnce();
});

test.each(['missing', 'stay', 'copy', 'failed', 'failed-copy', 'failed-input', 'failed-body', 'failed-outside'])('404 refresh focus %s', async (scenario) => {
  let finish!: (r: Response) => void;
  start(initialList([grant, second]).mockResolvedValueOnce(status(404)).mockResolvedValueOnce(json({ userId: 'me' }))
    .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; })).mockResolvedValueOnce(json({ userId: 'me' })));
  const [first, next] = await screen.findAllByText('撤銷');
  fireEvent.click(first);
  fireEvent.click(button('確認撤銷'));
  await screen.findByText(/已失效或已被撤銷/, { selector: '.oauth-grant-status' });
  await waitFor(() => expect(screen.getByRole('list')).toHaveAttribute('aria-busy', 'true'));
  await waitFor(() => expect(next).toHaveFocus());
  const copy = button('複製 MCP 連線網址');
  const endpoint = scenario === 'failed-input' ? screen.getByRole('textbox') : copy;
  const preserve = scenario.includes('copy') || scenario === 'failed-input';
  if (preserve) endpoint.focus();
  if (scenario === 'failed-body') {
    next.blur();
    expect(document.body).toHaveFocus();
  }
  if (scenario === 'failed-outside') {
    render(<button>家庭設定</button>);
    button('家庭設定').focus();
  }
  await act(async () => finish(scenario.startsWith('failed') ? status(500) : json(scenario === 'stay' ? [second] : [])));
  expect(preserve ? endpoint : scenario === 'stay' ? next : title()).toHaveFocus();
});

test('initial failure preserves outside focus and failed retry focuses the grants heading', async () => {
  render(<button>家庭設定</button>);
  const outside = button('家庭設定');
  start(vi.fn().mockResolvedValue(status(500)));
  outside.focus();
  const retry = await screen.findByText('重試');
  expect(outside).toHaveFocus();
  retry.focus();
  fireEvent.click(retry);
  await screen.findByText('重試');
  await waitFor(() => expect(title()).toHaveFocus());
});

test.each([
  [200, /還沒有授權/],
  [500, /重試/],
  [403, /^重新載入家庭清單$/],
] as const)('persisted pageshow moves outside focus only for forbidden responses (%i)', async (code, result) => {
  render(<button>家庭設定</button>);
  const outside = button('家庭設定');
  start(initialList([grant]).mockResolvedValueOnce(code === 200 ? json([]) : status(code))
    .mockResolvedValueOnce(json({ userId: 'me' })));
  await screen.findByText('撤銷');
  outside.focus();
  fireEvent(window, new PageTransitionEvent('pageshow', { persisted: true }));
  await screen.findByText(result);
  await waitFor(() => expect(code === 403 ? title() : outside).toHaveFocus());
});

test('restore moves focus when the loading skeleton removes the focused control', async () => {
  render(<button>家庭設定</button>);
  start(initialList([grant]).mockResolvedValueOnce(status(500)));
  (await screen.findByText('撤銷')).focus();
  fireEvent(window, new PageTransitionEvent('pageshow', { persisted: true }));
  expect(title()).toHaveFocus();
  const outside = button('家庭設定');
  outside.focus();
  await screen.findByText('重試');
  expect(outside).toHaveFocus();
});

test('load retry, restore and forbidden reload', async () => {
  const reload = vi.fn();
  start(vi.fn().mockRejectedValueOnce(new TypeError()).mockResolvedValueOnce(json([]))
    .mockResolvedValueOnce(json({ userId: 'me' })).mockResolvedValueOnce(status(403)), reload);
  fireEvent.click(await screen.findByText('重試'));
  await screen.findByText(/還沒有授權/);
  await waitFor(() => expect(title()).toHaveFocus());
  fireEvent(window, new PageTransitionEvent('pageshow'));
  fireEvent(window, new PageTransitionEvent('pageshow', { persisted: true }));
  button('複製 MCP 連線網址').focus();
  const reloadButton = await screen.findByText('重新載入家庭清單');
  await waitFor(() => expect(title()).toHaveFocus());
  fireEvent.click(reloadButton);
  expect(reload).toHaveBeenCalledOnce();
  expect(screen.queryByLabelText('MCP 連線網址')).toBeNull();
});

test('failure keeps confirmation, 401 signals expiry, 403 clears the card', async () => {
  const expired = vi.fn();
  window.addEventListener(UNAUTHORIZED_EVENT, expired, { once: true });
  start(initialList([grant]).mockResolvedValueOnce(status(401)).mockResolvedValueOnce(status(403)));
  fireEvent.click(await screen.findByText('撤銷'));
  fireEvent.click(button('確認撤銷'));
  expect(await screen.findByRole('alert')).toHaveTextContent('無法撤銷');
  expect(expired).toHaveBeenCalledOnce();
  await waitFor(() => expect(button('確認撤銷')).toHaveFocus());
  fireEvent.click(button('確認撤銷'));
  await screen.findByText('無法管理這個家庭的授權');
  await waitFor(() => expect(title()).toHaveFocus());
});

test('a late delete cannot affect the next household', async () => {
  let finish!: (r: Response) => void;
  const fetcher = initialList([grant]).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce(json([grant])).mockResolvedValueOnce(json({ userId: 'me' }));
  const { rerender } = start(fetcher);
  fireEvent.click(await screen.findByText('撤銷'));
  fireEvent.click(button('確認撤銷'));
  rerender(<HouseholdOAuthGrants userId="me" key="other" householdId="other" householdName="別家" onForbidden={vi.fn()} />);
  await act(async () => finish(status(204)));
  // A revocation already sent runs to its answer (it keeps the household page's lock meanwhile), which lands nowhere.
  expect(fetcher.mock.calls[2][1].signal.aborted).toBe(false);
  expect(await screen.findByText('撤銷')).toBeVisible();
});

test('a revocation answered 404 after the card left checks no session for it', async () => {
  let finish!: (r: Response) => void;
  const fetcher = initialList([grant]).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce(json([grant])).mockResolvedValueOnce(json({ userId: 'me' }));
  const { rerender } = start(fetcher);
  fireEvent.click(await screen.findByText('撤銷'));
  fireEvent.click(button('確認撤銷'));
  rerender(<HouseholdOAuthGrants userId="me" key="other" householdId="other" householdName="別家" onForbidden={vi.fn()} />);
  expect(await screen.findByText('撤銷')).toBeVisible();
  const calls = fetcher.mock.calls.length;
  await act(async () => finish(status(404)));
  // The card that asked is gone: the check that would confirm its 404 is never sent, with whoever is signed in now.
  expect(fetcher).toHaveBeenCalledTimes(calls);
  expect(screen.getByText('撤銷')).toBeVisible();
});

test('a disabled focus target falls back to the list heading', async () => {
  start(initialList([grant]));
  const revoke = await screen.findByText('撤銷');
  fireEvent.click(revoke);
  revoke.setAttribute('disabled', '');
  fireEvent.click(button('取消'));
  expect(title()).toHaveFocus();
});

test('initial 403 moves outside focus to the grants heading', async () => {
  render(<button>家庭設定</button>);
  start(vi.fn().mockResolvedValue(status(403)));
  button('家庭設定').focus();
  await screen.findByText('無法管理這個家庭的授權');
  await waitFor(() => expect(title()).toHaveFocus());
});

test.each(['me', undefined])('withholds initial grants when the displayed user is %s and the session belongs to another account', async (userId) => {
  const expired = vi.fn();
  window.addEventListener(UNAUTHORIZED_EVENT, expired, { once: true });
  let finish!: (response: Response) => void;
  const fetcher = vi.fn().mockResolvedValueOnce(json([{ ...grant, clientName: 'Other account' }]))
    .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  vi.stubGlobal('fetch', fetcher);
  render(<HouseholdOAuthGrants userId={userId} householdId="home" householdName="家" onForbidden={vi.fn()} />);
  await waitFor(() => expect(fetcher).toHaveBeenLastCalledWith('/api/auth/session', expect.objectContaining({ method: 'GET', cache: 'no-store' })));
  expect(screen.queryByText('Other account')).toBeNull();
  await act(async () => finish(json({ userId: 'other' })));
  expect(expired).toHaveBeenCalledOnce();
  expect(screen.queryByText('Other account')).toBeNull();
});

test.each(['restore', 'removed', 'expired'])('checks the account before publishing grants on %s', async (scenario) => {
  const expired = vi.fn();
  window.addEventListener(UNAUTHORIZED_EVENT, expired, { once: true });
  const fetcher = initialList([grant]);
  if (scenario === 'removed') fetcher.mockResolvedValueOnce(status(404)).mockResolvedValueOnce(json({ userId: 'me' }));
  fetcher.mockResolvedValueOnce(json([{ ...grant, clientName: 'Other account' }]))
    .mockResolvedValueOnce(scenario === 'expired' ? status(401) : json({ userId: 'other' }));
  start(fetcher);
  const revoke = await screen.findByText('撤銷');
  if (scenario === 'removed') {
    fireEvent.click(revoke);
    fireEvent.click(button('確認撤銷'));
  } else {
    fireEvent(window, new PageTransitionEvent('pageshow', { persisted: true }));
  }
  await waitFor(() => expect(expired).toHaveBeenCalledOnce());
  expect(fetcher).toHaveBeenLastCalledWith('/api/auth/session', expect.objectContaining({ method: 'GET', cache: 'no-store' }));
  expect(screen.queryByText('Other account')).toBeNull();
});

test('ignores a session check that finishes after another restore', async () => {
  let finish!: (r: Response) => void;
  const fetcher = initialList([]).mockResolvedValueOnce(json([grant]))
    .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce(json([])).mockResolvedValueOnce(json({ userId: 'me' }));
  start(fetcher);
  await screen.findByText(/還沒有授權/);
  fireEvent(window, new PageTransitionEvent('pageshow', { persisted: true }));
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(4));
  fireEvent(window, new PageTransitionEvent('pageshow', { persisted: true }));
  await screen.findByText(/還沒有授權/);
  await act(async () => finish(json({ userId: 'me' })));
  expect(screen.queryByText('撤銷')).toBeNull();
});
