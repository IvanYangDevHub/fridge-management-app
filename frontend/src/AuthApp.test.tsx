// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import AuthApp from './AuthApp';

const signedIn = { userId: 'owner-id', email: 'owner@gmail.com', canClaimLegacy: true };
const phaseTwo = { mode: 'phase-two', googleClientId: 'test-google-client' };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const response = (status: number) => new Response(null, { status });

function installGoogle() {
  let receiveCredential: (response: { credential: string }) => void;
  const initialize = vi.fn(({ callback }) => { receiveCredential = callback; });
  const renderButton = vi.fn((node: HTMLElement) => {
    const button = document.createElement('button');
    button.textContent = '使用 Google 登入';
    button.onclick = () => receiveCredential({ credential: 'google-token' });
    node.append(button);
  });
  vi.stubGlobal('google', { accounts: { id: { initialize, renderButton } } });
  return initialize;
}

beforeEach(() => history.replaceState(null, '', '/household'));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

test('phase one keeps its pairing form', async () => {
  const fetcher = vi.fn().mockResolvedValue(json({ mode: 'phase-one' }));
  vi.stubGlobal('fetch', fetcher);
  render(<AuthApp />);
  expect(await screen.findByLabelText('家庭配對碼')).toBeInTheDocument();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test('Google sign-in submits the credential and lets the eligible owner claim and sign out', async () => {
  const initialize = installGoogle();
  let signedInYet = false;
  let claimed = false;
  const profile = { ...signedIn, isAdmin: false, displayName: '小葵', avatarId: 'milk' };
  const legacyHousehold = { id: 'legacy-id', name: '舊家庭', role: 'owner' };
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    switch (`${options?.method ?? 'GET'} ${path}`) {
      case 'GET /api/auth/config': return json(phaseTwo);
      // 401 before signing in; afterwards the same account, for the OAuth card's own check.
      case 'GET /api/auth/session': return signedInYet ? json(profile) : response(401);
      case 'POST /api/auth/google':
        signedInYet = true;
        return json(profile);
      case 'GET /api/households': return json(claimed ? [legacyHousehold] : []);
      case 'POST /api/households/legacy/claim':
        claimed = true;
        return json({ householdId: 'legacy-id' }, 201);
      case 'GET /api/households/legacy-id/members':
        return json([{ userId: 'owner-id', email: 'owner@gmail.com', role: 'owner', displayName: '小葵', avatarId: 'milk', roleLabel: null }]);
      case 'GET /api/households/legacy-id/inventory':
      case 'GET /api/households/legacy-id/shopping':
      case 'GET /api/households/legacy-id/invitations':
      case 'GET /api/households/legacy-id/oauth-grants':
      case 'GET /api/households/legacy-id/mcp-tokens': return json([]);
      case 'POST /api/auth/logout': return response(204);
      default: throw new Error(`${options?.method} ${path}`);
    }
  });
  vi.stubGlobal('fetch', fetcher);
  render(<AuthApp />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: '使用 Google 登入' }));
  expect(initialize).toHaveBeenCalledWith(expect.objectContaining({ client_id: 'test-google-client' }));
  expect(fetcher).toHaveBeenCalledWith('/api/auth/google', expect.objectContaining({
    method: 'POST',
    body: JSON.stringify({ credential: 'google-token' }),
  }));
  const account = (await screen.findByRole('heading', { name: '帳號' })).closest('section')!;
  expect(within(account).getByText('owner@gmail.com')).toBeInTheDocument();
  expect(within(account).getByText('小葵', { selector: 'strong' })).toBeInTheDocument();
  expect(screen.queryByLabelText('家庭配對碼')).not.toBeInTheDocument();
  // A complete Google answer needs no second session read.
  expect(fetcher.mock.calls.filter(([path]) => path === '/api/auth/session')).toHaveLength(1);

  await user.click(screen.getByRole('button', { name: '認領舊家庭' }));
  expect(await screen.findByText('已認領舊家庭。')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '認領舊家庭' })).not.toBeInTheDocument();
  expect(fetcher).toHaveBeenCalledWith('/api/households/legacy/claim', { method: 'POST' });
  expect(await screen.findByLabelText('目前家庭')).toHaveValue('legacy-id');
  expect(await screen.findByText('owner@gmail.com', { selector: 'li p' })).toBeInTheDocument();
  await user.click(screen.getByRole('link', { name: '庫存' }));
  expect(await screen.findByRole('heading', { name: '冰箱還是空的' })).toBeInTheDocument();

  await user.click(screen.getByRole('link', { name: '家庭' }));
  expect(await screen.findByText('owner@gmail.com', { selector: 'li p' })).toBeInTheDocument();
  expect(fetcher.mock.calls.filter(([path]) => path === '/api/households/legacy-id/members')).toHaveLength(2);
  await user.click(screen.getByRole('button', { name: '登出' }));
  expect(await screen.findByRole('button', { name: '使用 Google 登入' })).toBeInTheDocument();
  expect(fetcher).toHaveBeenCalledWith('/api/auth/logout', { method: 'POST' });
});

test('a returning account without claim permission can sign out', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(json(phaseTwo))
    .mockResolvedValueOnce(json({ ...signedIn, canClaimLegacy: false }))
    .mockResolvedValueOnce(json([])));
  render(<AuthApp />);
  const account = (await screen.findByRole('heading', { name: '帳號' })).closest('section')!;
  expect(await within(account).findByText('owner@gmail.com')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '登出' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '認領舊家庭' })).not.toBeInTheDocument();
});


test.each([
  [204, '已刪除鮮日子帳號。'],
  [401, '登入已過期，請重新登入。'],
] as const)('account deletion confirms, handles ownership and failed requests, and clears the session on %s', async (outcome, message) => {
  installGoogle();
  const attempts = [409, 503, outcome];
  const fetcher = vi.fn(async (path: string) => {
    switch (path) {
      case '/api/auth/config': return json(phaseTwo);
      case '/api/auth/session': return json(signedIn);
      case '/api/households': return json([]);
      case '/api/auth/account?confirm=true': return response(attempts.shift()!);
      default: throw new Error(path);
    }
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  render(<AuthApp />);

  const remove = await screen.findByRole('button', { name: '刪除個人帳號' });
  await user.click(remove);
  expect(screen.getByText(/共用清單.*保留/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '取消' }));
  expect(fetcher).not.toHaveBeenCalledWith('/api/auth/account?confirm=true', expect.anything());
  await user.click(remove);
  await user.click(screen.getByRole('button', { name: '確認刪除個人帳號' }));
  expect(await screen.findByText('請先轉移擁有權或刪除你擁有的所有家庭。')).toBeInTheDocument();
  await user.click(remove);
  await user.click(screen.getByRole('button', { name: '確認刪除個人帳號' }));
  expect(await screen.findByText('無法刪除個人帳號，請再試一次。')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '確認刪除個人帳號' }));

  expect(await screen.findByRole('button', { name: '使用 Google 登入' })).toBeInTheDocument();
  expect(screen.getByText(message)).toBeInTheDocument();
  expect(screen.queryByText('owner@gmail.com')).not.toBeInTheDocument();
  expect(fetcher).toHaveBeenCalledWith('/api/auth/account?confirm=true', { method: 'DELETE' });
});

test('認領中補讀發現帳號變更，停止家庭操作並忽略舊回應', async () => {
  installGoogle();
  let resolveSession!: (response: Response) => void;
  let resolveClaim!: (response: Response) => void;
  let signed = false;
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/api/auth/config') return json(phaseTwo);
    if (path === '/api/auth/google') {
      signed = true;
      return json(signedIn);
    }
    if (path === '/api/auth/session') return signed ? new Promise<Response>(resolve => { resolveSession = resolve; }) : response(401);
    if (path.endsWith('/claim')) return new Promise<Response>(resolve => { resolveClaim = resolve; });
    return json([]);
  });
  render(<AuthApp />);
  const user = userEvent.setup();
  await user.click(await screen.findByText('使用 Google 登入'));
  await user.click(await screen.findByText('認領舊家庭'));
  await act(async () => resolveSession(json({ ...signedIn, userId: 'other' })));
  expect(screen.getByText('重新載入')).toBeEnabled();
  expect(screen.queryByText('認領舊家庭')).toBeNull();
  await act(async () => resolveClaim(json({ householdId: 'legacy-id' }, 201)));
  expect(screen.getByText('登入帳號已變更')).toBeVisible();
  expect(screen.queryByText(signedIn.email)).toBeNull();
  await user.click(screen.getByText('重新載入'));
});
