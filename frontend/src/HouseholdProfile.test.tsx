// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import AuthApp from './AuthApp';
import { NETWORK_ERROR_EVENT, UNAUTHORIZED_EVENT } from './network';

type Call = { method: string; path: string; body?: Record<string, unknown>; init?: RequestInit };
type Row = { userId: string; email: string; role: string; displayName?: string; avatarId?: string; roleLabel?: string | null };

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const empty = (status: number) => new Response(null, { status });
const phaseTwo = { mode: 'phase-two', googleClientId: 'client' };
const aoi = { userId: 'aoi', email: 'aoi@example.com', canClaimLegacy: false, displayName: '小葵', avatarId: 'milk' } as Record<string, unknown>;
const ownRow = (role: string, extra: Partial<Row> = {}): Row =>
  ({ userId: 'aoi', email: 'aoi@example.com', role, displayName: '小葵', avatarId: 'milk', roleLabel: null, ...extra });
const kazu: Row = { userId: 'kazu', email: 'kazu@example.com', role: 'member', displayName: '阿和', avatarId: 'egg', roleLabel: '爸爸' };

/** A fake API routed by method and path; `handle` answers first when it returns something. */
function serve() {
  const server = {
    session: { ...aoi } as Record<string, unknown> | null,
    households: [{ id: 'home', name: '木村家的冰箱', role: 'owner' }, { id: 'cottage', name: '台中小屋', role: 'member' }],
    members: { home: [ownRow('owner'), kazu], cottage: [ownRow('member'), { ...kazu, role: 'owner' }] } as Record<string, Row[]>,
    calls: [] as Call[],
    handle: undefined as undefined | ((call: Call) => Response | Promise<Response> | undefined),
  };
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? 'GET', path, init, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined };
    server.calls.push(call);
    const custom = server.handle?.(call);
    if (custom) return custom;
    const key = `${call.method} ${path}`;
    if (key === 'GET /api/auth/config') return json(phaseTwo);
    if (key === 'GET /api/auth/session') return server.session ? json(server.session) : empty(401);
    if (key === 'POST /api/auth/logout') return empty(204);
    if (key === 'GET /api/households') return json(server.households);
    if (key === 'PUT /api/auth/profile') {
      Object.assign(server.session!, call.body);
      return json({ id: server.session!.userId, email: server.session!.email, ...call.body });
    }
    const roster = /^\/api\/households\/([^/]+)\/members$/.exec(path);
    if (roster && call.method === 'GET') return json(server.members[roster[1]]);
    if (/\/(inventory|shopping|invitations|oauth-grants|mcp-tokens)$/.test(path)) return json([]);
    throw new Error(`unexpected ${key}`);
  });
  vi.stubGlobal('fetch', fetcher);
  return server;
}
/** A session read made for the profile (the OAuth card's own check sends method GET and a signal). */
const isProfileRead = (call: Call) => call.path === '/api/auth/session' && !call.init?.signal && !call.init?.method;
const profileReads = (server: ReturnType<typeof serve>) => server.calls.filter(isProfileRead);
const puts = (server: ReturnType<typeof serve>, path = '/api/auth/profile') => server.calls.filter((call) => call.method === 'PUT' && call.path === path);
const accountCard = async () => (await screen.findByRole('heading', { name: '帳號' })).closest('section')!;
const ownListItem = async () => (await screen.findByText('aoi@example.com', { selector: 'li p' })).closest('li')!;
const confirmAnswer = (answer: boolean) => vi.spyOn(window, 'confirm').mockReturnValue(answer);

function installGoogle() {
  let callback: (response: { credential: string }) => void;
  vi.stubGlobal('google', { accounts: { id: {
    initialize: (options: { callback: typeof callback }) => { callback = options.callback; },
    renderButton: (root: HTMLElement) => {
      const button = document.createElement('button');
      button.textContent = '使用 Google 登入';
      button.onclick = () => callback({ credential: 'google-test' });
      root.append(button);
    },
  } } });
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

test('the account shows the portrait, name and read-only e-mail, and saves a new portrait chosen with the keyboard', async () => {
  const server = serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  expect(within(account).getByText('小葵', { selector: 'strong' })).toBeInTheDocument();
  expect(within(account).getByText('aoi@example.com').tagName).toBe('P');
  expect(within(account).getByText('Google 帳號')).toBeInTheDocument();
  expect(within(account).getByText('名稱和大頭貼會套用到所有家庭。')).toBeInTheDocument();
  expect(account.querySelector('svg.portrait circle')).toHaveAttribute('fill', '#d8eaf0');
  expect(within(await ownListItem()).getByText('小葵', { selector: 'strong' })).toBeInTheDocument();

  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  const field = within(account).getByLabelText('顯示名稱');
  expect(field).toHaveFocus();
  expect(field).toHaveValue('小葵');
  expect(field).toBeRequired();
  expect(field.tagName).toBe('TEXTAREA');
  expect(within(account).getByText('2 / 40 字')).toBeInTheDocument();
  const group = within(account).getByRole('radiogroup', { name: '選擇大頭貼' });
  const radios = within(group).getAllByRole('radio');
  expect(radios.map((radio) => radio.textContent)).toEqual(['飯糰', '鮮奶', '雞蛋', '番茄', '高麗菜']);
  expect(within(group).getByRole('radio', { name: '鮮奶' })).toHaveAttribute('aria-checked', 'true');
  expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, 0, -1, -1, -1]);

  await user.tab();
  expect(within(group).getByRole('radio', { name: '鮮奶' })).toHaveFocus();
  await user.keyboard('{ArrowRight}');
  expect(within(group).getByRole('radio', { name: '雞蛋' })).toHaveFocus();
  expect(within(group).getByRole('radio', { name: '雞蛋' })).toHaveAttribute('aria-checked', 'true');
  await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}');
  expect(within(group).getByRole('radio', { name: '飯糰' })).toHaveFocus();
  await user.keyboard('{ArrowLeft}');
  expect(within(group).getByRole('radio', { name: '高麗菜' })).toHaveFocus();
  await user.keyboard('{ArrowUp}{Home}');
  expect(within(group).getByRole('radio', { name: '番茄' })).toHaveAttribute('aria-checked', 'true');
  // Space picks without sending anything.
  await user.keyboard(' ');
  expect(puts(server)).toHaveLength(0);

  await user.clear(field);
  await user.type(field, '  小葵ちゃん  {Enter}');
  expect(await within(account).findByText('個人資料已儲存，已套用到所有家庭。')).toBeInTheDocument();
  expect(puts(server).map((call) => call.body)).toEqual([{ displayName: '小葵ちゃん', avatarId: 'tomato' }]);
  expect(within(account).getByRole('button', { name: '編輯個人資料' })).toHaveFocus();
  expect(within(account).getByText('小葵ちゃん', { selector: 'strong' })).toBeInTheDocument();
  expect(account.querySelector('svg.portrait circle')).toHaveAttribute('fill', '#ffe1d1');
  const row = await ownListItem();
  expect(within(row).getByText('小葵ちゃん', { selector: 'strong' })).toBeInTheDocument();
  expect(row.querySelector('svg.portrait circle')).toHaveAttribute('fill', '#ffe1d1');
  expect(document.querySelector('.household-settings [aria-live=polite]')).toHaveTextContent('個人資料已儲存，已套用到所有家庭。');

  // Opening an editor again empties the message, so the next save is announced afresh.
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  expect(document.querySelector('.household-settings [aria-live=polite]')).toBeEmptyDOMElement();
  await user.click(within(account).getByRole('button', { name: '取消' }));
  expect(within(account).getByRole('button', { name: '編輯個人資料' })).toHaveFocus();
});

test.each([
  ['40 emoji', '😀'.repeat(40), true],
  ['41 emoji', '😀'.repeat(41), false],
  ['39 characters and one emoji', '字'.repeat(39) + '😀', true],
  ['40 characters and one emoji', '字'.repeat(40) + '😀', false],
  ['20 e with a combining accent', 'é'.repeat(20), true],
  ['20 e with a combining accent and one more', 'é'.repeat(20) + 'e', false],
  ['only spaces', '   ', false],
])('display names count code points like the backend: %s', async (_, value, valid) => {
  const server = serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  const field = within(account).getByLabelText('顯示名稱');
  fireEvent.change(field, { target: { value } });
  expect(field).toHaveValue(value);
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  if (valid) {
    expect(await within(account).findByText('個人資料已儲存，已套用到所有家庭。')).toBeInTheDocument();
    expect(puts(server)[0].body).toEqual({ displayName: value.trim(), avatarId: 'milk' });
  } else {
    expect(within(account).getByRole('alert')).toHaveTextContent('請輸入顯示名稱（1–40 字）。');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveFocus();
    expect(field.getAttribute('aria-describedby')).toContain(within(account).getByRole('alert').id);
    expect(puts(server)).toHaveLength(0);
    // Typing again clears the mark without announcing each key.
    await user.type(field, 'x');
    expect(field).not.toHaveAttribute('aria-invalid');
    expect(within(account).queryByRole('alert')).toBeNull();
  }
});

test.each(['line\nbreak', 'nul\u0000'])('line breaks and NUL are refused without cutting text: %j', async (value) => {
  const server = serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  fireEvent.change(within(account).getByLabelText('顯示名稱'), { target: { value } });
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  expect(within(account).getByRole('alert')).toHaveTextContent('請移除換行或無效字元。');
  expect(puts(server)).toHaveLength(0);
});

test('a profile save keeps the draft through 400, a server error and a retry, and blocks other writes meanwhile', async () => {
  const server = serve();
  const answers = [json({}, 400), json({}, 503)];
  let finish!: (response: Response) => void;
  server.handle = (call) => {
    if (call.method !== 'PUT') return undefined;
    return answers.shift() ?? new Promise<Response>((resolve) => { finish = resolve; });
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  const field = within(account).getByLabelText('顯示名稱');
  await user.type(field, '!');
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  expect(await within(account).findByRole('alert')).toHaveTextContent('請檢查輸入內容後再試一次。');
  expect(field).toHaveFocus();
  expect(field).toHaveValue('小葵!');

  await user.click(within(account).getByRole('button', { name: '儲存' }));
  const failure = await within(account).findByText('無法儲存個人資料，請再試一次。');
  expect(failure).toHaveFocus();
  // Typing after a failure keeps the message until the next attempt.
  await user.type(field, '?');
  expect(within(account).getByText('無法儲存個人資料，請再試一次。')).toBeInTheDocument();
  const retry = within(account).getByRole('button', { name: '重試' });
  await user.click(retry);
  expect(retry).toHaveTextContent('儲存中…');
  expect(retry).toBeDisabled();
  expect(field).toBeDisabled();
  expect(within(account).getByRole('button', { name: '取消' })).toBeDisabled();
  expect(within(account).getByRole('radio', { name: '番茄' })).toBeDisabled();
  expect(field.closest('form')).toHaveAttribute('aria-busy', 'true');
  expect(field.closest('form')).toHaveFocus();
  expect(screen.getByLabelText('目前家庭')).toBeDisabled();
  expect(screen.getByRole('button', { name: '登出' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '刪除家庭' })).toBeDisabled();
  await act(async () => finish(json({ id: 'aoi', email: 'aoi@example.com', displayName: '小葵!?', avatarId: 'milk' })));
  expect(await within(account).findByText('小葵!?', { selector: 'strong' })).toBeInTheDocument();
  expect(screen.getByLabelText('目前家庭')).toBeEnabled();
  expect(puts(server)).toHaveLength(3);
});

test('a profile 403 checks the sign-in again and keeps the draft; a 401 signs out', async () => {
  const server = serve();
  const answers = [empty(403), empty(401)];
  server.handle = (call) => call.method === 'PUT' ? answers.shift() : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  await user.type(within(account).getByLabelText('顯示名稱'), '!');
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  expect(await within(account).findByText('無法儲存個人資料，請再試一次。')).toBeInTheDocument();
  expect(within(account).getByLabelText('顯示名稱')).toHaveValue('小葵!');
  await waitFor(() => expect(profileReads(server)).toHaveLength(1));

  await user.click(within(account).getByRole('button', { name: '重試' }));
  expect(await screen.findByRole('heading', { name: '登入' })).toBeInTheDocument();
  expect(screen.getByText('登入已過期，請重新登入。')).toBeInTheDocument();
});

test('a profile 403 whose sign-in check cannot reach the server takes the page offline', async () => {
  const server = serve();
  server.handle = (call) => {
    if (call.method === 'PUT') return empty(403);
    if (isProfileRead(call)) throw new TypeError('Failed to fetch');
    return undefined;
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  expect(await screen.findByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
});

/** Counts the app-wide events fired from now on. */
function countEvents() {
  const counts = { unauthorized: 0, networkError: 0 };
  const unauthorized = () => { counts.unauthorized++; };
  const networkError = () => { counts.networkError++; };
  window.addEventListener(UNAUTHORIZED_EVENT, unauthorized);
  window.addEventListener(NETWORK_ERROR_EVENT, networkError);
  onTestFinished(() => {
    window.removeEventListener(UNAUTHORIZED_EVENT, unauthorized);
    window.removeEventListener(NETWORK_ERROR_EVENT, networkError);
  });
  return counts;
}

/** Opens the profile editor, types into the name and sends it; the PUT waits for `answer`. */
async function sendProfile(server: ReturnType<typeof serve>) {
  let answer!: (response: Response) => void;
  const pending = server.handle;
  server.handle = (call) => call.method === 'PUT' && call.path === '/api/auth/profile'
    ? new Promise<Response>((resolve) => { answer = resolve; }) : pending?.(call);
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  await user.type(within(account).getByLabelText('顯示名稱'), '!');
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  await waitFor(() => expect(answer).toBeDefined());
  return (response: Response) => answer(response);
}

test.each(['offline', 'online'])('a profile 403 answered after going offline (%s by then) checks no sign-in and shows nothing', async (when) => {
  const server = serve();
  const refuse = await sendProfile(server);
  const events = countEvents();
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  expect(await screen.findByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  if (when === 'online') {
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await accountCard();
  }
  const reads = profileReads(server).length;
  await act(async () => refuse(empty(403)));

  if (when === 'offline') {
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await accountCard();
  }
  const account = await accountCard();
  await waitFor(() => expect(within(account).getByRole('button', { name: '編輯個人資料' })).toBeEnabled());
  expect(within(account).queryByText('無法儲存個人資料，請再試一次。')).toBeNull();
  expect(profileReads(server)).toHaveLength(reads);
  expect(events).toEqual({ unauthorized: 0, networkError: 0 });
});

test('a profile 403 answered after signing out checks no sign-in', async () => {
  const server = serve();
  const refuse = await sendProfile(server);
  act(() => { window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)); });
  expect(await screen.findByRole('heading', { name: '登入' })).toBeInTheDocument();
  const reads = profileReads(server).length;
  await act(async () => refuse(empty(403)));
  expect(profileReads(server)).toHaveLength(reads);
  expect(screen.getByText('登入已過期，請重新登入。')).toBeInTheDocument();
});

test('a sign-in check answered 401 after going offline does not sign the app out', async () => {
  const server = serve();
  let answerCheck!: (response: Response) => void;
  server.handle = (call) => isProfileRead(call) ? new Promise<Response>((resolve) => { answerCheck = resolve; }) : undefined;
  const refuse = await sendProfile(server);
  await act(async () => refuse(empty(403)));
  await waitFor(() => expect(answerCheck).toBeDefined());
  const events = countEvents();
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  expect(await screen.findByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  await act(async () => answerCheck(empty(401)));
  expect(events.unauthorized).toBe(0);
  await act(async () => { window.dispatchEvent(new Event('online')); });
  expect(await accountCard()).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: '登入' })).toBeNull();
});

test('a profile 403 whose sign-in check is answered 401 signs out', async () => {
  const server = serve();
  server.handle = (call) => isProfileRead(call) ? empty(401) : undefined;
  const refuse = await sendProfile(server);
  await act(async () => refuse(empty(403)));
  expect(await screen.findByRole('heading', { name: '登入' })).toBeInTheDocument();
  expect(screen.getByText('登入已過期，請重新登入。')).toBeInTheDocument();
});

test('a sign-in check that cannot reach the server after signing out takes nothing offline', async () => {
  const server = serve();
  let failCheck!: () => void;
  server.handle = (call) => isProfileRead(call)
    ? new Promise<Response>((_, reject) => { failCheck = () => reject(new TypeError('Failed to fetch')); }) : undefined;
  const refuse = await sendProfile(server);
  await act(async () => refuse(empty(403)));
  await waitFor(() => expect(failCheck).toBeDefined());
  act(() => { window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)); });
  expect(await screen.findByRole('heading', { name: '登入' })).toBeInTheDocument();
  const events = countEvents();
  await act(async () => failCheck());
  expect(events).toEqual({ unauthorized: 0, networkError: 0 });
});

test('a sign-in check that fails without a network error changes nothing', async () => {
  const server = serve();
  server.handle = (call) => {
    if (isProfileRead(call)) throw new DOMException('aborted', 'AbortError');
    return undefined;
  };
  const refuse = await sendProfile(server);
  const events = countEvents();
  await act(async () => refuse(empty(403)));
  const account = await accountCard();
  expect(await within(account).findByText('無法儲存個人資料，請再試一次。')).toBeInTheDocument();
  await waitFor(() => expect(profileReads(server)).toHaveLength(1));
  expect(events).toEqual({ unauthorized: 0, networkError: 0 });
  expect(screen.queryByRole('heading', { name: '家庭設定需要網路連線' })).toBeNull();
});

test('a profile save that cannot reach the server takes the household page offline without an inline error', async () => {
  const server = serve();
  server.handle = (call) => {
    if (call.method === 'PUT') throw new TypeError('Failed to fetch');
    return undefined;
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  expect(await screen.findByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  expect(screen.queryByText('無法儲存個人資料，請再試一次。')).toBeNull();
});

test('a body that is not JSON is a failure the family can retry once the session shows the save did not land', async () => {
  const server = serve();
  server.handle = (call) => call.method === 'PUT' ? new Response('<html>', { status: 200 }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  await user.type(within(account).getByLabelText('顯示名稱'), '醬');
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  expect(await within(account).findByText('無法儲存個人資料，請再試一次。')).toBeInTheDocument();
  // The session was read back before offering the retry, and it still has the old name.
  expect(server.calls.filter((call) => call.path === '/api/auth/session' && call.init?.cache === 'no-store' && call.init.signal)).not.toHaveLength(0);
});

test('a profile answer for another account keeps the draft and fails, and one after signing out changes nothing', async () => {
  const server = serve();
  let finish!: (response: Response) => void;
  const answers: (Response | Promise<Response>)[] = [json({ id: 'someone-else', email: 'x@example.com', displayName: '別人', avatarId: 'egg' })];
  server.handle = (call) => call.method === 'PUT'
    ? answers.shift() ?? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  let account = await accountCard();
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  await user.type(within(account).getByLabelText('顯示名稱'), 'X');
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  expect(await within(account).findByText('無法儲存個人資料，請再試一次。')).toBeInTheDocument();
  expect(within(account).getByLabelText('顯示名稱')).toHaveValue('小葵X');
  expect(within(account).getByText('小葵', { selector: 'strong' })).toBeInTheDocument();
  expect(screen.queryByText('別人')).toBeNull();
  expect(screen.queryByText('個人資料已儲存，已套用到所有家庭。')).toBeNull();

  await user.click(within(account).getByRole('button', { name: '重試' }));
  act(() => { window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)); });
  expect(await screen.findByRole('heading', { name: '登入' })).toBeInTheDocument();
  await act(async () => finish(json({ id: 'aoi', email: 'aoi@example.com', displayName: '晚到', avatarId: 'egg' })));
  expect(screen.queryByText('晚到')).toBeNull();
});

test.each([
  ['without a display name', { avatarId: 'egg' }],
  ['with an empty display name', { displayName: '', avatarId: 'egg' }],
  ['with a display name too long', { displayName: '名'.repeat(41), avatarId: 'egg' }],
  ['without a portrait', { displayName: '別人' }],
  ['with an unknown portrait', { displayName: '別人', avatarId: 'pizza' }],
])('a profile answer for this account %s cannot be applied: the draft stays and it fails', async (_case, fields) => {
  const server = serve();
  const answers = [json({ id: 'aoi', email: 'aoi@example.com', ...fields })];
  server.handle = (call) => call.method === 'PUT' ? answers.shift() : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  await user.type(within(account).getByLabelText('顯示名稱'), 'X');
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  expect(await within(account).findByText('無法儲存個人資料，請再試一次。')).toHaveFocus();
  expect(within(account).getByLabelText('顯示名稱')).toHaveValue('小葵X');
  expect(within(account).getByText('小葵', { selector: 'strong' })).toBeInTheDocument();
  expect(screen.queryByText('別人')).toBeNull();
  expect(screen.queryByText('個人資料已儲存，已套用到所有家庭。')).toBeNull();

  // Retried, a whole answer is saved as usual.
  await user.click(within(account).getByRole('button', { name: '重試' }));
  expect(await within(account).findByText('個人資料已儲存，已套用到所有家庭。')).toBeInTheDocument();
  expect(within(account).getByText('小葵X', { selector: 'strong' })).toBeInTheDocument();
  expect(puts(server)).toHaveLength(2);
});

test('a complete Google answer is ready at once; a partial one reads the session once before the profile can be edited', async () => {
  installGoogle();
  const server = serve();
  server.session = null;
  let finishRead!: (response: Response) => void;
  server.handle = (call) => {
    if (call.method === 'POST' && call.path === '/api/auth/google') {
      server.session = { ...aoi };
      return json({ userId: 'aoi', email: 'aoi@example.com', canClaimLegacy: false });
    }
    if (isProfileRead(call) && server.session) {
      return new Promise<Response>((resolve) => { finishRead = resolve; });
    }
    return undefined;
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await user.click(await screen.findByRole('button', { name: '使用 Google 登入' }));
  const account = await accountCard();
  expect(within(account).getByRole('status')).toHaveTextContent('正在載入個人資料…');
  expect(within(account).getByText('aoi@example.com')).toBeInTheDocument();
  expect(within(account).queryByRole('button', { name: '編輯個人資料' })).toBeNull();
  // Meanwhile the roster's own row keeps the server's copy: no stand-in flashes there.
  const row = await ownListItem();
  expect(within(row).getByText('小葵', { selector: 'strong' })).toBeInTheDocument();
  expect(puts(server)).toHaveLength(0);
  await act(async () => finishRead(json({ ...aoi, displayName: '小葵', avatarId: 'cabbage' })));
  expect(await within(account).findByText('小葵', { selector: 'strong' })).toBeInTheDocument();
  expect(account.querySelector('svg.portrait circle')).toHaveAttribute('fill', '#e3edcc');
  expect(profileReads(server)).toHaveLength(1);
});

test('a failed profile read can be retried, and an answer for another account is a failure', async () => {
  installGoogle();
  const server = serve();
  server.session = null;
  const reads = [json({}, 503), json({ ...aoi, userId: 'other' })];
  server.handle = (call) => {
    if (call.method === 'POST' && call.path === '/api/auth/google') {
      server.session = { ...aoi };
      return json({ userId: 'aoi', email: 'aoi@example.com', canClaimLegacy: false, displayName: '', avatarId: 'rice' });
    }
    if (isProfileRead(call) && server.session) return reads.shift();
    return undefined;
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await user.click(await screen.findByRole('button', { name: '使用 Google 登入' }));
  const account = await accountCard();
  expect(await within(account).findByText('無法載入個人資料，請再試一次。')).toHaveAttribute('role', 'alert');
  await user.click(within(account).getByRole('button', { name: '重試' }));
  expect(await within(account).findByText('無法載入個人資料，請再試一次。')).toBeInTheDocument();
  await user.click(within(account).getByRole('button', { name: '重試' }));
  expect(await within(account).findByRole('button', { name: '編輯個人資料' })).toBeInTheDocument();
  // The read kept the fields it confirmed: the portrait is the session's, the name still the account's own row.
  expect(within(account).getByText('小葵', { selector: 'strong' })).toBeInTheDocument();
  expect(account.querySelector('svg.portrait circle')).toHaveAttribute('fill', '#d8eaf0');
});

test.each(['resolve', 'reject'])('a profile read that later %ss after signing out is ignored', async (outcome) => {
  installGoogle();
  const server = serve();
  server.session = null;
  let finish!: (response: Response) => void;
  let fail!: (error: Error) => void;
  server.handle = (call) => {
    if (call.method === 'POST' && call.path === '/api/auth/google') {
      server.session = { ...aoi };
      return json({ userId: 'aoi', email: 'aoi@example.com', canClaimLegacy: false });
    }
    if (isProfileRead(call) && server.session) {
      return new Promise<Response>((resolve, reject) => { finish = resolve; fail = reject; });
    }
    return undefined;
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await user.click(await screen.findByRole('button', { name: '使用 Google 登入' }));
  await accountCard();
  await user.click(screen.getByRole('button', { name: '登出' }));
  expect(await screen.findByRole('heading', { name: '登入' })).toBeInTheDocument();
  await act(async () => {
    if (outcome === 'resolve') finish(json(aoi));
    else fail(new Error('late'));
  });
  expect(screen.getByRole('heading', { name: '登入' })).toBeInTheDocument();
  expect(screen.queryByText('無法載入個人資料，請再試一次。')).toBeNull();
});

test('a session without a portrait uses the own row; with neither, each missing field must be chosen before saving', async () => {
  const server = serve();
  server.session = { userId: 'aoi', email: 'aoi@example.com', canClaimLegacy: false, displayName: '小葵' };
  server.members.home = [ownRow('owner', { avatarId: 'egg' }), kazu];
  server.members.cottage = [{ ...kazu, role: 'owner' }];
  let finishCottage!: (response: Response) => void;
  server.handle = (call) => call.path === '/api/households/cottage/members' && server.households.length === 2
    ? new Promise<Response>((resolve) => { finishCottage = resolve; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  // The own row confirms the portrait the session lacks.
  await waitFor(() => expect(account.querySelector('svg.portrait circle')).toHaveAttribute('fill', '#ffe7bd'));
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  expect(within(account).getByRole('radio', { name: '雞蛋' })).toHaveAttribute('aria-checked', 'true');
  expect(within(account).queryByRole('button', { name: '使用飯糰' })).toBeNull();
  await user.click(within(account).getByRole('button', { name: '取消' }));

  // In 台中小屋 the roster is still loading and has no own row: the portrait cannot be confirmed yet.
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  expect(within(account).getByText('正在確認個人資料…')).toBeInTheDocument();
  const save = within(account).getByRole('button', { name: '儲存' });
  expect(save).toBeDisabled();
  await user.type(within(account).getByLabelText('顯示名稱'), '{Enter}');
  expect(puts(server)).toHaveLength(0);
  await act(async () => finishCottage(json([{ ...kazu, role: 'owner' }])));
  expect(await within(account).findByText('無法確認原有資料，儲存後會套用到所有家庭。')).toBeInTheDocument();
  expect(within(account).queryByRole('button', { name: '使用此名稱' })).toBeNull();
  await user.click(within(account).getByRole('button', { name: '使用飯糰' }));
  expect(within(account).getByRole('radio', { name: '飯糰' })).toHaveFocus();
  expect(within(account).getByRole('radio', { name: '飯糰' })).toHaveAttribute('aria-checked', 'true');
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  expect(await within(account).findByText('個人資料已儲存，已套用到所有家庭。')).toBeInTheDocument();
  expect(puts(server)[0].body).toEqual({ displayName: '小葵', avatarId: 'onigiri' });
});

test('with no household and no profile fields, the stand-ins are used only once chosen', async () => {
  const server = serve();
  server.session = { userId: 'aoi', email: 'aoi.k@example.com', canClaimLegacy: false };
  server.households = [];
  const user = userEvent.setup();
  const confirm = confirmAnswer(false);
  render(<AuthApp />);
  const account = await accountCard();
  expect(within(account).getByText('aoi.k', { selector: 'strong' })).toBeInTheDocument();
  expect(account.querySelector('svg.portrait circle')).toHaveAttribute('fill', '#f5e6cc');
  await user.type(await screen.findByLabelText('家庭名稱'), '新家');
  // Opening the profile keeps the household name being created.
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  expect(confirm).not.toHaveBeenCalled();
  expect(screen.getByLabelText('家庭名稱')).toHaveValue('新家');
  expect(within(account).getByText('無法確認原有資料，儲存後會套用到所有家庭。')).toBeInTheDocument();
  await user.click(within(account).getByRole('button', { name: '使用此名稱' }));
  expect(within(account).getByLabelText('顯示名稱')).toHaveFocus();
  expect(within(account).queryByRole('button', { name: '使用此名稱' })).toBeNull();
  expect(within(account).getByRole('button', { name: '儲存' })).toBeDisabled();
  // Choosing a portrait by clicking it counts as choosing too.
  await user.click(within(account).getByRole('radio', { name: '高麗菜' }));
  expect(within(account).queryByText('無法確認原有資料，儲存後會套用到所有家庭。')).toBeNull();

  // Creating would close the profile draft: kept when the family says no.
  await user.click(screen.getByRole('button', { name: '建立家庭' }));
  expect(confirm).toHaveBeenCalledWith('有尚未儲存的變更，要放棄嗎？');
  expect(within(account).getByRole('radio', { name: '高麗菜' })).toHaveFocus();
  expect(server.calls.filter((call) => call.method === 'POST' && call.path === '/api/households')).toHaveLength(0);
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  expect(await within(account).findByText('個人資料已儲存，已套用到所有家庭。')).toBeInTheDocument();
  expect(puts(server)[0].body).toEqual({ displayName: 'aoi.k', avatarId: 'cabbage' });
  expect(screen.getByLabelText('家庭名稱')).toHaveValue('新家');
});

test('before the household list is read the own row is still on the way: no stand-in is offered until it arrives', async () => {
  const server = serve();
  server.session = { userId: 'aoi', email: 'aoi@example.com', canClaimLegacy: false };
  let finishHouseholds!: (response: Response) => void;
  let finishMembers!: (response: Response) => void;
  server.handle = (call) => {
    if (call.path === '/api/households' && call.method === 'GET' && !finishHouseholds)
      return new Promise<Response>((resolve) => { finishHouseholds = resolve; });
    if (call.path === '/api/households/home/members' && !finishMembers)
      return new Promise<Response>((resolve) => { finishMembers = resolve; });
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  expect(await screen.findByText('正在載入家庭…')).toBeInTheDocument();
  // Not knowing yet whether there is a household is not having none; the account card waits with the household list.
  expect(document.querySelector('.household-chip')).not.toHaveTextContent('尚未建立家庭');
  expect(screen.queryByRole('heading', { name: '帳號' })).toBeNull();

  await act(async () => finishHouseholds(json(server.households)));
  expect(document.querySelector('.household-chip')).toHaveTextContent('木村家的冰箱');
  const account = await accountCard();
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  expect(within(account).getByText('正在確認個人資料…')).toBeInTheDocument();
  expect(within(account).queryByText('無法確認原有資料，儲存後會套用到所有家庭。')).toBeNull();
  expect(within(account).queryByRole('button', { name: '使用此名稱' })).toBeNull();
  expect(within(account).getByRole('button', { name: '儲存' })).toBeDisabled();
  expect(within(account).queryByRole('button', { name: '使用飯糰' })).toBeNull();
  await act(async () => finishMembers(json([ownRow('owner'), kazu])));
  await waitFor(() => expect(within(account).getByLabelText('顯示名稱')).toHaveValue('小葵'));
  expect(within(account).getByRole('radio', { name: '鮮奶' })).toHaveAttribute('aria-checked', 'true');
  expect(within(account).queryByText('正在確認個人資料…')).toBeNull();
  expect(within(account).queryByRole('button', { name: '使用此名稱' })).toBeNull();
  expect(within(account).queryByRole('button', { name: '使用飯糰' })).toBeNull();
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  expect(await within(account).findByText('個人資料已儲存，已套用到所有家庭。')).toBeInTheDocument();
  expect(puts(server)[0].body).toEqual({ displayName: '小葵', avatarId: 'milk' });
});

test('a household list that fails before it is ever read hides the account card until a retry reads it', async () => {
  const server = serve();
  server.session = { userId: 'aoi', email: 'aoi.k@example.com', canClaimLegacy: true };
  server.handle = (call) => call.path === '/api/households' && call.method === 'GET' ? empty(500) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  expect(await screen.findByText('無法載入家庭')).toBeInTheDocument();
  expect(document.querySelector('.household-chip')).not.toHaveTextContent('尚未建立家庭');
  // Neither the account (its editor, sign-out and deletion) nor claiming shows on a household list that is not verified.
  expect(screen.queryByRole('heading', { name: '帳號' })).toBeNull();
  expect(screen.queryByRole('button', { name: '登出' })).toBeNull();
  expect(screen.queryByRole('button', { name: '認領舊家庭' })).toBeNull();

  server.handle = undefined;
  await user.click(screen.getByRole('button', { name: '重試' }));
  const account = await accountCard();
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  await waitFor(() => expect(within(account).getByLabelText('顯示名稱')).toHaveValue('小葵'));
  expect(screen.getByRole('button', { name: '認領舊家庭' })).toBeInTheDocument();
});

test('a permission check whose household list fails hides the account card instead of waiting for a roster no longer shown', async () => {
  const server = serve();
  server.session = { userId: 'aoi', email: 'aoi.k@example.com', canClaimLegacy: false };
  let finishMembers!: (response: Response) => void;
  let reads = 0;
  server.handle = (call) => {
    if (call.path === '/api/households/home/members' && !finishMembers)
      return new Promise<Response>((resolve) => { finishMembers = resolve; });
    if (call.path === '/api/households' && call.method === 'GET' && ++reads === 2) return empty(500);
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  await screen.findByLabelText('目前家庭');
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  expect(within(account).getByText('正在確認個人資料…')).toBeInTheDocument();

  // The roster is refused, and the household list read again to check permissions fails too.
  await act(async () => finishMembers(empty(403)));
  expect(await screen.findByText('無法載入家庭')).toBeInTheDocument();
  expect(reads).toBe(2);
  expect(account).not.toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: '帳號' })).toBeNull();
  // Read again, the roster confirms the profile.
  await user.click(screen.getByRole('button', { name: '重試' }));
  const again = await accountCard();
  await user.click(within(again).getByRole('button', { name: '編輯個人資料' }));
  await waitFor(() => expect(within(again).getByLabelText('顯示名稱')).toHaveValue('小葵'));
  expect(within(again).queryByText('正在確認個人資料…')).toBeNull();
});

test('a household list read again that fails while the roster is on the way hides the account card', async () => {
  const server = serve();
  server.session = { userId: 'aoi', email: 'aoi.k@example.com', canClaimLegacy: false };
  let fail = false;
  server.handle = (call) => {
    if (call.path === '/api/households' && call.method === 'GET' && fail) return empty(500);
    if (call.path === '/api/households/home/members') return new Promise<Response>(() => {});
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  await screen.findByLabelText('目前家庭');
  // Reading the household list again succeeds; the next try fails while the roster had not answered yet.
  fail = true;
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  expect(within(account).getByText('正在確認個人資料…')).toBeInTheDocument();
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  await act(async () => { window.dispatchEvent(new Event('online')); });
  expect(await screen.findByText('無法載入家庭')).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: '帳號' })).toBeNull();
  // The reconnect failed on the household list, so a retry reconnects, and the card returns with the list.
  fail = false;
  await user.click(screen.getByRole('button', { name: '重試' }));
  expect(await accountCard()).toBeInTheDocument();
});

test('a roster read again after a transfer that fails no longer confirms the profile with the row it kept', async () => {
  const server = serve();
  server.session = { userId: 'aoi', email: 'aoi.k@example.com', canClaimLegacy: false };
  let transferred = false;
  server.handle = (call) => {
    if (call.method === 'POST' && call.path === '/api/households/home/members/kazu/transfer') {
      transferred = true;
      return empty(204);
    }
    if (call.path === '/api/households/home/members' && transferred) return empty(500);
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  // The own row read as it is now confirms both fields the session lacks.
  await waitFor(() => expect(within(account).getByText('小葵', { selector: 'strong' })).toBeInTheDocument());
  confirmAnswer(true);
  await user.click(screen.getByRole('button', { name: '轉移擁有權' }));
  await user.click(screen.getByRole('button', { name: '確認轉移擁有權' }));
  expect(await screen.findByText('無法載入家庭成員，請再試一次。')).toBeInTheDocument();

  // The kept row is no base any more: each field is a stand-in until the family chooses it.
  await waitFor(() => expect(within(account).queryByText('小葵', { selector: 'strong' })).toBeNull());
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  expect(within(account).getAllByText('無法確認原有資料，儲存後會套用到所有家庭。')).not.toHaveLength(0);
  expect(within(account).getByLabelText('顯示名稱')).toHaveValue('aoi.k');
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  expect(puts(server)).toHaveLength(0);
  await user.click(within(account).getByRole('button', { name: '使用此名稱' }));
  await user.click(within(account).getByRole('button', { name: '使用飯糰' }));
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  expect(await within(account).findByText('個人資料已儲存，已套用到所有家庭。')).toBeInTheDocument();
  expect(puts(server).map((call) => call.body)).toEqual([{ displayName: 'aoi.k', avatarId: 'onigiri' }]);
});

test('a roster that disagrees about the role, or is read again, never lends the account card the row it kept', async () => {
  const server = serve();
  server.session = { userId: 'aoi', email: 'aoi.k@example.com', canClaimLegacy: false };
  // The roster says member while the household list, read again, still says owner: the roster fails with its rows kept.
  server.members.home = [ownRow('member'), { ...kazu, role: 'owner' }];
  let next: ((response: Response) => void) | undefined;
  server.handle = (call) => call.path === '/api/households/home/members' && server.members.home[0].role === 'owner'
    ? new Promise<Response>((resolve) => { next = resolve; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  expect(await screen.findByText('無法載入家庭成員，請再試一次。')).toBeInTheDocument();
  await waitFor(() => expect(within(account).queryByText('小葵', { selector: 'strong' })).toBeNull());
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  expect(within(account).getAllByText('無法確認原有資料，儲存後會套用到所有家庭。')).not.toHaveLength(0);
  expect(within(account).getByLabelText('顯示名稱')).toHaveValue('aoi.k');

  // While the roster is read again the kept row is still no base; the row read as it is now is.
  server.members.home = [ownRow('owner'), kazu];
  await user.click(screen.getByRole('button', { name: '重新載入成員' }));
  expect(within(account).getByText('正在確認個人資料…')).toBeInTheDocument();
  expect(within(account).getByRole('button', { name: '儲存' })).toBeDisabled();
  await act(async () => next!(json(server.members.home)));
  await waitFor(() => expect(within(account).queryByText('正在確認個人資料…')).toBeNull());
  expect(within(account).queryByText('無法確認原有資料，儲存後會套用到所有家庭。')).toBeNull();
  expect(within(account).getByLabelText('顯示名稱')).toHaveValue('小葵');
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  expect(await within(account).findByText('個人資料已儲存，已套用到所有家庭。')).toBeInTheDocument();
  expect(puts(server).map((call) => call.body)).toEqual([{ displayName: '小葵', avatarId: 'milk' }]);
});

test('a portrait confirmed late moves the selection, and focus with it, unless the family already picked one', async () => {
  const server = serve();
  server.session = { userId: 'aoi', email: 'aoi@example.com', canClaimLegacy: false, displayName: '小葵' };
  let finish!: (response: Response) => void;
  server.handle = (call) => call.path === '/api/households/home/members' && !finish
    ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  await user.tab();
  expect(within(account).getByRole('radio', { name: '飯糰' })).toHaveFocus();
  await act(async () => finish(json([ownRow('owner'), kazu])));
  expect(within(account).getByRole('radio', { name: '鮮奶' })).toHaveFocus();
  expect(within(account).getByRole('radio', { name: '鮮奶' })).toHaveAttribute('aria-checked', 'true');
  await user.keyboard('{ArrowRight}');
  expect(within(account).getByRole('radio', { name: '雞蛋' })).toHaveFocus();
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  expect(await within(account).findByText('個人資料已儲存，已套用到所有家庭。')).toBeInTheDocument();
  expect(puts(server)[0].body).toEqual({ displayName: '小葵', avatarId: 'egg' });
});

test('a portrait picked before the own row arrives is kept, and so is a typed name', async () => {
  const server = serve();
  server.session = { userId: 'aoi', email: 'aoi@example.com', canClaimLegacy: false };
  let finish!: (response: Response) => void;
  server.handle = (call) => call.path === '/api/households/home/members' && !finish
    ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  await user.click(within(account).getByRole('radio', { name: '番茄' }));
  await user.clear(within(account).getByLabelText('顯示名稱'));
  await user.type(within(account).getByLabelText('顯示名稱'), '葵');
  await act(async () => finish(json([ownRow('owner'), kazu])));
  expect(within(account).getByRole('radio', { name: '番茄' })).toHaveAttribute('aria-checked', 'true');
  expect(within(account).getByLabelText('顯示名稱')).toHaveValue('葵');
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  expect(await within(account).findByText('個人資料已儲存，已套用到所有家庭。')).toBeInTheDocument();
  expect(puts(server)[0].body).toEqual({ displayName: '葵', avatarId: 'tomato' });
});

test('the name field grows itself where field-sizing is missing, and leaves it to the browser where it is not', async () => {
  serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  const field = within(account).getByLabelText<HTMLTextAreaElement>('顯示名稱');
  Object.defineProperty(field, 'scrollHeight', { configurable: true, value: 90 });
  act(() => { window.dispatchEvent(new Event('resize')); });
  expect(field.style.height).toBe('90px');
  vi.stubGlobal('CSS', { supports: () => true });
  field.style.height = '';
  await user.type(field, 'x');
  expect(field.style.height).toBe('');
  // Enter while an IME is composing stays in the field.
  fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
  expect(within(account).queryByText('個人資料已儲存，已套用到所有家庭。')).toBeNull();
});

test('while the roster is read again after a transfer it stays on screen, but its kept row confirms no profile', async () => {
  const server = serve();
  server.session = { userId: 'aoi', email: 'aoi.k@example.com', canClaimLegacy: false };
  let transferred = false;
  let next: ((response: Response) => void) | undefined;
  server.handle = (call) => {
    if (call.method === 'POST' && call.path === '/api/households/home/members/kazu/transfer') {
      transferred = true;
      return empty(204);
    }
    if (call.path === '/api/households/home/members' && transferred) return new Promise<Response>((resolve) => { next = resolve; });
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  await waitFor(() => expect(within(account).getByText('小葵', { selector: 'strong' })).toBeInTheDocument());
  confirmAnswer(true);
  await user.click(screen.getByRole('button', { name: '轉移擁有權' }));
  await user.click(screen.getByRole('button', { name: '確認轉移擁有權' }));
  await waitFor(() => expect(next).toBeDefined());

  // The list stays, the account card waits for the read under way.
  expect(await ownListItem()).toBeInTheDocument();
  expect(within(account).queryByText('小葵', { selector: 'strong' })).toBeNull();
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  expect(within(account).getByText('正在確認個人資料…')).toBeInTheDocument();
  expect(within(account).getByRole('button', { name: '儲存' })).toBeDisabled();

  await act(async () => next!(json([ownRow('member', { displayName: '小葵新', avatarId: 'egg' }), { ...kazu, role: 'owner' }])));
  await waitFor(() => expect(within(account).queryByText('正在確認個人資料…')).toBeNull());
  expect(within(account).getByLabelText('顯示名稱')).toHaveValue('小葵新');
  await user.click(within(account).getByRole('button', { name: '儲存' }));
  expect(await within(account).findByText('個人資料已儲存，已套用到所有家庭。')).toBeInTheDocument();
  expect(puts(server).map((call) => call.body)).toEqual([{ displayName: '小葵新', avatarId: 'egg' }]);
});

test('coming back to the household page never draws the account card with the row read before leaving', async () => {
  const server = serve();
  server.session = { userId: 'aoi', email: 'aoi.k@example.com', canClaimLegacy: false };
  let away = false;
  server.handle = (call) => call.path === '/api/households/home/members' && away ? new Promise<Response>(() => {}) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  await waitFor(() => expect(within(account).getByText('小葵', { selector: 'strong' })).toBeInTheDocument());
  await user.click(screen.getByRole('link', { name: '庫存' }));
  expect(location.pathname).toBe('/inventory');
  away = true;

  // Every text drawn on the way back is recorded, even one replaced before the next paint, so a stale row is caught.
  const drawn: string[] = [];
  const record = (records: MutationRecord[]) => records.forEach((entry) => {
    if (entry.oldValue) drawn.push(entry.oldValue);
    [...entry.addedNodes, ...entry.removedNodes].forEach((node) => drawn.push(node.textContent ?? ''));
  });
  const observer = new MutationObserver(record);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true, characterDataOldValue: true });
  await user.click(screen.getByRole('link', { name: '家庭' }));
  const back = await accountCard();
  record(observer.takeRecords());
  observer.disconnect();
  expect(drawn.some((text) => text.includes('小葵'))).toBe(false);
  expect(within(back).getByText('aoi.k', { selector: 'strong' })).toBeInTheDocument();
  await user.click(within(back).getByRole('button', { name: '編輯個人資料' }));
  expect(within(back).getByText('正在確認個人資料…')).toBeInTheDocument();
});

test('while permissions are checked after a refused write, the row read before confirms no profile', async () => {
  const server = serve();
  server.session = { userId: 'aoi', email: 'aoi.k@example.com', canClaimLegacy: false };
  let refused = false;
  server.handle = (call) => {
    if (call.method === 'DELETE' && call.path === '/api/households/home/members/kazu') {
      refused = true;
      return empty(403);
    }
    if (call.path === '/api/households' && refused) return new Promise<Response>(() => {});
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  await waitFor(() => expect(within(account).getByText('小葵', { selector: 'strong' })).toBeInTheDocument());
  confirmAnswer(true);
  await user.click(screen.getByRole('button', { name: '移除成員' }));
  await user.click(screen.getByRole('button', { name: '確認移除成員' }));
  expect(await screen.findByText('正在載入家庭…')).toBeInTheDocument();
  expect(within(account).queryByText('小葵', { selector: 'strong' })).toBeNull();
  // R2-01: nor can a profile be opened while the household list is checked.
  expect(within(account).getByRole('button', { name: '編輯個人資料' })).toBeDisabled();
});

test.each(['delete', 'create'] as const)('a %s answered after a permission check already opened the next household keeps that roster confirming the profile', async (write) => {
  const server = serve();
  server.session = { userId: 'aoi', email: 'aoi.k@example.com', canClaimLegacy: false };
  let finishMembers!: (response: Response) => void;
  let finishWrite!: () => void;
  const created = { id: 'new', name: '湖畔', role: 'owner' };
  server.handle = (call) => {
    if (call.path === '/api/households/home/members' && !finishMembers)
      return new Promise<Response>((resolve) => { finishMembers = resolve; });
    if (write === 'delete' && call.method === 'DELETE' && call.path === '/api/households/home?confirm=true')
      return new Promise<Response>((resolve) => { finishWrite = () => resolve(empty(204)); });
    if (write === 'create' && call.method === 'POST' && call.path === '/api/households')
      return new Promise<Response>((resolve) => { finishWrite = () => resolve(json(created, 201)); });
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  const account = await accountCard();
  await screen.findByLabelText('目前家庭');
  if (write === 'delete') {
    await user.click(screen.getByRole('button', { name: '刪除家庭' }));
    await user.click(screen.getByRole('button', { name: '確認刪除家庭' }));
  } else {
    await user.click(screen.getByRole('button', { name: '建立新家庭' }));
    await user.type(screen.getByLabelText('家庭名稱'), '湖畔');
    await user.click(screen.getByRole('button', { name: '建立家庭' }));
  }
  await waitFor(() => expect(finishWrite).toBeDefined());

  // The write already landed on the server; the permission check reads the household list after it and opens the
  // household that the late answer will also leave open.
  if (write === 'delete') server.households = [server.households[1]];
  else {
    server.households = [created];
    server.members.new = [ownRow('owner')];
  }
  await act(async () => finishMembers(empty(403)));
  await waitFor(() => expect(within(account).getByText('小葵', { selector: 'strong' })).toBeInTheDocument());
  await act(async () => finishWrite());

  await waitFor(() => expect(screen.getByRole('button', { name: '編輯個人資料' })).toBeEnabled());
  expect(within(account).getByText('小葵', { selector: 'strong' })).toBeInTheDocument();
  await user.click(within(account).getByRole('button', { name: '編輯個人資料' }));
  expect(within(account).queryByText('正在確認個人資料…')).toBeNull();
  expect(screen.getByLabelText('目前家庭')).toHaveValue(write === 'delete' ? 'cottage' : 'new');
});

const writes = {
  profile: { path: '/api/auth/profile', open: '編輯個人資料', failure: '無法儲存個人資料，請再試一次。' },
  rename: { path: '/api/households/home', open: '編輯家庭名稱', failure: '無法儲存家庭名稱，請再試一次。' },
  label: { path: '/api/households/home/members/me', open: '編輯角色標籤', failure: '無法儲存角色標籤，請再試一次。' },
};
type Write = keyof typeof writes;

/** Opens one of the #64 editors and sends it unchanged; the PUT gets whatever `answer` gives it. */
async function sendWrite(server: ReturnType<typeof serve>, write: Write, answer: () => Response | Promise<Response>) {
  const pending = server.handle;
  server.handle = (call) => call.method === 'PUT' && call.path === writes[write].path ? answer() : pending?.(call);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: writes[write].open }));
  await user.click(screen.getByRole('button', { name: '儲存' }));
  await waitFor(() => expect(puts(server, writes[write].path)).toHaveLength(1));
}

test.each(Object.keys(writes) as Write[])('a %s answered 200 with a body that cannot be applied, read back without it, shows the failure and goes nowhere offline', async (write) => {
  const server = serve();
  render(<AuthApp />);
  await accountCard();
  await screen.findByRole('button', { name: '編輯角色標籤' });
  const events = countEvents();
  // R2-06: such a body says nothing about whether the write landed, so it is read back; somebody else's value is there.
  await sendWrite(server, write, () => {
    if (write === 'profile') server.session!.displayName = '小桃';
    else if (write === 'rename') server.households[0].name = '別的名字';
    else server.members.home[0].roleLabel = '別的';
    return json(null);
  });
  expect(await screen.findByText(writes[write].failure)).toBeInTheDocument();
  expect(server.calls.filter((call) => call.init?.cache === 'no-store' && call.method === 'GET')).not.toHaveLength(0);
  expect(puts(server, writes[write].path)).toHaveLength(1);
  expect(screen.getByRole('button', { name: '重試' })).toBeEnabled();
  expect(screen.queryByRole('heading', { name: '家庭設定需要網路連線' })).toBeNull();
  expect(events).toEqual({ unauthorized: 0, networkError: 0 });
});

test('a profile save whose request fails without a network error is a failure, not offline', async () => {
  const server = serve();
  render(<AuthApp />);
  await accountCard();
  const events = countEvents();
  // Somebody else's save meanwhile: reading the session back shows this one did not land.
  server.session!.displayName = '小桃';
  await sendWrite(server, 'profile', () => { throw new DOMException('aborted', 'AbortError'); });
  expect(await screen.findByText(writes.profile.failure)).toBeInTheDocument();
  expect(events).toEqual({ unauthorized: 0, networkError: 0 });
});

/** Signs in through Google as `who`, the server's session following. */
function googleAs(server: ReturnType<typeof serve>, who: () => Record<string, unknown>) {
  const pending = server.handle;
  server.handle = (call) => {
    if (call.method === 'POST' && call.path === '/api/auth/google') {
      server.session = who();
      return json(server.session);
    }
    return pending?.(call);
  };
}

test.each((Object.keys(writes) as Write[]).flatMap((write) => [[write, '401'], [write, 'network']]))(
  'a %s answered with a %s after signing out and in as another account leaves that account alone', async (write, late) => {
    installGoogle();
    const server = serve();
    let answer!: (response: Response) => void;
    let fail!: (error: Error) => void;
    render(<AuthApp />);
    await accountCard();
    await screen.findByRole('button', { name: '編輯角色標籤' });
    await sendWrite(server, write as Write, () => new Promise<Response>((resolve, reject) => { answer = resolve; fail = reject; }));
    act(() => { window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)); });
    googleAs(server, () => ({ userId: 'kazu', email: 'kazu@example.com', canClaimLegacy: false, displayName: '阿和', avatarId: 'egg' }));
    await userEvent.setup().click(await screen.findByRole('button', { name: '使用 Google 登入' }));
    const account = await accountCard();
    expect(within(account).getByText('kazu@example.com')).toBeInTheDocument();
    const events = countEvents();
    await act(async () => {
      if (late === '401') answer(empty(401));
      else fail(new TypeError('Failed to fetch'));
    });
    expect(events).toEqual({ unauthorized: 0, networkError: 0 });
    expect(screen.getByRole('heading', { name: '帳號' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '家庭設定需要網路連線' })).toBeNull();
  });

test.each(['401', 'network'])('a profile read after Google sign-in answered with a %s after signing in as another account leaves that account alone', async (late) => {
  installGoogle();
  const server = serve();
  server.session = null;
  let answer!: (response: Response) => void;
  let fail!: (error: Error) => void;
  const accounts = [
    { userId: 'aoi', email: 'aoi@example.com', canClaimLegacy: false },
    { userId: 'kazu', email: 'kazu@example.com', canClaimLegacy: false, displayName: '阿和', avatarId: 'egg' },
  ];
  googleAs(server, () => accounts.shift()!);
  const google = server.handle!;
  server.handle = (call) => isProfileRead(call) && server.session?.userId === 'aoi'
    ? new Promise<Response>((resolve, reject) => { answer = resolve; fail = reject; }) : google(call);
  const user = userEvent.setup();
  render(<AuthApp />);
  await user.click(await screen.findByRole('button', { name: '使用 Google 登入' }));
  await accountCard();
  await waitFor(() => expect(answer).toBeDefined());
  await user.click(screen.getByRole('button', { name: '登出' }));
  await user.click(await screen.findByRole('button', { name: '使用 Google 登入' }));
  const account = await accountCard();
  expect(within(account).getByText('kazu@example.com')).toBeInTheDocument();
  const events = countEvents();
  await act(async () => {
    if (late === '401') answer(empty(401));
    else fail(new TypeError('Failed to fetch'));
  });
  expect(events).toEqual({ unauthorized: 0, networkError: 0 });
  expect(within(account).getByRole('button', { name: '編輯個人資料' })).toBeEnabled();
  expect(screen.queryByRole('heading', { name: '家庭設定需要網路連線' })).toBeNull();
  expect(screen.queryByText('登入已過期，請重新登入。')).toBeNull();
});

test('a profile read answered 200 with a body that is not a session is a failure to retry, not offline', async () => {
  installGoogle();
  const server = serve();
  server.session = null;
  googleAs(server, () => ({ userId: 'aoi', email: 'aoi@example.com', canClaimLegacy: false }));
  const google = server.handle!;
  server.handle = (call) => isProfileRead(call) && server.session ? json(null) : google(call);
  const events = countEvents();
  render(<AuthApp />);
  await userEvent.setup().click(await screen.findByRole('button', { name: '使用 Google 登入' }));
  const account = await accountCard();
  expect(await within(account).findByText('無法載入個人資料，請再試一次。')).toBeInTheDocument();
  expect(events).toEqual({ unauthorized: 0, networkError: 0 });
  expect(screen.queryByRole('heading', { name: '家庭設定需要網路連線' })).toBeNull();
});

test.each(['unreadable', 'another 2xx'])('a profile save whose %s answer comes after signing out reads no session back', async (answer) => {
  const server = serve();
  const finish = await sendProfile(server);
  act(() => { window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)); });
  expect(await screen.findByRole('heading', { name: '登入' })).toBeInTheDocument();
  const sessionReads = () => server.calls.filter((call) => call.path === '/api/auth/session').length;
  const reads = sessionReads();
  const events = countEvents();
  await act(async () => finish(answer === 'unreadable' ? new Response('<html>', { status: 200 }) : empty(204)));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(sessionReads()).toBe(reads);
  expect(events).toEqual({ unauthorized: 0, networkError: 0 });
  expect(screen.getByText('登入已過期，請重新登入。')).toBeInTheDocument();
});
