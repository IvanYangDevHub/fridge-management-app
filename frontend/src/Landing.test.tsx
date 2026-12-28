// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import AuthApp from './AuthApp';
import { UNAUTHORIZED_EVENT } from './network';

const signedIn = { isAdmin: false, userId: 'owner-id', email: 'owner@gmail.com', canClaimLegacy: false, displayName: '小葵', avatarId: 'milk' };
const phaseTwo = { mode: 'phase-two', googleClientId: 'test-google-client' };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const response = (status: number) => new Response(null, { status });

const TITLE = '今天先吃哪一樣，打開就知道。';
const INVITE_TITLE = '家人邀請你一起管理冰箱';
const INVITE_LEDE = '收到家庭邀請，請使用受邀的 Google 帳號登入。';
const SCENES = ['效期紅綠燈提醒', '採買清單一鍵轉庫存', '全家即時共用'];
const FOOTER = '鮮日子 Fresh Days · 支援加入手機主畫面 · 資料僅家庭成員可見';
const OFFLINE = '目前沒有網路。連上網路後，就能用 Google 登入。';

/** The GIS stand-in of AuthApp.test; `cancel` renders the button but never answers, like closing the account chooser. */
function installGoogle({ cancel = false } = {}) {
  let receiveCredential: (response: { credential: string }) => void;
  const initialize = vi.fn(({ callback }) => { receiveCredential = callback; });
  const renderButton = vi.fn((node: HTMLElement) => {
    const button = document.createElement('button');
    button.textContent = '使用 Google 登入';
    button.onclick = () => { if (!cancel) receiveCredential({ credential: 'google-token' }); };
    node.append(button);
  });
  vi.stubGlobal('google', { accounts: { id: { initialize, renderButton } } });
}

/** Startup answers "phase two, signed out"; `google` answers the credential POST. */
function stubFetch(google: () => Promise<Response> = async () => json(signedIn)) {
  const fetcher = vi.fn(async (path: string) => {
    switch (path) {
      case '/api/auth/config': return json(phaseTwo);
      case '/api/auth/session': return response(401);
      case '/api/auth/google': return google();
      default: return json([]);
    }
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

const setOnline = (online: boolean) => Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });
const signInRegion = () => document.querySelector<HTMLElement>('.landing-signin')!;
const notice = () => signInRegion().querySelector<HTMLElement>('.notice')!;
const offlineNote = () => signInRegion().querySelector<HTMLElement>('.landing-offline')!;
const gis = () => document.querySelector<HTMLElement>('.landing-gis')!;

beforeEach(() => history.replaceState(null, '', '/'));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setOnline(true);
  sessionStorage.clear();
  localStorage.clear();
  history.replaceState(null, '', '/');
});

test('the general landing page shows the headline, the fridge-door preview, three scenes and the one-line footer', async () => {
  installGoogle();
  stubFetch();
  render(<AuthApp />);

  expect(await screen.findByRole('heading', { level: 1, name: TITLE })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '登入' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { level: 2, name: '冰箱裡的日常小事，鮮日子幫你記著' })).toBeInTheDocument();
  expect(screen.getAllByRole('heading', { level: 3 }).map(heading => heading.textContent)).toEqual(SCENES);
  expect(screen.getByRole('contentinfo').querySelector('p')!.textContent).toBe(FOOTER);
  expect(screen.getByText('用 Google 帳號登入，不必另外記密碼。')).toBeInTheDocument();
  expect(screen.queryByText(INVITE_LEDE)).not.toBeInTheDocument();
  expect(document.querySelector('.landing')).toHaveAttribute('data-mode', 'general');

  const door = document.querySelector('.landing-door')!;
  expect(door).toHaveAttribute('aria-hidden', 'true');
  expect(door).toHaveTextContent('鮮奶');
  const minis = document.querySelectorAll('.scene-mini');
  expect(minis).toHaveLength(3);
  minis.forEach(mini => expect(mini).toHaveAttribute('aria-hidden', 'true'));
  // The miniatures only illustrate: nothing in them can be focused or pressed.
  for (const preview of [door, ...minis]) expect(preview.querySelector('button, a, input, [tabindex]')).toBeNull();

  expect(document.body.textContent).not.toMatch(/MCP|LINE/);
  // The first interactive element on the page is the Google button inside the sign-in region.
  expect(await within(signInRegion()).findByRole('button', { name: '使用 Google 登入' })).toBe(screen.getAllByRole('button')[0]);
});

test.each(['/#invite=', '/#invite'])('%s has no invitation: the general landing page, and no invite card after signing in', async (url) => {
  history.replaceState(null, '', url);
  installGoogle();
  stubFetch();
  render(<AuthApp />);

  expect(await screen.findByRole('heading', { level: 1, name: TITLE })).toBeInTheDocument();
  expect(screen.queryByText(INVITE_LEDE)).not.toBeInTheDocument();
  expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(3);

  await userEvent.setup().click(await screen.findByRole('button', { name: '使用 Google 登入' }));
  expect(await screen.findByRole('link', { name: '家庭' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '接受家庭邀請' })).not.toBeInTheDocument();
});

test('an invitation link narrows the page to the invite card, without the preview or the scenes', async () => {
  history.replaceState(null, '', '/#invite=abc');
  installGoogle();
  stubFetch();
  render(<AuthApp />);

  expect(await screen.findByRole('heading', { level: 1, name: INVITE_TITLE })).toBeInTheDocument();
  expect(screen.getByText(INVITE_LEDE)).toBeInTheDocument();
  expect(screen.getAllByRole('listitem').map(item => item.textContent)).toEqual([
    '用受邀的 Google 帳號登入', '按「接受家庭邀請」', '和家人共用冰箱庫存與採買清單',
  ]);
  expect(screen.getByText('登入後若顯示無法接受，請確認邀請連結，或換成受邀的 Google 帳號再試一次。')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '登入' })).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: '效期紅綠燈提醒' })).toBeNull();
  expect(screen.queryByRole('heading', { name: TITLE })).toBeNull();
  expect(document.querySelector('.landing-door')).toBeNull();
  expect(document.querySelector('.landing-scenes')).toBeNull();
  expect(document.querySelector('.landing')).toHaveAttribute('data-mode', 'invite');
  expect(screen.getByRole('contentinfo').querySelector('p')!.textContent).toBe(FOOTER);
  expect(document.body.textContent).not.toMatch(/MCP|LINE/);

  await userEvent.setup().click(await screen.findByRole('button', { name: '使用 Google 登入' }));
  expect(await screen.findByRole('button', { name: '接受家庭邀請' })).toBeInTheDocument();
});

test('signing in shows progress in the notice, locks the Google button, and fails in the same live region', async () => {
  installGoogle();
  let reject!: (reason: unknown) => void;
  stubFetch(() => new Promise((_, fail) => { reject = fail; }));
  render(<AuthApp />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: '使用 Google 登入' }));

  const region = notice();
  expect(region).toHaveTextContent('正在登入，請稍候…');
  expect(region).toHaveAttribute('data-tone', 'progress');
  expect(region.querySelector('.spinner')).toHaveAttribute('aria-hidden', 'true');
  expect(gis()).toHaveAttribute('inert');
  expect(gis()).toHaveAttribute('aria-busy', 'true');

  await act(async () => reject(new TypeError('Failed to fetch')));
  expect(await screen.findByText('Google 登入失敗，請再試一次。')).toBe(region);
  expect(notice()).toBe(region);
  expect(region).toHaveAttribute('data-tone', 'error');
  expect(gis()).not.toHaveAttribute('inert');
  expect(gis()).not.toHaveAttribute('aria-busy');
});

test.each([
  ['/', TITLE],
  ['/#invite=abc', INVITE_TITLE],
])('closing the Google account chooser on %s changes nothing', async (url, title) => {
  history.replaceState(null, '', url);
  installGoogle({ cancel: true });
  const fetcher = stubFetch();
  render(<AuthApp />);
  await userEvent.setup().click(await screen.findByRole('button', { name: '使用 Google 登入' }));

  expect(fetcher).not.toHaveBeenCalledWith('/api/auth/google', expect.anything());
  expect(screen.getByRole('heading', { level: 1, name: title })).toBeInTheDocument();
  expect(gis()).not.toHaveAttribute('inert');
  expect(gis()).not.toHaveAttribute('aria-busy');
  expect(screen.queryByText('正在登入，請稍候…')).not.toBeInTheDocument();
  expect(notice()).toBeEmptyDOMElement();
  expect(notice()).not.toHaveAttribute('data-tone');
  expect(location.hash).toBe(url === '/' ? '' : '#invite=abc');
  if (url !== '/') expect(screen.getByText(INVITE_LEDE)).toBeInTheDocument();
});

test.each([
  ['/', TITLE],
  ['/#invite=abc', INVITE_TITLE],
])('an expired session on %s returns to the landing page with a warning notice', async (url, title) => {
  history.replaceState(null, '', url);
  installGoogle();
  stubFetch();
  render(<AuthApp />);
  await userEvent.setup().click(await screen.findByRole('button', { name: '使用 Google 登入' }));
  expect(await screen.findByRole('link', { name: '家庭' })).toBeInTheDocument();

  act(() => { window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)); });
  expect(await screen.findByRole('heading', { level: 1, name: title })).toBeInTheDocument();
  expect(screen.getByText('登入已過期，請重新登入。')).toBe(notice());
  expect(notice()).toHaveAttribute('data-tone', 'warn');
  if (url !== '/') expect(screen.getByText(INVITE_LEDE)).toBeInTheDocument();
});

test('other notices keep the default information style', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    switch (path) {
      case '/api/auth/config': return json(phaseTwo);
      case '/api/auth/session': return json(signedIn);
      case '/api/auth/account?confirm=true': return response(204);
      default: return json([]);
    }
  }));
  history.replaceState(null, '', '/household');
  installGoogle();
  const user = userEvent.setup();
  render(<AuthApp />);
  await user.click(await screen.findByRole('button', { name: '刪除個人帳號' }));
  await user.click(screen.getByRole('button', { name: '確認刪除個人帳號' }));

  expect(await screen.findByText('已刪除鮮日子帳號。')).toBe(notice());
  expect(notice()).not.toHaveAttribute('data-tone');
});

test.each(['/', '/#invite=abc'])('on %s the landing page says it is offline after a successful start, and clears it when back online', async (url) => {
  history.replaceState(null, '', url);
  installGoogle();
  const fetcher = stubFetch();
  setOnline(false);
  render(<AuthApp />);

  expect(await screen.findByText(OFFLINE)).toBeInTheDocument();
  expect(offlineNote()).toHaveAttribute('role', 'status');
  expect(offlineNote().querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  expect(await screen.findByRole('button', { name: '使用 Google 登入' })).toBeInTheDocument();
  const requests = fetcher.mock.calls.length;

  setOnline(true);
  act(() => { window.dispatchEvent(new Event('online')); });
  expect(screen.queryByText(OFFLINE)).not.toBeInTheDocument();
  expect(offlineNote()).toBeEmptyDOMElement();

  act(() => { window.dispatchEvent(new Event('offline')); });
  expect(screen.getByText(OFFLINE)).toBeInTheDocument();
  act(() => { window.dispatchEvent(new Event('online')); });
  expect(offlineNote()).toBeEmptyDOMElement();
  expect(fetcher).toHaveBeenCalledTimes(requests);
});

test('going offline while the landing page is shown leaves the notice untouched', async () => {
  installGoogle();
  stubFetch(async () => response(500));
  render(<AuthApp />);
  await userEvent.setup().click(await screen.findByRole('button', { name: '使用 Google 登入' }));
  expect(await screen.findByText('Google 登入失敗，請再試一次。')).toBe(notice());

  act(() => { window.dispatchEvent(new Event('offline')); });
  expect(screen.getByText(OFFLINE)).toBeInTheDocument();
  expect(notice()).toHaveTextContent('Google 登入失敗，請再試一次。');
});

test('both live regions start empty but stay in the page as status regions', async () => {
  installGoogle();
  stubFetch();
  render(<AuthApp />);
  await screen.findByRole('heading', { level: 1, name: TITLE });

  for (const region of [notice(), offlineNote()]) {
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toBeEmptyDOMElement();
  }
  expect(within(signInRegion()).getAllByRole('status')).toEqual([offlineNote(), notice()]);
});

test('a Google script that fails to load replaces the empty button slot with an error and a retry', async () => {
  stubFetch();
  render(<AuthApp />);
  await screen.findByRole('heading', { level: 1, name: TITLE });
  // The stylesheet hides the empty slot with this selector once the error follows it (the stylesheet avoids the has pseudo-class).
  const hidden = '.landing-gis > div:first-child:not(:only-child)';
  const slot = gis().firstElementChild!;
  expect(slot.matches(hidden)).toBe(false);

  // The script tag is added by an effect, which may run after the heading is on screen.
  const script = await waitFor(() => {
    const tag = document.head.querySelector<HTMLScriptElement>('script[src="https://accounts.google.com/gsi/client"]');
    expect(tag?.onerror).toBeTypeOf('function');
    return tag!;
  });
  act(() => { script.onerror!(new Event('error')); });
  expect(within(gis()).getByRole('alert')).toHaveTextContent('無法載入 Google 登入，請再試一次。');
  expect(slot.matches(hidden)).toBe(true);

  installGoogle();
  await userEvent.setup().click(within(gis()).getByRole('button', { name: '重試' }));
  expect(await screen.findByRole('button', { name: '使用 Google 登入' })).toBeInTheDocument();
  expect(slot.matches(hidden)).toBe(false);
});

test('the startup card is centred while connecting and when the start fails', async () => {
  let fail!: (reason: unknown) => void;
  vi.stubGlobal('fetch', vi.fn(() => new Promise((_, reject) => { fail = reject; })));
  render(<AuthApp />);
  expect(screen.getByRole('status')).toHaveTextContent('正在連線…');
  expect(screen.getByRole('main')).toHaveClass('app-shell', 'startup');

  await act(async () => fail(new Error('HTTP 503')));
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('無法連線到鮮日子。'));
  expect(screen.getByRole('main')).toHaveClass('app-shell', 'startup');
  expect(screen.getByRole('button', { name: '重試' })).toBeInTheDocument();
});
