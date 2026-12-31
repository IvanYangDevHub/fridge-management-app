// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import AuthApp from './AuthApp';
import { cleanName, invalidContext, validReturn, type Context } from './oauth';
import { readCachedList, readOfflineHint, writeCachedList, writeOfflineHint } from './offlineData';
import { getRole } from './test/roles';

const alice = { userId: 'a', email: 'alice@example.com' };
const bob = { userId: 'b', email: 'bob@example.com' };
const home = { id: 'one', name: '家', role: 'owner' };
const second = { ...home, id: 'two', role: 'member' };
const uri = 'https://app.example/cb?x=&x=2';
const context: Context = { clientId: 'client', clientName: ' <img>\u202e   Bot ', redirectUri: uri, scopes: ['mcp'],
  state: 'a+b', userId: 'a', households: [home, second] };
const search = '?' + new URLSearchParams({ response_type: 'code', client_id: 'client', redirect_uri: uri,
  state: 'a+b', code_challenge: 'challenge', code_challenge_method: 'S256' });
const url = '/oauth/authorize' + search + '#invite=ignore';
const decision = '/api/oauth/authorize/decision';
const session = '/api/auth/session';
const read = '/api/oauth/authorize/context' + search;
const json = (data: unknown, status = 200) => Response.json(data, { status });
const status = (code: number) => new Response(null, { status: code });
const click = (name: string) => fireEvent.click(getRole('button', { name }));
const show = () => fireEvent(document, new Event('visibilitychange'));
const restore = () => fireEvent(window, new PageTransitionEvent('pageshow', { persisted: true }));
const title = () => getRole('heading', { level: 1 });
const alert = () => screen.findByRole('alert');
const ready = () => screen.findByText(alice.email);
const changed = '登入帳號已變更，請重新確認帳號與家庭。';

function setup(households = context.households) {
  const api = {
    user: alice, context: { ...context, households },
    session: vi.fn(), read: vi.fn(), post: vi.fn(), logout: vi.fn(), config: vi.fn(), login: vi.fn(),
  };
  const fetcher = vi.fn(async (path: string, options: RequestInit) => {
    switch (path) {
      case '/api/auth/config': return api.config() ?? json({ mode: 'phase-two', googleClientId: 'gis' });
      case '/api/auth/logout': return api.logout() ?? status(204);
      case '/api/auth/google': return api.login() ?? json(api.user);
      case session: return api.session(options) ?? json(api.user);
      case read: return api.read(options) ?? json(api.context);
      case decision: return api.post(options);
      default: throw new Error(path);
    }
  });
  vi.stubGlobal('fetch', fetcher);
  return { api, fetcher };
}
beforeEach(() => history.replaceState(null, '', url));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

test('names are plain text stripped of controls and limited to 60 code points', () => {
  expect(cleanName(' \x00\x9f\u200b\ufeff\u2066')).toBe('未命名的應用程式');
  expect(cleanName('😀'.repeat(61))).toBe('😀'.repeat(60) + '…');
  expect(cleanName(context.clientName)).toBe('<img> Bot');
});

test('the authorization context must match a single unambiguous request', () => {
  const query = new URLSearchParams(search);
  for (const change of [{ clientId: '' }, { scopes: [] }, { scopes: ['other'] }, { scopes: null }, { scopes: ['mcp', 'admin'] }]) {
    expect(invalidContext({ ...context, ...change } as Context, query)).toBe('invalid_scope');
  }
  for (const change of [{ clientId: 'x' }, { state: null }, { redirectUri: '' }, { redirectUri: uri + '&more' }]) {
    expect(invalidContext({ ...context, ...change }, query)).toBeTruthy();
  }
  for (const key of ['client_id', 'state', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'response_type', 'resource', 'scope']) {
    expect(invalidContext(context, new URLSearchParams(search + '&' + key + '=x&' + key + '=x'))).toBe('invalid_request');
  }
  for (const key of ['code_challenge', 'code_challenge_method']) {
    const missing = new URLSearchParams(query);
    missing.delete(key);
    expect(invalidContext(context, missing)).toBe('invalid_request');
  }
  const reserved = uri + '&code=bad';
  query.set('redirect_uri', reserved);
  expect(invalidContext({ ...context, redirectUri: reserved }, query)).toBe('invalid_redirect');
});

test('callbacks require the exact destination, original pairs, state and only the expected outcome', () => {
  const suffix = '&code=ok&state=a%2Bb';
  expect(validReturn(context, uri + suffix, true)).toBe(true);
  expect(validReturn(context, uri + '&state=a%2bb&error=access_denied', false)).toBe(true);
  for (const bad of ['', 'javascript:alert(1)', '/cb', 'https://[bad', 'http://app.example/cb', 'https://evil.example/cb',
    'https://app.example:999/cb', 'https://app.example/other', 'https://@app.example/cb', 'https://a:b@app.example/cb',
    'https://app.example/cb?x=2&x=', 'https://app.example/cb?x=', uri + '#', uri + '#a', uri + '&other=1']) {
    expect(validReturn(context, bad + suffix, true), bad).toBe(false);
  }
  for (const extra of ['code=a', 'code=a&state=b', 'code=&state=a%2Bb', 'state=a%2Bb', 'state=a%2Bb&error=access_denied',
    'state=a%2Bb&code=a&error=access_denied', 'code=a&code=b&state=a%2Bb', 'state=a%2Bb&code=a&state=a%2Bb']) {
    expect(validReturn(context, uri + '&' + extra, true)).toBe(false);
  }
  for (const key of ['code', 'state', 'error']) {
    const redirectUri = uri + '&' + key + '=';
    expect(validReturn({ ...context, redirectUri }, redirectUri + suffix, true)).toBe(false);
  }
  expect(validReturn({ ...context, redirectUri: 'bad' }, uri + suffix, true)).toBe(false);
  expect(validReturn(context, uri + suffix, false)).toBe(false);
  for (const host of ['localhost', '[::1]', '127.0.0.1']) {
    const redirectUri = 'http://' + host + ':123/cb';
    const local = { ...context, state: null, redirectUri };
    expect(validReturn(local, redirectUri + '?code=x', true)).toBe(true);
    expect(validReturn(local, redirectUri + '?code=x&state=', true)).toBe(false);
    expect(validReturn({ ...local, state: '' }, redirectUri + '?code=x&state=', true)).toBe(true);
  }
});

test('standalone consent, choice validation, synchronous lock, exact decision and safe completion', async () => {
  const { api, fetcher } = setup();
  let finish!: (r: Response) => void;
  api.post.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  render(<AuthApp />);
  await ready();
  expect(fetcher.mock.calls.map(([path]) => path)).toEqual(['/api/auth/config', session, read, session]);
  expect(api.read).toHaveBeenCalledWith(expect.objectContaining({ cache: 'no-store' }));
  expect(document.title).toBe('授權 AI 應用程式 · 鮮日子');
  expect(title()).toHaveFocus();
  expect(screen.getByText('「<img> Bot」')).toBeVisible();
  expect(document.querySelector('img, nav')).toBeNull();
  expect(screen.getByText('app.example')).toBeVisible();
  const [first, other] = screen.getAllByRole('radio');
  expect(first).not.toBeChecked();
  click('允許授權');
  expect(first).toHaveFocus();
  expect(screen.getByRole('group')).toHaveAttribute('aria-invalid', 'true');
  expect(api.post).not.toHaveBeenCalled();
  fireEvent.click(other);
  expect(screen.queryByRole('alert')).toBeNull();
  click('允許授權');
  click('授權中…');
  click('拒絕');
  click('切換帳號');
  show();
  expect(other).toBeDisabled();
  await waitFor(() => expect(api.post).toHaveBeenCalledOnce());
  expect(api.post.mock.calls[0][0]).toMatchObject({ method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' } });
  expect(JSON.parse(api.post.mock.calls[0][0].body)).toEqual({
    approved: true, expectedUserId: 'a', householdId: 'two', clientId: 'client', redirectUri: uri,
    state: 'a+b', codeChallenge: 'challenge', codeChallengeMethod: 'S256', resource: null, scope: null,
  });
  const replace = vi.fn();
  vi.stubGlobal('window', new Proxy(window, { get: (target, key) => key === 'location' ? { replace } : Reflect.get(target, key) }));
  vi.useFakeTimers();
  const redirectTo = uri + '&code=yes&state=a%2Bb';
  await act(async () => finish(json({ redirectTo })));
  expect(title()).toHaveTextContent('已允許授權');
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  act(() => vi.advanceTimersByTime(3100));
  expect(replace).toHaveBeenCalledWith(redirectTo);
  expect(screen.getByText(/正在回到/)).toBeVisible();
  visibility.mockReturnValue('visible');
  show();
  show();
  fireEvent(window, new Event('online'));
  expect(document.querySelector('#oauth-live')).toHaveTextContent('這個分頁可以關閉');
  expect(title()).toHaveFocus();
  restore();
  expect(title()).toHaveTextContent('這個授權要求已處理');
  expect(JSON.stringify([sessionStorage, localStorage])).not.toContain('challenge');
});

test.each([null, {}, { redirectTo: 'javascript:bad' }])('malformed successful response is terminal %j', async (body) => {
  const { api } = setup([home]);
  api.post.mockResolvedValue(body ? json(body) : new Response('{'));
  render(<AuthApp />);
  await ready();
  expect(screen.queryByRole('radio')).toBeNull();
  click('允許授權');
  expect(await alert()).toHaveTextContent('invalid_redirect');
  expect(JSON.parse(api.post.mock.calls[0][0].body).householdId).toBe(home.id);
  restore();
  expect(title()).toHaveTextContent('已處理');
});

test.each(['visibility', 'restore', 'submit', '409', 'retry', 'after'])('account change on %s discards even a shared selection', async (when) => {
  const { api } = setup();
  const change = () => { api.user = bob; api.context.userId = 'b'; };
  render(<AuthApp />);
  await ready();
  fireEvent.click(screen.getAllByRole('radio')[0]);
  if (when === '409' || when === 'retry') {
    api.post.mockImplementation(() => { change(); return json({ error: 'account_changed', redirectTo: null }, when === '409' ? 409 : 500); });
    click('允許授權');
  } else {
    if (when === 'after') api.read.mockImplementationOnce(() => { change(); return json(api.context); });
    else change();
    if (when === 'submit') click('拒絕');
    else if (when === 'restore') restore();
    else show();
    expect(api.post).not.toHaveBeenCalled();
  }
  await screen.findByText(bob.email);
  expect(await alert()).toHaveTextContent(changed);
  expect(screen.getAllByRole('radio')[0]).not.toBeChecked();
  expect(title()).toHaveFocus();
});

test('unstable context identities stop after one refresh, retry and unchanged visible reads preserve valid selections', async () => {
  const { api } = setup();
  api.context.userId = 'other';
  render(<AuthApp />);
  await screen.findByText('無法載入授權資訊');
  expect(api.read).toHaveBeenCalledTimes(2);
  api.context.userId = 'a';
  click('重試');
  await ready();
  const first = screen.getAllByRole('radio')[0];
  fireEvent.click(first);
  fireEvent(window, new PageTransitionEvent('pageshow'));
  show();
  show();
  await waitFor(() => expect(first).toBeEnabled());
  expect(first).toBeChecked();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(api.read).toHaveBeenCalledTimes(4);
});

test('visibility warns before approving a same-name, same-role replacement', async () => {
  const replacement = { ...home, id: 'two' };
  const { api } = setup([home, replacement]);
  api.post.mockResolvedValueOnce(status(400));
  render(<AuthApp />);
  await ready();
  fireEvent.click(screen.getAllByRole('radio')[0]);
  api.context.households = [replacement];
  show();
  const error = await alert();
  expect(error).toHaveTextContent('你已不是「家」（家庭 ID one）的成員，家庭清單已更新。請確認要授權的家庭後再按一次。');
  expect(error).toHaveFocus();
  expect(screen.getByText(/家庭 ID two/)).toBeVisible();
  expect(screen.queryByRole('radio')).toBeNull();
  expect(api.post).not.toHaveBeenCalled();
  click('允許授權');
  await screen.findByText(/無法處理/);
  expect(JSON.parse(api.post.mock.calls[0][0].body).householdId).toBe('two');
});

test('visibility clears a lost membership and its ID label when the household returns', async () => {
  const { api } = setup([home]);
  render(<AuthApp />);
  await ready();
  api.context.households = [];
  show();
  await screen.findByText(/你已不是/);
  api.context.households = [second, { ...home, id: 'three' }];
  show();
  await screen.findAllByRole('radio');
  expect(await alert()).toHaveTextContent('你已不是');
  api.context.households = [home];
  show();
  await waitFor(() => expect(screen.queryByRole('radio')).toBeNull());
  expect(getRole('button', { name: '允許授權' })).toBeEnabled();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByText(/家庭 ID/)).toBeNull();
});

test('restore clears only the recovered membership warning after an uncertain decision', async () => {
  const { api } = setup([home]);
  api.post.mockRejectedValueOnce(new TypeError());
  render(<AuthApp />);
  await ready();
  click('允許授權');
  await screen.findByText(/無法確認是否已送出/);
  api.context.households = [second];
  restore();
  await screen.findByText(/你已不是/);
  api.context.households = [second, home];
  restore();
  await screen.findAllByRole('radio');
  expect(await alert()).toHaveTextContent('無法確認是否已送出');
  expect(await alert()).not.toHaveTextContent('你已不是');
});

test('restore losing the automatic choice requires a new selection among multiple homes', async () => {
  const { api } = setup([home]);
  render(<AuthApp />);
  await ready();
  api.context.households = [second, { ...home, id: 'three' }];
  restore();
  expect(await alert()).toHaveFocus();
  const radios = screen.getAllByRole('radio');
  for (const radio of radios) expect(radio).not.toBeChecked();
  click('允許授權');
  expect(radios[0]).toHaveFocus();
  expect(api.post).not.toHaveBeenCalled();
});

test('refresh without a prior choice can show a single household without warning', async () => {
  const { api } = setup();
  render(<AuthApp />);
  await ready();
  api.context.households = [second];
  show();
  await waitFor(() => expect(screen.queryByRole('radio')).toBeNull());
  expect(screen.queryByRole('alert')).toBeNull();
});

test.each(['gone', 'none', 'same', 'different'])('403 refreshes membership and focuses the right notice %s', async (when) => {
  const { api } = setup(when === 'different' ? [home] : [home, second]);
  api.post.mockResolvedValue(status(403));
  render(<AuthApp />);
  await ready();
  if (when !== 'different') fireEvent.click(screen.getAllByRole('radio')[0]);
  api.context.households = when === 'none' ? [] : when === 'gone' ? [second] : when === 'different' ? [{ ...second, name: 'else' }] : [home, second];
  click('允許授權');
  const error = await alert();
  expect(error).toHaveTextContent(when === 'same' ? '無法確認這個家庭' : '你已不是');
  expect(when === 'none' ? title() : error).toHaveFocus();
  if (when === 'gone') {
    expect(error).toHaveTextContent('家庭 ID one');
    expect(screen.getByText(/家庭 ID two/)).toBeVisible();
  }
  if (when === 'same') expect(screen.getAllByRole('radio')[0]).not.toBeChecked();
});

test.each([true, false])('400 before or after login never follows an error redirect (%s)', async (preflight) => {
  const { api } = setup();
  if (preflight) api.session.mockResolvedValueOnce(status(401));
  api.read.mockResolvedValue(json({ error: preflight ? 'invalid_request' : '<script>', errorDescription: 'private', redirectTo: uri }, 400));
  render(<AuthApp />);
  const error = await alert();
  expect(error).toHaveTextContent('無法處理');
  expect(error).not.toHaveTextContent(/private|script|app.example/);
  expect(error.textContent?.includes('invalid_request')).toBe(preflight);
  expect(screen.getByRole('link')).toHaveAttribute('href', '/today');
  expect(screen.queryByRole('button')).toBeNull();
});

test.each([400, 401, 403, 500, 0])('empty household denial handles %i without automatic retry', async (code) => {
  const { api } = setup([]);
  if (code) api.post.mockResolvedValueOnce(json({ error: 'invalid_client', redirectTo: uri }, code));
  else api.post.mockRejectedValueOnce(new TypeError());
  render(<AuthApp />);
  await ready();
  const link = screen.getByRole('link');
  expect(link).toHaveAttribute('href', '/household');
  expect(link).toHaveAttribute('target', '_blank');
  expect(link).toHaveAttribute('rel', 'noopener');
  fireEvent.click(link);
  click('拒絕並回到 App');
  click('重新檢查');
  fireEvent.click(link);
  expect(link).not.toHaveAttribute('href');
  expect(screen.getByText('拒絕中…')).toHaveAttribute('aria-disabled', 'true');
  if (code === 401) await screen.findByText('登入已過期，請重新登入。');
  else if (code === 400) expect(await alert()).toHaveTextContent('invalid_client');
  else {
    expect(await alert()).toHaveTextContent(code ? '無法送出拒絕' : '無法確認是否已送出');
    expect(screen.getByText('拒絕並回到 App')).toHaveFocus();
  }
  expect(api.post).toHaveBeenCalledOnce();
  expect(JSON.parse(api.post.mock.calls[0][0].body)).toMatchObject({ approved: false, householdId: null, expectedUserId: 'a' });
  expect(location.pathname + location.search + location.hash).toBe(url);
});

test('empty household recheck excludes denial, announces, and visibility discovers a new household', async () => {
  const { api } = setup([]);
  render(<AuthApp />);
  await ready();
  click('重新檢查');
  expect(screen.getByText('檢查中…')).toBeVisible();
  click('拒絕並回到 App');
  await screen.findByText('目前仍沒有家庭。');
  expect(api.post).not.toHaveBeenCalled();
  api.context.households = [home];
  show();
  await screen.findByText('授權的家庭');
  await waitFor(() => expect(title()).toHaveFocus());
});

test('failed account switch keeps the selected household after refresh', async () => {
  const { api } = setup();
  api.logout.mockResolvedValueOnce(status(500));
  render(<AuthApp />);
  await ready();
  fireEvent.click(screen.getAllByRole('radio')[1]);
  click('切換帳號');
  await screen.findByText('登出失敗，請再試一次。');
  expect(screen.getAllByRole('radio')[1]).toBeChecked();
});

test.each([401, 500, 200])('preflight %i then sign-in and switch account preserve exact URL', async (code) => {
  const { api } = setup();
  api.session.mockResolvedValueOnce(status(401));
  api.read.mockResolvedValueOnce(code === 200 ? json({ untrusted: true }) : status(code));
  let receive!: (data: { credential: string }) => void;
  vi.stubGlobal('google', { accounts: { id: {
    initialize: ({ callback }: { callback: typeof receive }) => { receive = callback; },
    renderButton: (node: HTMLElement) => {
      const button = document.createElement('button');
      button.textContent = 'Google';
      button.onclick = () => receive({ credential: 'credential' });
      node.append(button);
    },
  } } });
  render(<AuthApp />);
  if (code === 401) {
    api.login.mockResolvedValueOnce(status(400));
    fireEvent.click(await screen.findByText('Google'));
    await screen.findByText('Google 登入失敗，請再試一次。');
    click('Google');
  }
  if (code === 500) fireEvent.click(await screen.findByText('重試'));
  await ready();
  const owner = { userId: alice.userId, householdId: home.id };
  writeOfflineHint(alice.userId, home);
  writeCachedList(owner, 'inventory', [], Date.now());
  api.logout.mockResolvedValueOnce(status(500));
  click('切換帳號');
  await screen.findByText('登出失敗，請再試一次。');
  expect(readOfflineHint()?.userId).toBe(alice.userId);
  expect(readCachedList(owner, 'inventory')).not.toBeNull();
  click('切換帳號');
  await screen.findByText('Google');
  expect(readOfflineHint()).toBeNull();
  expect(readCachedList(owner, 'inventory')).toBeNull();
  expect(screen.queryByText(alice.email)).toBeNull();
  expect(location.pathname + location.search + location.hash).toBe(url);
});

test('invalid scopes, broken JSON, offline and session failures do not enable decisions', async () => {
  const { api } = setup();
  api.read.mockRejectedValueOnce(new TypeError()).mockResolvedValueOnce(new Response('{'))
    .mockResolvedValueOnce(json({ ...context, scopes: ['admin'] }));
  render(<AuthApp />);
  await screen.findByText('授權需要網路連線');
  click('重試');
  await screen.findByText('無法載入授權資訊');
  click('重試');
  await screen.findByText('錯誤代碼：invalid_scope');
  expect(api.post).not.toHaveBeenCalled();
});

test.each(['read', 'session', 'offline', 'bad', '403'])('session/connection interruption %s', async (when) => {
  const { api } = setup([home]);
  if (when === 'read') api.read.mockResolvedValueOnce(status(401));
  render(<AuthApp />);
  if (when !== 'read') {
    await ready();
    if (when === 'offline') fireEvent(window, new Event('offline'));
    else {
      if (when === '403') {
        api.post.mockResolvedValueOnce(status(403));
        api.read.mockRejectedValueOnce(new TypeError());
      } else api.session.mockResolvedValueOnce(status(when === 'bad' ? 503 : 401));
      click('允許授權');
    }
  }
  if (when === 'offline') await screen.findByText('授權需要網路連線');
  else if (when === 'bad' || when === '403') await screen.findByText('無法載入授權資訊');
  else await screen.findByText('登入以授權 AI 應用程式');
  expect(api.post).toHaveBeenCalledTimes(when === '403' ? 1 : 0);
});

test.each([true, false])('offline startup with hint %s retries without updating offline storage', async (hint) => {
  if (hint) writeOfflineHint('a', home);
  const saved = JSON.stringify(localStorage);
  const { api } = setup();
  api.config.mockRejectedValueOnce(new TypeError()).mockRejectedValueOnce(new TypeError());
  render(<AuthApp />);
  fireEvent.click(await screen.findByText('重試'));
  await screen.findByText('仍然沒有網路，請連線後再試。');
  click('重試');
  await ready();
  expect(JSON.stringify(localStorage)).toBe(saved);
});

test.each(['legacy', 'iframe'])('no authorization in %s', async (mode) => {
  const { api } = setup();
  if (mode === 'legacy') api.config.mockResolvedValueOnce(json({ mode: 'phase-one' }));
  else vi.stubGlobal('self', {});
  render(<AuthApp />);
  expect(await alert()).toHaveTextContent(mode === 'legacy' ? '目前無法授權' : '無法在其他網站');
  expect(screen.queryByRole('button')).toBeNull();
  expect(api.read).not.toHaveBeenCalled();
});

test('denial with no selection can be retried after server failure', async () => {
  const { api } = setup();
  api.post.mockResolvedValueOnce(status(500)).mockResolvedValueOnce(json({ redirectTo: uri + '&error=access_denied&state=a%2Bb' }));
  render(<AuthApp />);
  await ready();
  click('拒絕');
  expect(await alert()).toHaveTextContent('無法完成授權');
  expect(screen.getByText('拒絕')).toHaveFocus();
  api.context.households = [home];
  show();
  await waitFor(() => expect(screen.queryByRole('radio')).toBeNull());
  expect(await alert()).toHaveTextContent('無法完成授權');
  api.context.households = [home, second];
  show();
  await screen.findAllByRole('radio');
  click('拒絕');
  await screen.findByText('已拒絕授權');
  expect(JSON.parse(api.post.mock.calls[0][0].body).householdId).toBeNull();
});

test('pagehide aborts old reads even when transport ignores cancellation', async () => {
  const { api } = setup();
  let finish!: (response: Response) => void;
  api.read.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  render(<AuthApp />);
  await waitFor(() => expect(api.read).toHaveBeenCalledOnce());
  fireEvent(window, new PageTransitionEvent('pagehide'));
  expect(api.read.mock.calls[0][0].signal.aborted).toBe(true);
  restore();
  await ready();
  await act(async () => finish(status(400)));
  expect(title()).toHaveTextContent('授權 AI 應用程式');
});

test('pagehide before the fetch continuation keeps a received 200 decision handled', async () => {
  const { api } = setup([home]);
  api.post.mockImplementation(() => {
    const response = Promise.resolve(status(200));
    fireEvent(window, new PageTransitionEvent('pagehide', { persisted: true }));
    return response;
  });
  render(<AuthApp />);
  await ready();
  await act(async () => { click('拒絕'); });
  expect(api.post.mock.calls[0][0].signal.aborted).toBe(true);
  restore();
  expect(title()).toHaveTextContent('這個授權要求已處理');
  expect(screen.queryByRole('button', { name: /允許|拒絕/ })).toBeNull();
  expect(screen.queryByText(/無法確認是否已送出|沒有收到伺服器回應/)).toBeNull();
});

test('offline while reading a 200 decision body preserves the terminal result', async () => {
  const { api } = setup([home]);
  const response = status(200);
  let finish!: (body: object) => void;
  const readBody = vi.spyOn(response, 'json').mockImplementation(() =>
    new Promise(resolve => { finish = resolve; }));
  api.post.mockResolvedValue(response);
  render(<AuthApp />);
  await ready();
  click('允許授權');
  await waitFor(() => expect(readBody).toHaveBeenCalledOnce());

  fireEvent(window, new Event('offline'));
  expect(screen.queryByText('授權需要網路連線')).toBeNull();
  expect(api.post.mock.calls[0][0].signal.aborted).toBe(false);
  await act(async () => finish({}));
  expect(await alert()).toHaveTextContent('invalid_redirect');
  expect(screen.queryByRole('button', { name: /允許|拒絕|重試/ })).toBeNull();
  expect(api.post).toHaveBeenCalledOnce();
});

test.each(['允許授權', '拒絕'])('pagehide while reading a 200 decision body keeps %s handled', async (action) => {
  const { api } = setup([home]);
  const response = status(200);
  const readBody = vi.spyOn(response, 'json');
  api.post.mockImplementation(({ signal }: RequestInit) => {
    readBody.mockImplementation(() => new Promise((_, reject) => {
      signal!.addEventListener('abort', () => reject(signal!.reason));
    }));
    return response;
  });
  render(<AuthApp />);
  await ready();
  click(action);
  await waitFor(() => expect(readBody).toHaveBeenCalledOnce());
  const redirectFrame = vi.spyOn(window, 'requestAnimationFrame');
  await act(async () => {
    fireEvent(window, new PageTransitionEvent('pagehide', { persisted: true }));
  });
  expect(api.post.mock.calls[0][0].signal.aborted).toBe(true);
  const reads = api.read.mock.calls.length;
  let finish!: (response: Response) => void;
  api.read.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
  await act(async () => { show(); });
  restore();
  expect(title()).toHaveTextContent('這個授權要求已處理');
  await act(async () => finish(json(api.context)));
  expect(api.read).toHaveBeenCalledTimes(reads);
  expect(title()).toHaveTextContent('這個授權要求已處理');
  expect(screen.queryByRole('button', { name: /允許|拒絕/ })).toBeNull();
  expect(screen.queryByText(/無法確認是否已送出|沒有收到伺服器回應/)).toBeNull();
  expect(redirectFrame).not.toHaveBeenCalled();
  expect(api.post).toHaveBeenCalledOnce();
  expect(location.pathname + location.search + location.hash).toBe(url);
});

test.each([200, 500])('a late decision 200 invalidates an in-flight visibility recheck returning %i', async code => {
  const { api } = setup([home]);
  let decide!: (response: Response) => void;
  let finish!: (response: Response) => void;
  api.post.mockReturnValueOnce(new Promise<Response>(resolve => { decide = resolve; }));
  render(<AuthApp />);
  await ready();
  await act(async () => { click('允許授權'); });
  fireEvent(window, new PageTransitionEvent('pagehide', { persisted: true }));
  api.read.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
  await act(async () => { show(); });
  const signal = api.read.mock.calls.at(-1)![0].signal;
  expect(signal.aborted).toBe(false);

  await act(async () => decide(status(200)));
  restore();
  expect(title()).toHaveTextContent('這個授權要求已處理');
  await act(async () => finish(json(api.context, code)));
  expect(title()).toHaveTextContent('這個授權要求已處理');
  expect(signal.aborted).toBe(true);
  expect(screen.queryByRole('button', { name: /允許|拒絕/ })).toBeNull();
  expect(api.post).toHaveBeenCalledOnce();
});

test('pagehide during a decision warns only the submitting account on persisted restore', async () => {
  const { api } = setup();
  api.post.mockImplementation(({ signal }: RequestInit) => new Promise((_, reject) => {
    signal!.addEventListener('abort', () => reject(signal!.reason));
  }));
  render(<AuthApp />);
  await ready();
  click('拒絕');
  await waitFor(() => expect(api.post).toHaveBeenCalledOnce());
  fireEvent(window, new PageTransitionEvent('pagehide', { persisted: true }));
  expect(api.post.mock.calls[0][0].signal.aborted).toBe(true);
  restore();
  await waitFor(() => expect(api.read).toHaveBeenCalledTimes(2));
  expect(await alert()).toHaveTextContent('無法確認是否已送出');
  expect(screen.getByRole('alert')).toHaveClass('oauth-warn');

  api.user = bob;
  api.context.userId = bob.userId;
  restore();
  await screen.findByText(bob.email);
  expect(await alert()).toHaveTextContent(changed);
  expect(screen.queryByText(/無法確認是否已送出/)).toBeNull();
  expect(api.post).toHaveBeenCalledOnce();
});

test.each([new DOMException('timeout', 'AbortError'), new TypeError('connection lost')])(
  'decision blocks resubmission when reading a 200 response fails with $name', async (error) => {
    const { api } = setup();
    const response = new Response();
    vi.spyOn(response, 'json').mockRejectedValue(error);
    api.post.mockResolvedValueOnce(response);
    render(<AuthApp />);
    await ready();
    fireEvent.click(screen.getAllByRole('radio')[0]);
    click('允許授權');
    expect(await alert()).toHaveTextContent('invalid_redirect');
    expect(screen.queryByRole('button')).toBeNull();
    restore();
    await screen.findByText('這個授權要求已處理');
    expect(screen.queryByRole('button')).toBeNull();
    expect(api.post).toHaveBeenCalledOnce();
  },
);

test.each(['允許授權', '拒絕', '拒絕並回到 App'])('manual %s retry replaces transport warning with a 500 error', async (action) => {
  const empty = action === '拒絕並回到 App';
  const { api } = setup(empty ? [] : [home]);
  api.post.mockRejectedValueOnce(new TypeError()).mockResolvedValueOnce(status(500));
  render(<AuthApp />);
  await ready();
  click(action);
  expect(await alert()).toHaveTextContent('沒有收到伺服器回應');
  click(action);
  const failure = await alert();
  expect(failure).toHaveTextContent(empty ? '無法送出拒絕，請再試一次。' : '無法完成授權，請再試一次。');
  expect(failure).toHaveClass('oauth-error');
  expect(failure).not.toHaveClass('oauth-warn');
  expect(screen.queryByText(/沒有收到伺服器回應/)).toBeNull();
});

test('in-page offline retry announces continued disconnection and clears on recovery', async () => {
  const { api } = setup([home]);
  render(<AuthApp />);
  await ready();
  fireEvent(window, new Event('offline'));
  const live = document.getElementById('oauth-live')!;
  expect(live).toBeEmptyDOMElement();
  const response = new Response();
  vi.spyOn(response, 'json').mockRejectedValue(new TypeError('connection lost'));
  api.read.mockResolvedValueOnce(response);
  click('重試');
  await waitFor(() => expect(live).toHaveTextContent('仍然沒有網路，請連線後再試。'));
  fireEvent(window, new Event('online'));
  expect(live).toBeEmptyDOMElement();
  click('重試');
  await ready();
  expect(live).toBeEmptyDOMElement();
});

test('15 second timeout during POST is unknown, keeps selection and never resubmits', async () => {
  const { api } = setup();
  api.post.mockImplementation(({ signal }: RequestInit) => new Promise((_, reject) => {
    signal!.addEventListener('abort', () => reject(new DOMException('timeout', 'AbortError')));
  }));
  render(<AuthApp />);
  await ready();
  const first = screen.getAllByRole('radio')[0];
  fireEvent.click(first);
  vi.useFakeTimers();
  await act(async () => click('允許授權'));
  await act(async () => vi.advanceTimersByTimeAsync(15000));
  expect(screen.getByRole('alert')).toHaveClass('oauth-warn');
  expect(first).toBeChecked();
  expect(api.post).toHaveBeenCalledOnce();
});

test('denial with households refreshes on 403 without asserting lost membership', async () => {
  const { api } = setup();
  api.post.mockResolvedValueOnce(status(403));
  render(<AuthApp />);
  await ready();
  click('拒絕');
  expect(await alert()).toHaveTextContent('無法完成授權');
  expect(screen.getByText('拒絕')).toHaveFocus();
  expect(api.read).toHaveBeenCalledTimes(2);
});

test('loopback shows only the local host and port and never the callback path', async () => {
  const redirectUri = 'http://[::1]:33418/private?x=1';
  const query = new URLSearchParams(search);
  query.set('redirect_uri', redirectUri);
  history.replaceState(null, '', '/oauth/authorize?' + query);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json({ mode: 'phase-two' })).mockResolvedValueOnce(json(alice))
    .mockResolvedValueOnce(json({ ...context, redirectUri })).mockResolvedValueOnce(json(alice)));
  render(<AuthApp />);
  await ready();
  expect(screen.getByText(/這台裝置上的應用程式/)).toBeVisible();
  expect(screen.getByText('[::1]:33418')).toBeVisible();
  expect(document.body.textContent).not.toContain('private');
});

test('offline and visibility events during POST cannot overwrite a terminal decision', async () => {
  const { api } = setup();
  let finish!: (response: Response) => void;
  api.post.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  render(<AuthApp />);
  await ready();
  click('拒絕');
  await waitFor(() => expect(api.post).toHaveBeenCalledOnce());
  api.user = bob;
  fireEvent(window, new Event('offline'));
  show();
  await act(async () => finish(json({ error: 'invalid_client' }, 400)));
  expect(await alert()).toHaveTextContent('invalid_client');
  expect(api.read).toHaveBeenCalledOnce();
});

test('changing the authorization query after consent was rendered blocks submission', async () => {
  const { api } = setup([home]);
  render(<AuthApp />);
  await ready();
  history.replaceState(null, '', '/oauth/authorize' + search + '&state=other');
  click('允許授權');
  expect(await alert()).toHaveTextContent('invalid_request');
  expect(api.post).not.toHaveBeenCalled();
});

test('going offline during the final session check prevents the POST', async () => {
  const { api } = setup([home]);
  render(<AuthApp />);
  await ready();
  let finish!: (r: Response) => void;
  api.session.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  click('允許授權');
  fireEvent(window, new Event('offline'));
  await act(async () => finish(json(alice)));
  expect(title()).toHaveTextContent('授權需要網路連線');
  expect(api.post).not.toHaveBeenCalled();
});

test.each(['startup switch', 'startup expiry', 'session switch', 'session expiry'])('clears cached household on %s', async (when) => {
  const { api } = setup();
  const owner = { userId: alice.userId, householdId: home.id };
  writeOfflineHint(alice.userId, home);
  writeCachedList(owner, 'inventory', ['milk'], Date.now());
  writeCachedList(owner, 'shopping', ['bread'], Date.now());
  function changeSession() {
    if (when.endsWith('expiry')) api.session.mockImplementation(() => status(401));
    else {
      api.user = bob;
      api.context.userId = bob.userId;
    }
  }
  if (when.startsWith('startup')) changeSession();
  render(<AuthApp />);
  if (when.startsWith('session')) {
    await ready();
    expect(readCachedList(owner, 'inventory')).not.toBeNull();
    changeSession();
    show();
  }
  await screen.findByText(when.endsWith('expiry') ? '登入以授權 AI 應用程式' : bob.email);
  expect(readOfflineHint()).toBeNull();
  expect(readCachedList(owner, 'inventory')).toBeNull();
  expect(readCachedList(owner, 'shopping')).toBeNull();
});

test.each([alice, bob])('lost POST and failed session check then retry as $email', async (user) => {
  const { api } = setup([home]);
  render(<AuthApp />);
  await ready();
  api.post.mockImplementationOnce(() => {
    api.session.mockRejectedValueOnce(new TypeError());
    throw new TypeError();
  });
  click('允許授權');
  await screen.findByText('授權需要網路連線');
  api.user = user;
  api.context.userId = user.userId;
  click('重試');
  await screen.findByText(user.email);
  expect(await alert()).toHaveTextContent(user === alice ? '無法確認是否已送出' : changed);
  if (user === bob) expect(screen.queryByText(/無法確認是否已送出/)).toBeNull();
  expect(api.post).toHaveBeenCalledTimes(1);
});
