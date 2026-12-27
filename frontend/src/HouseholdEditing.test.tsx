// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import AuthApp from './AuthApp';
import { ROSTER_TIMEOUT } from './HouseholdMembership';
import { UNAUTHORIZED_EVENT } from './network';
import { onPage } from './Shell';
import styles from './styles.css?raw';

const sw = vi.hoisted(() => ({
  options: undefined as { onNeedRefresh?: () => void } | undefined,
  update: vi.fn<(reload?: boolean) => Promise<void>>(),
}));
vi.mock('virtual:pwa-register', () => ({
  registerSW: (options: { onNeedRefresh?: () => void }) => {
    sw.options = options;
    return sw.update;
  },
}));

type Call = { method: string; path: string; body?: Record<string, unknown>; init?: RequestInit };
type Row = { userId: string; email: string; role: string; displayName?: string; avatarId?: string; roleLabel?: string | null };
type Household = { id: string; name: string; role: string };

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const empty = (status: number) => new Response(null, { status });
const ownRow = (role: string, extra: Partial<Row> = {}): Row =>
  ({ userId: 'aoi', email: 'aoi@example.com', role, displayName: '小葵', avatarId: 'milk', roleLabel: null, ...extra });
const kazu: Row = { userId: 'kazu', email: 'kazu@example.com', role: 'member', displayName: '阿和', avatarId: 'egg', roleLabel: '爸爸' };
const HINT = 'fresh-days-offline-hint';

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
    if (key === 'DELETE /api/auth/account?confirm=true') return empty(204);
    if (key === 'GET /api/households') return json(server.households);
    if (key === 'POST /api/households') {
      const created = { id: 'new', name: call.body!.name as string, role: 'owner' };
      server.households.push(created);
      server.members.new = [ownRow('owner')];
      return json(created, 201);
    }
    if (key === 'POST /api/households/legacy/claim') return json({ householdId: 'home' }, 201);
    if (key === 'POST /api/households/invitations/redeem') return json(server.households[1], 201);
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

beforeEach(() => {
  history.replaceState(null, '', '/household');
  sw.update.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
});

test('an owner renames the household everywhere it is named; a member only sees the name', async () => {
  const server = serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  const current = await section('目前家庭');
  expect(within(current).getByText('木村家的冰箱', { selector: 'strong' })).toBeInTheDocument();
  await user.click(within(current).getByRole('button', { name: '編輯家庭名稱' }));
  const field = within(current).getByLabelText('家庭名稱');
  expect(field).toHaveFocus();
  expect(within(current).getByText('6 / 100 字')).toBeInTheDocument();

  fireEvent.change(field, { target: { value: '家'.repeat(101) } });
  await user.click(within(current).getByRole('button', { name: '儲存' }));
  expect(within(current).getByRole('alert')).toHaveTextContent('請輸入家庭名稱（1–100 字）。');
  fireEvent.change(field, { target: { value: ' ' + '🍙'.repeat(100) + ' ' } });
  await user.click(within(current).getByRole('button', { name: '儲存' }));
  expect(await within(current).findByText('家庭名稱已儲存。')).toBeInTheDocument();
  expect(sent(server, 'PUT', '/api/households/home').map((call) => call.body)).toEqual([{ name: '🍙'.repeat(100) }]);

  await user.click(within(current).getByRole('button', { name: '編輯家庭名稱' }));
  fireEvent.change(within(current).getByLabelText('家庭名稱'), { target: { value: '木村家' } });
  await user.keyboard('{Enter}');
  expect(await within(current).findByText('家庭名稱已儲存。')).toBeInTheDocument();
  expect(within(current).getByRole('button', { name: '編輯家庭名稱' })).toHaveFocus();
  expect(within(current).getByText('木村家', { selector: 'strong' })).toBeInTheDocument();
  expect(screen.getByRole('option', { name: '木村家（擁有者）' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: '木村家' })).toHaveClass('household-chip');
  expect(document.querySelector('.side-foot')).toHaveTextContent('木村家aoi@example.com');
  expect(JSON.parse(localStorage.getItem(HINT)!)).toMatchObject({ householdId: 'home', householdName: '木村家' });

  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  expect(within(current).queryByText('家庭名稱已儲存。')).toBeNull();
  expect(within(current).queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
  expect(within(current).getByText('成員', { selector: '.badge' })).toBeInTheDocument();
});

test('a rename 403 closes the editor, says so and reads the household list again, once', async () => {
  const server = serve();
  server.handle = (call) => call.method === 'PUT' ? empty(403) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const current = await section('目前家庭');
  await user.click(within(current).getByRole('button', { name: '編輯家庭名稱' }));
  await user.type(within(current).getByLabelText('家庭名稱'), '!');
  await user.click(within(current).getByRole('button', { name: '儲存' }));
  const notice = await screen.findByText('權限已變更，請重新載入家庭。');
  expect(notice).toHaveFocus();
  await screen.findByLabelText('目前家庭');
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  expect(screen.queryByLabelText('家庭名稱')).toBeNull();

  // Still refused without the family doing anything else: the notice stays and nothing is read in a loop.
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  expect(screen.queryByText('權限已變更，請重新載入家庭。')).toBeNull();
  await user.click(screen.getByRole('button', { name: '儲存' }));
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toBeInTheDocument();
  await screen.findByLabelText('目前家庭');
  expect(sent(server, 'GET', '/api/households')).toHaveLength(3);
});

test('a roster that still disagrees with the household list after one check is a retryable failure, never old permissions', async () => {
  const server = serve();
  // The household list keeps saying owner while the roster says this account is a member.
  server.members.home = [ownRow('member'), { ...kazu, role: 'owner' }];
  const user = userEvent.setup();
  render(<AuthApp />);
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toBeInTheDocument();
  const members = await section('成員');
  expect(await within(members).findByRole('alert')).toHaveTextContent('無法載入家庭成員，請再試一次。');
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  expect(sent(server, 'GET', '/api/households/home/members')).toHaveLength(2);
  // Neither row is drawn with the household list's owner permission, the own row least of all.
  expect(within(members).queryByText('aoi@example.com')).toBeNull();
  expect(within(members).queryByRole('button', { name: '移除成員' })).toBeNull();
  expect(within(members).queryByRole('button', { name: '轉移擁有權' })).toBeNull();
  expect(within(members).queryByRole('button', { name: '編輯角色標籤' })).toBeNull();

  // Once the two agree, retrying the roster shows it, without reading the household list in a loop.
  server.members.home = [ownRow('owner'), kazu];
  await user.click(within(members).getByRole('button', { name: '重新載入成員' }));
  expect(await within(members).findByText('kazu@example.com')).toBeInTheDocument();
  expect(within(members).getByRole('button', { name: '移除成員' })).toBeInTheDocument();
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
});

test('a label saved after ownership moved elsewhere checks permissions again instead of keeping owner controls', async () => {
  const server = serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await ready();
  await user.click(within(members).getByRole('button', { name: '編輯角色標籤' }));
  // Meanwhile the owner role went to kazu: the saved own row comes back as a member.
  server.households[0].role = 'member';
  server.members.home = [ownRow('member'), { ...kazu, role: 'owner' }];
  await user.type(within(members).getByLabelText('我的角色標籤'), '媽媽{Enter}');
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toHaveFocus();
  expect(screen.queryByText('角色標籤已儲存。')).toBeNull();
  const again = await section('成員');
  expect(await within(again).findByText('kazu@example.com')).toBeInTheDocument();
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  expect(within(again).getAllByText('媽媽').length).toBe(2);
  expect(within(again).queryByRole('button', { name: '移除成員' })).toBeNull();
  expect(within(again).getByRole('button', { name: '退出家庭' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
});

test('a label saved after ownership came to the account checks permissions again and opens owner controls', async () => {
  const server = serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  await user.selectOptions(await screen.findByLabelText('目前家庭'), 'cottage');
  const members = await ready();
  expect(within(members).queryByRole('button', { name: '移除成員' })).toBeNull();
  await user.click(within(members).getByRole('button', { name: '編輯角色標籤' }));
  server.households[1].role = 'owner';
  server.members.cottage = [ownRow('owner'), kazu];
  await user.type(within(members).getByLabelText('我的角色標籤'), '媽媽{Enter}');
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toHaveFocus();
  const again = await section('成員');
  expect(await within(again).findByRole('button', { name: '移除成員' })).toBeInTheDocument();
  expect(within(again).getByRole('button', { name: '刪除家庭' })).toBeInTheDocument();
  expect(screen.getByLabelText('目前家庭')).toHaveValue('cottage');
});

test('a management write refused with 403 drops the confirmation and checks permissions again', async () => {
  const server = serve();
  server.handle = (call) => call.method === 'DELETE' && call.path === '/api/households/home/members/kazu' ? empty(403) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await ready();
  server.households[0].role = 'member';
  server.members.home = [ownRow('member'), { ...kazu, role: 'owner' }];
  await user.click(within(members).getByRole('button', { name: '移除成員' }));
  await user.click(within(members).getByRole('button', { name: '確認移除成員' }));
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toHaveFocus();
  expect(screen.queryByText('無法移除成員，請再試一次。')).toBeNull();
  const again = await section('成員');
  expect(await within(again).findByText('kazu@example.com')).toBeInTheDocument();
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  expect(within(again).queryByRole('button', { name: '確認移除成員' })).toBeNull();
  expect(within(again).queryByRole('button', { name: '移除成員' })).toBeNull();
  expect(within(again).getByRole('button', { name: '退出家庭' })).toBeInTheDocument();
});

test.each(['refused', 'disagreeing'])('once a %s roster is settled by the re-read, a later refused management write checks permissions again', async (first) => {
  const server = serve();
  server.handle = (call) => {
    if (call.method === 'GET' && call.path === '/api/households/home/members' && sent(server, 'GET', '/api/households').length === 1) {
      return first === 'refused' ? empty(403) : json([ownRow('member'), { ...kazu, role: 'owner' }]);
    }
    return call.method === 'DELETE' && call.path === '/api/households/home/members/kazu' ? empty(403) : undefined;
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toBeInTheDocument();
  // The re-read roster agrees with the household list: the owner controls are back and the check is settled.
  const members = await ready();
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  expect(sent(server, 'GET', '/api/households/home/members')).toHaveLength(2);

  // Ownership then moves elsewhere: removing is refused, which is a new change and is checked again.
  server.households[0].role = 'member';
  server.members.home = [ownRow('member'), { ...kazu, role: 'owner' }];
  await user.click(within(members).getByRole('button', { name: '移除成員' }));
  await user.click(within(members).getByRole('button', { name: '確認移除成員' }));
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toHaveFocus();
  await waitFor(() => expect(sent(server, 'GET', '/api/households')).toHaveLength(3));
  const again = await section('成員');
  expect(await within(again).findByRole('button', { name: '退出家庭' })).toBeInTheDocument();
  expect(within(again).queryByRole('button', { name: '移除成員' })).toBeNull();
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
  expect(sent(server, 'GET', '/api/households')).toHaveLength(3);
});

test('a roster 403 reads the household list again', async () => {
  const server = serve();
  server.handle = (call) => call.path === '/api/households/home/members' && sent(server, 'GET', '/api/households').length === 1
    ? empty(403) : undefined;
  render(<AuthApp />);
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toBeInTheDocument();
  await screen.findByText('kazu@example.com');
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
});

test('every member sets, changes and clears their own label for this household only', async () => {
  const server = serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await ready();
  expect(within(members).getByRole('heading', { name: '我的角色標籤' })).toBeInTheDocument();
  expect(within(members).getByText('尚未設定')).toBeInTheDocument();
  expect(within(members).getByText('只顯示在這個家庭，不影響管理權限。')).toBeInTheDocument();
  await user.click(within(members).getByRole('button', { name: '編輯角色標籤' }));
  const field = within(members).getByLabelText('我的角色標籤');
  expect(field).not.toBeRequired();
  expect(within(members).getByText('只顯示在這個家庭。留空儲存即可清除。')).toBeInTheDocument();
  fireEvent.change(field, { target: { value: '🥚'.repeat(21) } });
  await user.click(within(members).getByRole('button', { name: '儲存' }));
  expect(within(members).getByRole('alert')).toHaveTextContent('角色標籤最多 20 字。');
  fireEvent.change(field, { target: { value: '🥚'.repeat(20) } });
  await user.click(within(members).getByRole('button', { name: '儲存' }));
  expect(await within(members).findByText('角色標籤已儲存。')).toBeInTheDocument();
  expect(within(members).getByRole('button', { name: '編輯角色標籤' })).toHaveFocus();
  const own = screen.getByText('aoi@example.com', { selector: 'li p' }).closest('li')!;
  expect(within(own).getByText('🥚'.repeat(20))).toHaveTextContent('角色標籤：' + '🥚'.repeat(20));
  // The own row carries no management buttons, even for the owner.
  expect(within(own).queryByRole('button')).toBeNull();

  await user.click(within(members).getByRole('button', { name: '編輯角色標籤' }));
  await user.clear(within(members).getByLabelText('我的角色標籤'));
  await user.type(within(members).getByLabelText('我的角色標籤'), '   ');
  await user.click(within(members).getByRole('button', { name: '儲存' }));
  expect(await within(members).findByText('角色標籤已儲存。')).toBeInTheDocument();
  expect(sent(server, 'PUT', '/api/households/home/members/me').map((call) => call.body))
    .toEqual([{ roleLabel: '🥚'.repeat(20) }, { roleLabel: null }]);
  expect(within(members).getByText('尚未設定')).toBeInTheDocument();
  expect(sent(server, 'DELETE', '/api/households/home/members/me')).toHaveLength(0);

  // Another household keeps its own label.
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  expect(await within(await section('成員')).findByText('尚未設定')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '編輯角色標籤' }));
  await user.click(screen.getByRole('button', { name: '取消' }));
  expect(screen.getByRole('button', { name: '編輯角色標籤' })).toHaveFocus();
});

test('a label saved after removing and after the transfer re-read keeps the saved label; the label waits for that re-read', async () => {
  const server = serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await ready();
  await user.click(within(members).getByRole('button', { name: '移除成員' }));
  await user.click(within(members).getByRole('button', { name: '確認移除成員' }));
  expect(await screen.findByRole('heading', { name: '成員' })).toHaveFocus();
  expect(within(members).queryByText('kazu@example.com')).toBeNull();

  // Transferring reads the roster again; the label can be edited once that read has ended.
  server.members.home = [ownRow('owner'), kazu];
  await user.click(screen.getByRole('button', { name: '編輯角色標籤' }));
  await user.click(screen.getByRole('button', { name: '取消' }));
  let finish!: (response: Response) => void;
  server.handle = (call) => {
    if (call.path.endsWith('/transfer')) return empty(204);
    if (call.path === '/api/households/home/members' && call.method === 'GET') {
      return new Promise<Response>((resolve) => { finish = resolve; });
    }
    return undefined;
  };
  history.replaceState(null, '', '/household');
  cleanup();
  render(<AuthApp />);
  await waitFor(() => expect(finish).toBeDefined());
  await act(async () => finish(json([ownRow('owner'), kazu])));
  const again = await ready();
  await user.click(within(again).getByRole('button', { name: '轉移擁有權' }));
  await user.click(within(again).getByRole('button', { name: '確認轉移擁有權' }));
  expect(await screen.findByRole('button', { name: '退出家庭' })).toHaveFocus();
  // The label waits for that read, so no draft is started on a list the read could still take away.
  expect(within(again).getByRole('button', { name: '編輯角色標籤' })).toBeDisabled();
  // The server now holds the transferred roles, which the label save returns too.
  server.members.home = [ownRow('member'), { ...kazu, role: 'owner' }];
  await act(async () => finish(json(server.members.home)));
  await user.click(within(again).getByRole('button', { name: '編輯角色標籤' }));
  await user.type(within(again).getByLabelText('我的角色標籤'), '媽媽{Enter}');
  expect(await within(again).findByText('角色標籤已儲存。')).toBeInTheDocument();
  expect(within(again).getAllByText('媽媽').length).toBe(2);
});

test('a failed transfer re-read replaces the list only after it ends, and leaves no draft or editor behind', async () => {
  const server = serve();
  let finish!: (response: Response) => void;
  server.handle = (call) => {
    if (call.path.endsWith('/transfer')) return empty(204);
    if (call.path === '/api/households/home/members' && sent(server, 'GET', call.path).length === 2) {
      return new Promise<Response>((resolve) => { finish = resolve; });
    }
    return undefined;
  };
  const confirm = vi.spyOn(window, 'confirm');
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await ready();
  await user.click(within(members).getByRole('button', { name: '轉移擁有權' }));
  await user.click(screen.getByRole('button', { name: '確認轉移擁有權' }));
  expect(await screen.findByRole('button', { name: '退出家庭' })).toHaveFocus();
  expect(within(members).getByText('kazu@example.com')).toBeInTheDocument();
  const entry = within(members).getByRole('button', { name: '編輯角色標籤' });
  expect(entry).toBeDisabled();
  await user.click(entry);
  expect(screen.queryByLabelText('我的角色標籤')).toBeNull();

  await act(async () => finish(empty(500)));
  expect(within(members).getByRole('alert')).toHaveTextContent('無法載入家庭成員，請再試一次。');
  // Nothing unsaved was lost: switching households asks nothing.
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  expect(confirm).not.toHaveBeenCalled();
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'home');
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  expect(within(await section('成員')).getByRole('button', { name: '編輯角色標籤' })).toBeEnabled();
});

test('a roster still refused after the household list was read again can be retried, without reading the list in a loop', async () => {
  const server = serve();
  let refuse = true;
  server.handle = (call) => refuse && call.path === '/api/households/home/members' ? empty(403) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toBeInTheDocument();
  const members = await section('成員');
  expect(await within(members).findByRole('alert')).toHaveTextContent('無法載入家庭成員，請再試一次。');
  expect(within(members).queryByText('正在載入家庭成員…')).toBeNull();
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  expect(sent(server, 'GET', '/api/households/home/members')).toHaveLength(2);

  refuse = false;
  await user.click(within(members).getByRole('button', { name: '重新載入成員' }));
  expect(await within(members).findByText('kazu@example.com')).toBeInTheDocument();
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
});

test('under StrictMode, whose effects mount, clean up and mount again, a failed save still ends and can be retried', async () => {
  const server = serve();
  let fail = true;
  server.handle = (call) => fail && call.method === 'PUT' ? empty(500) : undefined;
  const user = userEvent.setup();
  render(<StrictMode><AuthApp /></StrictMode>);
  const current = await section('目前家庭');
  await user.click(within(current).getByRole('button', { name: '編輯家庭名稱' }));
  await user.type(within(current).getByLabelText('家庭名稱'), '!');
  await user.click(within(current).getByRole('button', { name: '儲存' }));
  expect(await within(current).findByRole('alert')).toHaveTextContent('無法儲存家庭名稱，請再試一次。');
  expect(within(current).getByLabelText('家庭名稱')).toBeEnabled();
  fail = false;
  await user.click(within(current).getByRole('button', { name: '重試' }));
  expect(await within(current).findByText('家庭名稱已儲存。')).toBeInTheDocument();
  expect(sent(server, 'PUT', '/api/households/home')).toHaveLength(2);
});

test('the roster shows loading, empty, failed and timed-out states, and retrying keeps other drafts', async () => {
  const server = serve();
  // The first read never answers; like fetch, it only rejects once aborted.
  const hanging = (signal: AbortSignal) => new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  const answers: ((signal: AbortSignal) => Response | Promise<Response>)[] = [hanging, () => json([]), () => json({}, 500)];
  server.handle = (call) => call.path === '/api/households/home/members' ? answers.shift()?.(call.init!.signal!) : undefined;
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  render(<AuthApp />);
  const members = await section('成員');
  expect(within(members).getByRole('status')).toHaveTextContent('正在載入家庭成員…');
  expect(within(members).queryByText('尚未取得成員資料。')).toBeNull();
  await act(async () => { vi.advanceTimersByTime(ROSTER_TIMEOUT); });
  expect(await within(members).findByRole('alert')).toHaveTextContent('無法載入家庭成員，請再試一次。');
  // Leaving and deleting still follow the household list.
  expect(within(members).getByRole('button', { name: '刪除家庭' })).toBeEnabled();

  await user.click(screen.getByRole('button', { name: '建立新家庭' }));
  await user.type(screen.getByLabelText('家庭名稱'), '小屋');
  await user.click(within(members).getByRole('button', { name: '重新載入成員' }));
  expect(await within(members).findByText('尚未取得成員資料。')).toBeInTheDocument();
  expect(screen.getByLabelText('家庭名稱')).toHaveValue('小屋');
  await user.click(within(members).getByRole('button', { name: '重新載入成員' }));
  expect(await within(members).findByRole('alert')).toBeInTheDocument();
  await user.click(within(members).getByRole('button', { name: '重新載入成員' }));
  expect(await within(members).findByText('kazu@example.com')).toBeInTheDocument();
  expect(screen.getByLabelText('家庭名稱')).toHaveValue('小屋');
});

test('without an own row the label waits for a roster read, and a row without a name shows its e-mail', async () => {
  const server = serve();
  server.members.home = [{ userId: 'ghost', email: 'ghost@example.com', role: 'member' }];
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await section('成員');
  expect(await within(members).findByText('ghost@example.com', { selector: 'strong' })).toBeInTheDocument();
  expect(within(members).getByText('找不到你的成員資料，請重新載入成員。')).toBeInTheDocument();
  expect(within(members).queryByRole('button', { name: '編輯角色標籤' })).toBeNull();
  // No verified own row: no management buttons either.
  expect(within(members).queryByRole('button', { name: '移除成員' })).toBeNull();
  server.members.home = [ownRow('owner'), kazu];
  await user.click(within(members).getByRole('button', { name: '重新載入成員' }));
  expect(await within(members).findByRole('button', { name: '編輯角色標籤' })).toBeInTheDocument();
});

test.each(['resolve', 'reject'])('a roster read that later %ss after switching households is ignored', async (outcome) => {
  const server = serve();
  let finish!: (response: Response) => void;
  let fail!: (error: Error) => void;
  server.handle = (call) => call.path === '/api/households/home/members'
    ? new Promise<Response>((resolve, reject) => { finish = resolve; fail = reject; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await user.selectOptions(await screen.findByLabelText('目前家庭'), 'cottage');
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  await act(async () => {
    if (outcome === 'resolve') finish(json([ownRow('owner'), { ...kazu, email: 'late@example.com' }]));
    else fail(new Error('late'));
  });
  expect(screen.queryByText('late@example.com')).toBeNull();
  expect(screen.queryByText('無法載入家庭成員，請再試一次。')).toBeNull();
});

test('one editor at a time: switching editors, households or pages asks before unsaved changes are lost', async () => {
  const server = serve();
  const confirm = confirmAnswer(false, true, false, true, false, true);
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await ready();
  await user.click(within(members).getByRole('button', { name: '編輯角色標籤' }));
  await user.type(within(members).getByLabelText('我的角色標籤'), '室友');

  // Another editor: kept, then discarded.
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  expect(confirm).toHaveBeenLastCalledWith('有尚未儲存的變更，要放棄嗎？');
  expect(within(members).getByLabelText('我的角色標籤')).toHaveValue('室友');
  expect(within(members).getByLabelText('我的角色標籤')).toHaveFocus();
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  expect(screen.getByLabelText('家庭名稱')).toHaveFocus();
  expect(within(members).queryByLabelText('我的角色標籤')).toBeNull();

  // Switching households: kept (the select stays), then discarded.
  await user.type(screen.getByLabelText('家庭名稱'), '!');
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  expect(screen.getByLabelText('目前家庭')).toHaveValue('home');
  expect(screen.getByLabelText('家庭名稱')).toHaveValue('木村家的冰箱!');
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  expect(screen.getByLabelText('目前家庭')).toHaveValue('cottage');
  expect(screen.queryByLabelText('家庭名稱')).toBeNull();

  // Leaving the page by the tab bar: kept, then discarded.
  const own = await screen.findByRole('button', { name: '編輯角色標籤' });
  await user.click(own);
  await user.type(screen.getByLabelText('我的角色標籤'), '晴');
  await user.click(screen.getByRole('link', { name: '庫存' }));
  expect(location.pathname).toBe('/household');
  expect(screen.getByLabelText('我的角色標籤')).toHaveValue('晴');
  await user.click(screen.getByRole('link', { name: '庫存' }));
  expect(location.pathname).toBe('/inventory');
  await user.click(screen.getByRole('link', { name: '家庭' }));
  expect(await screen.findByRole('button', { name: '編輯角色標籤' })).toBeInTheDocument();
  expect(screen.queryByLabelText('我的角色標籤')).toBeNull();
  expect(sent(server, 'PUT', '/api/households/cottage/members/me')).toHaveLength(0);
  expect(confirm).toHaveBeenCalledTimes(6);
});

test('a draft on the household page opened with a trailing slash is kept when leaving, not when moving within the page', async () => {
  history.replaceState(null, '', '/household/');
  const server = serve();
  const confirm = confirmAnswer(false, true);
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  await user.type(screen.getByLabelText('家庭名稱'), '!');

  // The same page without the slash is not leaving it: nothing is asked and the draft stays.
  await user.click(screen.getByRole('link', { name: '家庭' }));
  expect(location.pathname).toBe('/household');
  expect(confirm).not.toHaveBeenCalled();
  expect(screen.getByLabelText('家庭名稱')).toHaveValue('木村家的冰箱!');
  history.back();
  await waitFor(() => expect(location.pathname).toBe('/household/'));
  expect(screen.getByLabelText('家庭名稱')).toHaveValue('木村家的冰箱!');

  // Another tab: kept, then discarded.
  await user.click(screen.getByRole('link', { name: '庫存' }));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(location.pathname).toBe('/household/');
  expect(screen.getByLabelText('家庭名稱')).toHaveValue('木村家的冰箱!');
  await user.click(screen.getByRole('link', { name: '庫存' }));
  expect(location.pathname).toBe('/inventory');
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(sent(server, 'PUT', '/api/households/home')).toHaveLength(0);
});

test('page rules match a page the way the router opens it', () => {
  for (const path of ['/household', '/household/', '/Household', '/household//']) expect(onPage(path, '/household')).toBe(true);
  for (const path of ['/households', '/household/x', '/today', '/']) expect(onPage(path, '/household')).toBe(false);
  expect(onPage('/today/', '/today')).toBe(true);
  expect(onPage('/inventory/', '/today')).toBe(false);
});

test('a clean editor closes without asking, and closing the page warns only with unsaved changes', async () => {
  serve();
  const confirm = vi.spyOn(window, 'confirm');
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  const unload = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  await user.click(screen.getByRole('button', { name: '編輯角色標籤' }));
  expect(unload()).toBe(false);
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  expect(confirm).not.toHaveBeenCalled();
  await user.type(screen.getByLabelText('家庭名稱'), '!');
  expect(unload()).toBe(true);
  await user.click(screen.getByRole('button', { name: '取消' }));
  expect(screen.getByRole('button', { name: '編輯家庭名稱' })).toHaveFocus();
  expect(unload()).toBe(false);
});

test('creating another household opens on request, can be cancelled, and refuses an over-long name without cutting it', async () => {
  const server = serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '建立新家庭' }));
  const field = screen.getByLabelText('家庭名稱');
  expect(field).toHaveFocus();
  // maxlength counts UTF-16 units, so 100 emoji (200 units) still fit; the 100 code point limit is checked on saving.
  expect(field).toHaveAttribute('maxLength', '200');
  await user.type(field, '小屋');
  await user.click(screen.getByRole('button', { name: '取消' }));
  expect(screen.getByRole('button', { name: '建立新家庭' })).toHaveFocus();
  await user.click(screen.getByRole('button', { name: '建立新家庭' }));
  expect(screen.getByLabelText('家庭名稱')).toHaveValue('');
  fireEvent.change(screen.getByLabelText('家庭名稱'), { target: { value: '🏠'.repeat(101) } });
  await user.click(screen.getByRole('button', { name: '建立家庭' }));
  const error = screen.getByRole('alert');
  expect(error).toHaveTextContent('請輸入家庭名稱（1–100 字）。');
  expect(screen.getByLabelText('家庭名稱')).toHaveAttribute('aria-invalid', 'true');
  expect(screen.getByLabelText('家庭名稱')).toHaveAttribute('aria-describedby', error.id);
  expect(screen.getByLabelText('家庭名稱')).toHaveValue('🏠'.repeat(101));
  expect(screen.getByLabelText('家庭名稱')).toHaveFocus();
  fireEvent.change(screen.getByLabelText('家庭名稱'), { target: { value: '🏠'.repeat(100) } });
  expect(screen.queryByRole('alert')).toBeNull();
  await user.click(screen.getByRole('button', { name: '建立家庭' }));
  expect(await screen.findByLabelText('目前家庭')).toHaveValue('new');
  expect(screen.getByLabelText('目前家庭')).toHaveFocus();
  expect(sent(server, 'POST', '/api/households')[0].body).toEqual({ name: '🏠'.repeat(100) });
});

test('while a save is in flight every other write waits, and leaving the page or updating waits too', async () => {
  const server = serve();
  let finish!: (response: Response) => void;
  server.handle = (call) => call.method === 'PUT' ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  server.session.canClaimLegacy = true;
  history.replaceState(null, '', '/household#invite=token-1');
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await ready();
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  await user.type(screen.getByLabelText('家庭名稱'), '!');
  await user.click(screen.getByRole('button', { name: '儲存' }));
  for (const name of ['登出', '刪除個人帳號', '認領舊家庭', '接受家庭邀請', '編輯個人資料', '建立新家庭']) {
    expect(screen.getByRole('button', { name })).toBeDisabled();
  }
  expect(within(members).getByRole('button', { name: '移除成員' })).toBeDisabled();
  expect(screen.getByLabelText('目前家庭')).toBeDisabled();
  // The disabled invite button keeps full opacity in the stylesheet (contrast), not the global .5.
  expect(styles).toMatch(/\.shell \.invite-card > button:disabled,[^{]*\{[^}]*opacity: 1; background: var\(--surface-2\); color: #526459;/);

  const confirm = vi.spyOn(window, 'confirm');
  await user.click(screen.getByRole('link', { name: '庫存' }));
  expect(location.pathname).toBe('/household');
  expect(confirm).not.toHaveBeenCalled();
  act(() => sw.options!.onNeedRefresh!());
  await user.click(screen.getByRole('button', { name: '更新' }));
  expect(sw.update).not.toHaveBeenCalled();

  await act(async () => finish(json({ id: 'home', name: '木村家的冰箱!', role: 'owner' })));
  expect(await screen.findByText('家庭名稱已儲存。', { selector: '.hint' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '登出' })).toBeEnabled();
  await user.click(screen.getByRole('button', { name: '更新' }));
  expect(sw.update).toHaveBeenCalledWith(true);
  expect(sent(server, 'POST', '/api/households/legacy/claim')).toHaveLength(0);
});

test.each([
  ['認領舊家庭', 'POST', '/api/households/legacy/claim'],
  ['接受家庭邀請', 'POST', '/api/households/invitations/redeem'],
  ['登出', 'POST', '/api/auth/logout'],
] as const)('%s asks before an unsaved label is lost; keeping it sends nothing', async (button, method, path) => {
  const server = serve();
  server.session.canClaimLegacy = true;
  history.replaceState(null, '', '/household#invite=token-1');
  const confirm = confirmAnswer(false, true);
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '編輯角色標籤' }));
  await user.type(screen.getByLabelText('我的角色標籤'), '爸爸');
  await user.click(screen.getByRole('button', { name: button }));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(sent(server, method, path)).toHaveLength(0);
  expect(screen.getByLabelText('我的角色標籤')).toHaveFocus();
  expect(screen.getByLabelText('我的角色標籤')).toHaveValue('爸爸');
  await user.click(screen.getByRole('button', { name: button }));
  await waitFor(() => expect(sent(server, method, path)).toHaveLength(1));
  expect(screen.queryByLabelText('我的角色標籤')).toBeNull();
});

test('deleting the account asks before an unsaved name is lost', async () => {
  const server = serve();
  const confirm = confirmAnswer(false);
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '刪除個人帳號' }));
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  await user.type(screen.getByLabelText('家庭名稱'), '!');
  await user.click(screen.getByRole('button', { name: '確認刪除個人帳號' }));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(sent(server, 'DELETE', '/api/auth/account?confirm=true')).toHaveLength(0);
});

test('reloading the household list from the MCP card keeps an unsaved name unless the family discards it', async () => {
  const server = serve();
  server.handle = (call) => call.path === '/api/households/home/mcp-tokens' && sent(server, 'GET', '/api/households').length === 1
    ? empty(403) : undefined;
  const confirm = confirmAnswer(false, true);
  const user = userEvent.setup();
  render(<AuthApp />);
  const reload = await screen.findByRole('button', { name: '重新載入家庭清單' });
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  await user.type(screen.getByLabelText('家庭名稱'), '!');
  await user.click(reload);
  expect(sent(server, 'GET', '/api/households')).toHaveLength(1);
  expect(screen.getByLabelText('家庭名稱')).toHaveFocus();
  await user.click(reload);
  expect(confirm).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(sent(server, 'GET', '/api/households')).toHaveLength(2));
  expect(await screen.findByRole('button', { name: '編輯家庭名稱' })).toBeInTheDocument();
  expect(screen.queryByLabelText('家庭名稱')).toBeNull();
});

test('a management confirmation closes the open editor first, and opening an editor puts the confirmation away', async () => {
  serve();
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await ready();
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  await user.click(within(members).getByRole('button', { name: '轉移擁有權' }));
  expect(screen.queryByLabelText('家庭名稱')).toBeNull();
  expect(screen.getByText(/要將擁有權轉移給 kazu@example.com 嗎/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  expect(screen.queryByText(/要將擁有權轉移給/)).toBeNull();
  // Refused discard keeps the editor and no confirmation opens.
  await user.type(screen.getByLabelText('家庭名稱'), '!');
  confirmAnswer(false);
  await user.click(within(members).getByRole('button', { name: '刪除家庭' }));
  expect(screen.queryByText(/備份保留期/)).toBeNull();
  expect(screen.getByLabelText('家庭名稱')).toHaveValue('木村家的冰箱!');
});

test.each(['resolve', 'reject'])('a claim that later %ss after the session ended changes nothing', async (outcome) => {
  const server = serve();
  server.session.canClaimLegacy = true;
  let finish!: (response: Response) => void;
  let fail!: (error: Error) => void;
  server.handle = (call) => call.path === '/api/households/legacy/claim'
    ? new Promise<Response>((resolve, reject) => { finish = resolve; fail = reject; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '認領舊家庭' }));
  expect(screen.getByText('認領中…')).toHaveFocus();
  act(() => { window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)); });
  expect(await screen.findByRole('heading', { name: '登入' })).toBeInTheDocument();
  await act(async () => {
    if (outcome === 'resolve') finish(json({ householdId: 'home' }, 201));
    else fail(new Error('late'));
  });
  expect(screen.getByText('登入已過期，請重新登入。')).toBeInTheDocument();
  expect(screen.queryByText('已認領舊家庭。')).toBeNull();
  expect(screen.queryByText('無法認領舊家庭，請再試一次。')).toBeNull();
});

test('a claim answered 201 removes the entry for good and keeps a profile saved meanwhile', async () => {
  const server = serve();
  server.session.canClaimLegacy = true;
  let finish!: (response: Response) => void;
  server.handle = (call) => call.path === '/api/households/legacy/claim'
    ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '認領舊家庭' }));
  await act(async () => finish(json({ householdId: 'home' }, 201)));
  expect(await screen.findByText('已認領舊家庭。')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '認領舊家庭' })).toBeNull();
  expect(screen.queryByRole('heading', { name: '舊版家庭（配對碼）' })).toBeNull();
  expect(await screen.findByLabelText('目前家庭')).toHaveValue('home');
  expect(sent(server, 'POST', '/api/households/legacy/claim')).toHaveLength(1);
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
});

test.each(['resolve', 'reject'])('an invitation answer that later %ss after the session ended keeps the link', async (outcome) => {
  const server = serve();
  history.replaceState(null, '', '/household#invite=token-1');
  let finish!: (response: Response) => void;
  let fail!: (error: Error) => void;
  server.handle = (call) => call.path === '/api/households/invitations/redeem'
    ? new Promise<Response>((resolve, reject) => { finish = resolve; fail = reject; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '接受家庭邀請' }));
  expect(screen.getByText('加入家庭中…')).toHaveFocus();
  act(() => { window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)); });
  expect(await screen.findByRole('heading', { name: '登入' })).toBeInTheDocument();
  await act(async () => {
    if (outcome === 'resolve') finish(json({ id: 'cottage', name: '台中小屋' }, 201));
    else fail(new Error('late'));
  });
  expect(location.hash).toBe('#invite=token-1');
  expect(screen.queryByText('已加入台中小屋。')).toBeNull();
  expect(screen.queryByText('無法接受家庭邀請，請確認連結與登入的 Google 帳號。')).toBeNull();
});

test.each(['resolve', 'reject'])('an invitation answer that %ss after going offline shows nothing and keeps the link for another try', async (outcome) => {
  const server = serve();
  history.replaceState(null, '', '/household#invite=token-1');
  let finish: ((response: Response) => void) | undefined;
  let fail!: (error: Error) => void;
  server.handle = (call) => call.path === '/api/households/invitations/redeem' && !finish
    ? new Promise<Response>((resolve, reject) => { finish = resolve; fail = reject; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '接受家庭邀請' }));
  expect(screen.getByText('加入家庭中…')).toHaveFocus();
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  expect(await screen.findByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  expect(screen.queryByText('加入家庭中…')).toBeNull();
  const reads = sent(server, 'GET', '/api/households').length;
  await act(async () => {
    if (outcome === 'resolve') finish!(json({ id: 'cottage', name: '台中小屋' }, 201));
    else fail(new Error('late'));
  });
  expect(location.hash).toBe('#invite=token-1');
  expect(screen.queryByText('已加入台中小屋。')).toBeNull();
  expect(screen.queryByText('無法接受家庭邀請，請確認連結與登入的 Google 帳號。')).toBeNull();
  // The household page is not mounted again while offline.
  expect(sent(server, 'GET', '/api/households')).toHaveLength(reads);
  expect(screen.getByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();

  // Back online nothing comes back by itself; the family accepts again, and that answer is shown.
  await act(async () => { window.dispatchEvent(new Event('online')); });
  const accept = await screen.findByRole('button', { name: '接受家庭邀請' });
  expect(accept).toBeEnabled();
  expect(screen.queryByText('已加入台中小屋。')).toBeNull();
  expect(sent(server, 'POST', '/api/households/invitations/redeem')).toHaveLength(1);
  await user.click(accept);
  expect(await screen.findByText('已加入台中小屋。')).toBeInTheDocument();
  expect(sent(server, 'POST', '/api/households/invitations/redeem')).toHaveLength(2);
  expect(location.hash).toBe('');
  expect(await screen.findByLabelText('目前家庭')).toHaveValue('cottage');
});

test.each(['resolve', 'reject'])('a claim that %ss after going offline shows nothing, and an answer after a newer claim leaves it locked', async (outcome) => {
  const server = serve();
  server.session.canClaimLegacy = true;
  const answers: { finish: (response: Response) => void; fail: (error: Error) => void }[] = [];
  server.handle = (call) => call.path === '/api/households/legacy/claim'
    ? new Promise<Response>((finish, fail) => { answers.push({ finish, fail }); }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '認領舊家庭' }));
  expect(screen.getByText('認領中…')).toHaveFocus();
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  expect(await screen.findByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  expect(screen.queryByText('認領中…')).toBeNull();

  // Back online the entry is open again; a second claim starts before the first one answers.
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await user.click(await screen.findByRole('button', { name: '認領舊家庭' }));
  expect(screen.getByText('認領中…')).toHaveFocus();
  await act(async () => {
    if (outcome === 'resolve') answers[0].finish(json({ householdId: 'home' }, 201));
    else answers[0].fail(new Error('late'));
  });
  expect(screen.queryByText('已認領舊家庭。')).toBeNull();
  expect(screen.queryByText('無法認領舊家庭，請再試一次。')).toBeNull();
  expect(screen.getByText('認領中…')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '認領舊家庭' })).toBeDisabled();
  await act(async () => answers[1].finish(json({ householdId: 'home' }, 201)));
  expect(await screen.findByText('已認領舊家庭。')).toBeInTheDocument();
  expect(sent(server, 'POST', '/api/households/legacy/claim')).toHaveLength(2);
});

test('a rename answered after going offline keeps its name but does not bring the cleared message back', async () => {
  const server = serve();
  let finish!: (response: Response) => void;
  server.handle = (call) => call.method === 'PUT' && call.path === '/api/households/home'
    ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const current = await section('目前家庭');
  await user.click(within(current).getByRole('button', { name: '編輯家庭名稱' }));
  fireEvent.change(within(current).getByLabelText('家庭名稱'), { target: { value: '木村家' } });
  await user.click(within(current).getByRole('button', { name: '儲存' }));
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  expect(await screen.findByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  await act(async () => finish(json({ id: 'home', name: '木村家', role: 'owner' })));
  server.households[0].name = '木村家';
  await act(async () => { window.dispatchEvent(new Event('online')); });
  const back = await section('目前家庭');
  expect(await within(back).findByText('木村家', { selector: 'strong' })).toBeInTheDocument();
  expect(screen.queryByText('家庭名稱已儲存。')).toBeNull();
  expect(within(back).getByRole('button', { name: '編輯家庭名稱' })).toBeEnabled();
});

test('the invite card waits for a current household list and is gone offline, together with the notices', async () => {
  const server = serve();
  history.replaceState(null, '', '/household#invite=token-1');
  let finish!: (response: Response) => void;
  server.handle = (call) => call.path === '/api/households' && !finish
    ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  render(<AuthApp />);
  await screen.findByText('正在載入家庭…');
  expect(screen.queryByRole('button', { name: '接受家庭邀請' })).toBeNull();
  await act(async () => finish(json(server.households)));
  const accept = await screen.findByRole('button', { name: '接受家庭邀請' });
  server.handle = (call) => call.path === '/api/households/invitations/redeem' ? json({}, 404) : undefined;
  await userEvent.click(accept);
  expect(await screen.findByText('無法接受家庭邀請，請確認連結與登入的 Google 帳號。')).toBeInTheDocument();
  server.handle = () => { throw new TypeError('Failed to fetch'); };
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  expect(await screen.findByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '接受家庭邀請' })).toBeNull();
  expect(screen.queryByText('無法接受家庭邀請，請確認連結與登入的 Google 帳號。')).toBeNull();
});

test('leaving the last household moves focus to the household name to create one', async () => {
  const server = serve();
  server.households = [{ id: 'cottage', name: '台中小屋', role: 'member' }];
  const user = userEvent.setup();
  render(<AuthApp />);
  await screen.findByText('kazu@example.com');
  await user.click(screen.getByRole('button', { name: '退出家庭' }));
  await user.click(screen.getByRole('button', { name: '確認退出家庭' }));
  expect(await screen.findByLabelText('家庭名稱')).toHaveFocus();
  expect(screen.getByText('建立一個家庭，或請家人傳邀請連結給你。')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '帳號' })).toBeInTheDocument();
});

test('the household page styles stay scoped and keep disabled text readable', () => {
  expect(styles).not.toMatch(/:has\s*\(/);
  expect(styles).toMatch(/\.household-settings button:disabled \{ opacity: 1; cursor: wait; \}/);
  expect(styles).toMatch(/\.household-settings \.identity \{[^}]*flex: 1 1 16rem/);
  expect(styles).toMatch(/\.household-settings \[role=radio\]\[aria-checked=true\] \{[^}]*border: 3px solid var\(--primary\)/);
});

test('transferring ownership changes only the two rows involved, and a refused discard keeps creating closed', async () => {
  const server = serve();
  const haru: Row = { userId: 'haru', email: 'haru@example.com', role: 'member', displayName: '晴子', avatarId: 'tomato', roleLabel: '外婆' };
  server.members.home = [ownRow('owner'), kazu, haru];
  server.handle = (call) => call.path === '/api/households/home/members/kazu/transfer' ? empty(204) : undefined;
  confirmAnswer(false);
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await ready();
  await user.click(screen.getByRole('button', { name: '編輯角色標籤' }));
  await user.type(screen.getByLabelText('我的角色標籤'), '媽');
  await user.click(screen.getByRole('button', { name: '建立新家庭' }));
  expect(screen.queryByRole('button', { name: '建立家庭' })).toBeNull();
  expect(screen.getByLabelText('我的角色標籤')).toHaveFocus();
  await user.click(screen.getByRole('button', { name: '取消' }));

  // The server is slow to show the new roles: the list keeps the local result meanwhile.
  let finish!: (response: Response) => void;
  server.handle = (call) => {
    if (call.path === '/api/households/home/members/kazu/transfer') return empty(204);
    if (call.path === '/api/households/home/members') return new Promise<Response>((resolve) => { finish = resolve; });
    return undefined;
  };
  const kazuRow = within(members).getByText('kazu@example.com').closest('li')!;
  await user.click(within(kazuRow).getByRole('button', { name: '轉移擁有權' }));
  await user.click(screen.getByRole('button', { name: '確認轉移擁有權' }));
  expect(await screen.findByRole('button', { name: '退出家庭' })).toHaveFocus();
  expect(within(within(members).getByText('kazu@example.com').closest('li')!).getByText('擁有者')).toBeInTheDocument();
  const haruRow = within(members).getByText('haru@example.com').closest('li')!;
  expect(within(haruRow).queryByText('擁有者')).toBeNull();
  expect(within(haruRow).getByText('外婆')).toBeInTheDocument();
  expect(within(members).queryByRole('button', { name: '移除成員' })).toBeNull();
  await act(async () => finish(json([ownRow('member'), { ...kazu, role: 'owner' }, haru])));
  expect(screen.queryByText('權限已變更，請重新載入家庭。')).toBeNull();
});

test('a roster 403 for a household already left behind changes nothing', async () => {
  const server = serve();
  let finish!: (response: Response) => void;
  server.handle = (call) => call.path === '/api/households/home/members'
    ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await user.selectOptions(await screen.findByLabelText('目前家庭'), 'cottage');
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  await act(async () => finish(empty(403)));
  expect(screen.queryByText('權限已變更，請重新載入家庭。')).toBeNull();
  expect(sent(server, 'GET', '/api/households')).toHaveLength(1);
});

/** Holds the first roster read and the household list read it causes, so the permission check can be watched. */
function holdRosterAndRecheck(server: ReturnType<typeof serve>) {
  const held = { roster: undefined as undefined | ((response: Response) => void), list: undefined as undefined | ((response: Response) => void) };
  server.handle = (call) => {
    if (call.method === 'GET' && call.path === '/api/households/home/members' && !held.roster) {
      return new Promise<Response>((resolve) => { held.roster = resolve; });
    }
    if (call.method === 'GET' && call.path === '/api/households' && sent(server, 'GET', '/api/households').length === 2) {
      return new Promise<Response>((resolve) => { held.list = resolve; });
    }
    if (call.method === 'PUT' && call.path === '/api/auth/profile') {
      return json({ id: 'aoi', displayName: call.body!.displayName, avatarId: call.body!.avatarId });
    }
    return undefined;
  };
  return held;
}
const lateRoster = (kind: string) => kind === 'refused' ? empty(403) : json([ownRow('member'), { ...kazu, role: 'owner' }]);

test.each(['refused', 'disagreeing'])('a late %s roster keeps the global profile draft open while permissions are checked', async (kind) => {
  const server = serve();
  const held = holdRosterAndRecheck(server);
  const user = userEvent.setup();
  render(<AuthApp />);
  await user.click(await screen.findByRole('button', { name: '編輯個人資料' }));
  const field = screen.getByLabelText('顯示名稱');
  await user.clear(field);
  await user.type(field, '葵');
  await user.click(screen.getByRole('radio', { name: '番茄' }));
  await user.click(field);

  await act(async () => held.roster!(lateRoster(kind)));
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toBeInTheDocument();
  // Only the household waits: no full-page skeleton, and the profile editor is the same one, value and choice intact.
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  expect(screen.getByText('正在載入家庭…')).toBeInTheDocument();
  expect(screen.queryByLabelText('目前家庭')).toBeNull();
  expect(screen.queryByRole('heading', { name: '成員' })).toBeNull();
  expect(screen.getByLabelText('顯示名稱')).toBe(field);
  expect(field).toHaveValue('葵');
  expect(screen.getByRole('radio', { name: '番茄' })).toHaveAttribute('aria-checked', 'true');

  server.members.home = [ownRow('owner'), kazu];
  await act(async () => held.list!(json(server.households)));
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  expect(screen.getByLabelText('目前家庭')).toHaveValue('home');
  expect(screen.getByLabelText('顯示名稱')).toBe(field);
  expect(field).toHaveValue('葵');
  await user.click(screen.getByRole('button', { name: '儲存' }));
  expect(await screen.findByText('個人資料已儲存，已套用到所有家庭。', { selector: '.hint' })).toBeInTheDocument();
  expect(sent(server, 'PUT', '/api/auth/profile').map((call) => call.body)).toEqual([{ displayName: '葵', avatarId: 'tomato' }]);
});

test('a late refused roster keeps a household being created, which waits until permissions are checked', async () => {
  const server = serve();
  const held = holdRosterAndRecheck(server);
  const user = userEvent.setup();
  render(<AuthApp />);
  await user.click(await screen.findByRole('button', { name: '建立新家庭' }));
  const field = screen.getByLabelText('家庭名稱');
  await user.type(field, '海邊小屋');
  expect(field).toHaveFocus();

  await act(async () => held.roster!(empty(403)));
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toHaveFocus();
  expect(screen.getByLabelText('家庭名稱')).toBe(field);
  expect(field).toHaveValue('海邊小屋');
  // Creating waits for the check, by the button and by submitting the form directly.
  expect(screen.getByRole('button', { name: '建立家庭' })).toBeDisabled();
  fireEvent.submit(field.closest('form')!);
  expect(sent(server, 'POST', '/api/households')).toHaveLength(0);

  await act(async () => held.list!(json(server.households)));
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  expect(screen.getByLabelText('家庭名稱')).toBe(field);
  await user.click(screen.getByRole('button', { name: '建立家庭' }));
  expect(await screen.findByRole('option', { name: '海邊小屋（擁有者）' })).toBeInTheDocument();
  expect(sent(server, 'POST', '/api/households').map((call) => call.body)).toEqual([{ name: '海邊小屋' }]);
});

test.each(['rename', 'role'])('a late refused roster still drops the household\'s own %s draft', async (kind) => {
  const server = serve();
  let finish!: (response: Response) => void;
  server.handle = (call) => call.method === 'GET' && call.path === '/api/households/home/members' && !finish
    ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await waitFor(() => expect(finish).toBeDefined());
  if (kind === 'rename') {
    await user.click(await screen.findByRole('button', { name: '編輯家庭名稱' }));
    await user.type(screen.getByLabelText('家庭名稱'), '!');
    await act(async () => finish(empty(403)));
  } else {
    // The first roster agrees; the role label is being edited when a re-read is refused.
    await act(async () => finish(json(server.members.home)));
    await user.click(await screen.findByRole('button', { name: '編輯角色標籤' }));
    await user.type(screen.getByLabelText('我的角色標籤'), '媽媽');
    server.handle = (call) => call.method === 'PUT' ? empty(403) : undefined;
    await user.click(screen.getByRole('button', { name: '儲存' }));
  }
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toHaveFocus();
  expect(await screen.findByText('kazu@example.com')).toBeInTheDocument();
  expect(screen.queryByLabelText('家庭名稱')).toBeNull();
  expect(screen.queryByLabelText('我的角色標籤')).toBeNull();
  expect(screen.queryByText('媽媽')).toBeNull();
  // Nothing unsaved is left behind: switching households asks nothing.
  const confirm = vi.spyOn(window, 'confirm');
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'cottage');
  expect(confirm).not.toHaveBeenCalled();
});

test.each(['refused', 'disagreeing'])('a roster still %s after the check stops reading by itself and keeps owner controls away until the family checks again', async (kind) => {
  const server = serve();
  server.handle = (call) => {
    if (call.method === 'GET' && call.path === '/api/households/home/members') return lateRoster(kind);
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await waitFor(() => expect(sent(server, 'GET', '/api/households/home/members')).toHaveLength(2));
  const members = await section('成員');
  expect(await within(members).findByRole('alert')).toHaveTextContent('無法載入家庭成員，請再試一次。');
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  expect(sent(server, 'GET', '/api/households/home/members')).toHaveLength(2);
  // The household list still says owner, but nothing it would allow an owner is offered while that is unresolved.
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
  expect(screen.queryByRole('heading', { name: '邀請家人' })).toBeNull();
  expect(within(members).queryByRole('button', { name: '刪除家庭' })).toBeNull();
  expect(within(members).queryByRole('button', { name: '退出家庭' })).toBeNull();
  expect(screen.getByText('無法確認你在這個家庭的權限，管理功能已暫停。')).toBeInTheDocument();

  // The family asks for another check: the household list is read once more, and a roster that still disagrees keeps
  // the controls away without reading again by itself.
  await user.click(screen.getByRole('button', { name: '重新驗證權限' }));
  await waitFor(() => expect(sent(server, 'GET', '/api/households/home/members')).toHaveLength(3));
  const again = await section('成員');
  expect(await within(again).findByRole('alert')).toHaveTextContent('無法載入家庭成員，請再試一次。');
  expect(sent(server, 'GET', '/api/households')).toHaveLength(3);
  expect(sent(server, 'GET', '/api/households/home/members')).toHaveLength(3);
  expect(within(again).queryByRole('button', { name: '刪除家庭' })).toBeNull();
  expect(screen.getByRole('button', { name: '重新驗證權限' })).toBeInTheDocument();
});

test('reading the household list again from the OAuth card lets a later refused roster be checked once more', async () => {
  const server = serve();
  server.handle = (call) => {
    if (call.method === 'GET' && call.path === '/api/households/home/members') return empty(403);
    if (call.method === 'GET' && call.path === '/api/households/home/oauth-grants') return empty(403);
    return undefined;
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await waitFor(() => expect(sent(server, 'GET', '/api/households/home/members')).toHaveLength(2));
  const members = await section('成員');
  expect(await within(members).findByRole('alert')).toHaveTextContent('無法載入家庭成員，請再試一次。');
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  await user.click(await screen.findByRole('button', { name: '重新載入家庭清單' }));
  // The family's own read, then one more check for the roster it brings, and no further.
  await waitFor(() => expect(sent(server, 'GET', '/api/households/home/members')).toHaveLength(4));
  expect(await within(await section('成員')).findByRole('alert')).toHaveTextContent('無法載入家庭成員，請再試一次。');
  expect(sent(server, 'GET', '/api/households')).toHaveLength(4);
});

/** Holds the first roster read, the write sent to `path` and the household list read that a refused roster starts. */
function holdWriteAndRecheck(server: ReturnType<typeof serve>, method: string, path: string) {
  const held = {} as Record<'roster' | 'write' | 'list', (response?: Response) => void>;
  let stale: Household[] = [];
  server.handle = (call) => {
    if (call.method === 'GET' && call.path === '/api/households/home/members' && !held.roster) {
      return new Promise<Response>((resolve) => { held.roster = (response) => resolve(response!); });
    }
    if (call.method === method && call.path === path) {
      return new Promise<Response>((resolve) => { held.write = () => resolve(json({ id: 'home', name: '木村家', role: 'owner' })); });
    }
    if (call.method === 'GET' && call.path === '/api/households' && sent(server, 'GET', '/api/households').length === 2) {
      // Read before the write landed, answered after it.
      stale = structuredClone(server.households);
      return new Promise<Response>((resolve) => { held.list = () => resolve(json(stale)); });
    }
    return undefined;
  };
  return held;
}

test('a household created while permissions are checked stays listed and open when an older household list answers later', async () => {
  const server = serve();
  const held = holdWriteAndRecheck(server, 'none', '');
  let finish!: () => void;
  const handle = server.handle!;
  server.handle = (call) => call.method === 'POST' && call.path === '/api/households'
    ? new Promise<Response>((resolve) => {
      finish = () => {
        const created = { id: 'new', name: call.body!.name as string, role: 'owner' };
        server.households.push(created);
        server.members.new = [ownRow('owner')];
        resolve(json(created, 201));
      };
    }) : handle(call);
  const user = userEvent.setup();
  render(<AuthApp />);
  await user.click(await screen.findByRole('button', { name: '建立新家庭' }));
  await user.type(screen.getByLabelText('家庭名稱'), '海邊小屋');
  await user.click(screen.getByRole('button', { name: '建立家庭' }));
  expect(sent(server, 'POST', '/api/households')).toHaveLength(1);

  await act(async () => held.roster(empty(403)));
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toBeInTheDocument();
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  await act(async () => finish());
  await act(async () => held.list());
  // The older answer is read again instead of undoing the new household.
  await waitFor(() => expect(sent(server, 'GET', '/api/households')).toHaveLength(3));
  expect(await screen.findByRole('option', { name: '海邊小屋（擁有者）' })).toBeInTheDocument();
  expect(screen.getByLabelText('目前家庭')).toHaveValue('new');
  expect(screen.getByRole('link', { name: '海邊小屋' })).toHaveClass('household-chip');
});

test('a rename that lands while permissions are checked is not undone by an older household list', async () => {
  const server = serve();
  const held = holdWriteAndRecheck(server, 'PUT', '/api/households/home');
  const user = userEvent.setup();
  render(<AuthApp />);
  await user.click(await screen.findByRole('button', { name: '編輯家庭名稱' }));
  fireEvent.change(screen.getByLabelText('家庭名稱'), { target: { value: '木村家' } });
  await user.click(screen.getByRole('button', { name: '儲存' }));

  await act(async () => held.roster(empty(403)));
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toBeInTheDocument();
  server.households[0].name = '木村家';
  await act(async () => held.write());
  await act(async () => held.list());
  await waitFor(() => expect(sent(server, 'GET', '/api/households')).toHaveLength(3));
  expect(await screen.findByRole('option', { name: '木村家（擁有者）' })).toBeInTheDocument();
  expect(screen.queryByRole('option', { name: '木村家的冰箱（擁有者）' })).toBeNull();
});

/** Holds the first roster read and the write sent to `path`; `commit` runs when the write arrives, before it answers. */
function holdRosterAndWrite(server: ReturnType<typeof serve>, method: string, path: string, commit: (call: Call) => Response) {
  const held = {} as Record<'roster' | 'write', (response?: Response) => void>;
  server.handle = (call) => {
    if (call.method === 'GET' && call.path === '/api/households/home/members' && !held.roster) {
      return new Promise<Response>((resolve) => { held.roster = (response) => resolve(response!); });
    }
    if (call.method === method && call.path === path) {
      const answer = commit(call);
      return new Promise<Response>((resolve) => { held.write = () => resolve(answer); });
    }
    return undefined;
  };
  return held;
}
const switcherOptions = () => within(screen.getByLabelText('目前家庭')).getAllByRole('option').map((option) => option.textContent);

test('a household created while permissions are checked is listed once when the newer household list already has it', async () => {
  const server = serve();
  const held = holdRosterAndWrite(server, 'POST', '/api/households', (call) => {
    const created = { id: 'new', name: call.body!.name as string, role: 'owner' };
    server.households.push(created);
    server.members.new = [ownRow('owner')];
    return json(created, 201);
  });
  const user = userEvent.setup();
  render(<AuthApp />);
  await user.click(await screen.findByRole('button', { name: '建立新家庭' }));
  await user.type(screen.getByLabelText('家庭名稱'), '海邊小屋');
  await user.click(screen.getByRole('button', { name: '建立家庭' }));
  await waitFor(() => expect(held.write).toBeDefined());

  // The check reads the household list after the household was created, before creating answers.
  await act(async () => held.roster(empty(403)));
  expect(await screen.findByRole('option', { name: '海邊小屋（擁有者）' })).toBeInTheDocument();
  expect(screen.getByLabelText('目前家庭')).toHaveValue('home');
  await act(async () => held.write());
  await waitFor(() => expect(screen.getByLabelText('目前家庭')).toHaveValue('new'));
  expect(switcherOptions()).toEqual(['木村家的冰箱（擁有者）', '台中小屋（成員）', '海邊小屋（擁有者）']);
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
});

test('Codex r34: a household created late keeps the newer name and role the household list read meanwhile', async () => {
  const server = serve();
  const held = holdRosterAndWrite(server, 'POST', '/api/households', (call) => {
    // Created, then renamed and handed to Kazu before the answer to creating it arrives.
    server.households.push({ id: 'new', name: '海邊別墅', role: 'member' });
    server.members.new = [ownRow('member'), { ...kazu, role: 'owner' }];
    return json({ id: 'new', name: call.body!.name as string, role: 'owner' }, 201);
  });
  // Its roster is still being read: nothing but the household list says who owns it.
  const hold = server.handle!;
  server.handle = (call) => call.path === '/api/households/new/members' ? new Promise<Response>(() => {}) : hold(call);
  const user = userEvent.setup();
  render(<AuthApp />);
  await user.click(await screen.findByRole('button', { name: '建立新家庭' }));
  await user.type(screen.getByLabelText('家庭名稱'), '海邊小屋');
  await user.click(screen.getByRole('button', { name: '建立家庭' }));
  await waitFor(() => expect(held.write).toBeDefined());

  await act(async () => held.roster(empty(403)));
  expect(await screen.findByRole('option', { name: '海邊別墅（成員）' })).toBeInTheDocument();
  await act(async () => held.write());
  await waitFor(() => expect(screen.getByLabelText('目前家庭')).toHaveValue('new'));
  // Neither the name nor the owner's controls come back from the older answer.
  expect(switcherOptions()).toEqual(['木村家的冰箱（擁有者）', '台中小屋（成員）', '海邊別墅（成員）']);
  expect(screen.queryByRole('heading', { name: '邀請家人' })).not.toBeInTheDocument();
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
});

test('a household deleted while permissions are checked leaves the household list that check read, not the one before', async () => {
  const server = serve();
  const held = holdRosterAndWrite(server, 'DELETE', '/api/households/home?confirm=true', () => empty(204));
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await section('成員');
  await user.click(within(members).getByRole('button', { name: '刪除家庭' }));
  await user.click(within(members).getByRole('button', { name: '確認刪除家庭' }));
  await waitFor(() => expect(held.write).toBeDefined());

  // Meanwhile the account came to own the cottage and joined another household; the check reads that.
  server.households = [server.households[0], { id: 'cottage', name: '台中小屋', role: 'owner' }, { id: 'lake', name: '湖畔', role: 'member' }];
  server.members.cottage = [ownRow('owner'), kazu];
  server.members.lake = [ownRow('member'), { ...kazu, role: 'owner' }];
  await act(async () => held.roster(empty(403)));
  expect(await screen.findByRole('option', { name: '湖畔（成員）' })).toBeInTheDocument();
  server.households = server.households.slice(1);
  await act(async () => held.write());

  await waitFor(() => expect(switcherOptions()).toEqual(['台中小屋（擁有者）', '湖畔（成員）']));
  expect(screen.getByLabelText('目前家庭')).toHaveValue('cottage');
  expect(await within(await section('成員')).findByRole('button', { name: '刪除家庭' })).toBeInTheDocument();
  await screen.findByText('kazu@example.com');
  // The cottage's roster agrees with that list at once: nothing has to be checked a second time.
  expect(sent(server, 'GET', '/api/households')).toHaveLength(2);
  expect(sent(server, 'DELETE', '/api/households/home?confirm=true')).toHaveLength(1);
});

test('a household joined by invitation opens once; reading the household list again keeps the household opened since', async () => {
  const server = serve();
  history.replaceState(null, '', '/household#invite=token-1');
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '接受家庭邀請' }));
  expect(await screen.findByText('已加入台中小屋。')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByLabelText('目前家庭')).toHaveValue('cottage'));
  await user.selectOptions(screen.getByLabelText('目前家庭'), 'home');
  await screen.findByText('kazu@example.com');

  server.handle = (call) => call.method === 'PUT' ? empty(403) : undefined;
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  await user.type(screen.getByLabelText('家庭名稱'), '!');
  await user.click(screen.getByRole('button', { name: '儲存' }));
  expect(await screen.findByText('權限已變更，請重新載入家庭。')).toBeInTheDocument();
  await screen.findByLabelText('目前家庭');
  expect(sent(server, 'GET', '/api/households')).toHaveLength(3);
  expect(screen.getByLabelText('目前家庭')).toHaveValue('home');
});

test.each([
  ['rename', '編輯家庭名稱', '家庭名稱', 'PUT /api/households/home', { id: 'cottage', name: '別人的家', role: 'member' }, '無法儲存家庭名稱，請再試一次。'],
  ['role', '編輯角色標籤', '我的角色標籤', 'PUT /api/households/home/members/me', { ...kazu, roleLabel: '別人' }, '無法儲存角色標籤，請再試一次。'],
  ['rename', '編輯家庭名稱', '家庭名稱', 'PUT /api/households/home', { id: 'home', role: 'owner' }, '無法儲存家庭名稱，請再試一次。'],
  ['rename', '編輯家庭名稱', '家庭名稱', 'PUT /api/households/home', { id: 'home', name: ' ', role: 'owner' }, '無法儲存家庭名稱，請再試一次。'],
  ['rename', '編輯家庭名稱', '家庭名稱', 'PUT /api/households/home', { id: 'home', name: '別'.repeat(101), role: 'owner' }, '無法儲存家庭名稱，請再試一次。'],
  ['role', '編輯角色標籤', '我的角色標籤', 'PUT /api/households/home/members/me', { userId: 'aoi', role: 'owner' }, '無法儲存角色標籤，請再試一次。'],
  ['role', '編輯角色標籤', '我的角色標籤', 'PUT /api/households/home/members/me', { userId: 'aoi', role: 'owner', roleLabel: '別'.repeat(21) }, '無法儲存角色標籤，請再試一次。'],
  ['role', '編輯角色標籤', '我的角色標籤', 'PUT /api/households/home/members/me', { userId: 'aoi', role: 'admin', roleLabel: '別人' }, '無法儲存角色標籤，請再試一次。'],
  ['role', '編輯角色標籤', '我的角色標籤', 'PUT /api/households/home/members/me', { userId: 'aoi', roleLabel: '別人' }, '無法儲存角色標籤，請再試一次。'],
])('a %s answer for another row, or one it cannot apply, keeps the draft and fails', async (_kind, entry, label, key, answer, failure) => {
  const server = serve();
  server.handle = (call) => `${call.method} ${call.path}` === key ? json(answer) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: entry }));
  fireEvent.change(screen.getByLabelText(label), { target: { value: '新值' } });
  await user.click(screen.getByRole('button', { name: '儲存' }));
  expect(await screen.findByText(failure)).toHaveFocus();
  expect(screen.getByLabelText(label)).toHaveValue('新值');
  expect(screen.queryByText('別人的家')).toBeNull();
  expect(screen.queryByText('別人')).toBeNull();
  expect(screen.queryByText(/已儲存/)).toBeNull();
  expect(screen.queryByText(/別別/)).toBeNull();
  expect(screen.getAllByText('木村家的冰箱', { exact: false }).length).toBeGreaterThan(0);
  expect(screen.queryByText('權限已變更，請重新載入家庭。')).toBeNull();
});

test.each(['rename', 'role', 'profile', 'create'])('a clean %s editor is gone after leaving the household page and coming back', async (kind) => {
  serve();
  const confirm = vi.spyOn(window, 'confirm');
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  const entry = { rename: '編輯家庭名稱', role: '編輯角色標籤', profile: '編輯個人資料', create: '建立新家庭' }[kind]!;
  const label = { rename: '家庭名稱', role: '我的角色標籤', profile: '顯示名稱', create: '家庭名稱' }[kind]!;
  await user.click(screen.getByRole('button', { name: entry }));
  expect(screen.getByLabelText(label)).toHaveFocus();
  await user.click(screen.getByRole('link', { name: '庫存' }));
  expect(location.pathname).toBe('/inventory');
  await user.click(screen.getByRole('link', { name: '家庭' }));
  expect(await screen.findByRole('button', { name: entry })).toBeInTheDocument();
  expect(screen.queryByLabelText(label)).toBeNull();
  expect(document.activeElement?.tagName).not.toBe('TEXTAREA');
  expect(confirm).not.toHaveBeenCalled();
});

test('leaving the household page while an unchanged name is being saved goes at once, and the save closes its editor', async () => {
  const server = serve();
  let finish!: () => void;
  server.handle = (call) => call.method === 'PUT'
    ? new Promise<Response>((resolve) => { finish = () => resolve(json(server.households[0])); }) : undefined;
  const confirm = vi.spyOn(window, 'confirm');
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  await user.click(screen.getByRole('button', { name: '儲存' }));
  expect(screen.getByRole('button', { name: '儲存中…' })).toBeDisabled();
  await user.click(screen.getByRole('link', { name: '庫存' }));
  expect(location.pathname).toBe('/inventory');
  await act(async () => finish());
  await user.click(screen.getByRole('link', { name: '家庭' }));
  expect(await within(await section('目前家庭')).findByText('家庭名稱已儲存。')).toBeInTheDocument();
  expect(screen.queryByLabelText('家庭名稱')).toBeNull();
  expect(sent(server, 'PUT', '/api/households/home')).toHaveLength(1);
  expect(confirm).not.toHaveBeenCalled();
});

test.each([
  ['rename', 'PUT', '/api/households/home', 'offline'],
  ['rename', 'PUT', '/api/households/home', 'online'],
  ['role label', 'PUT', '/api/households/home/members/me', 'offline'],
  ['role label', 'PUT', '/api/households/home/members/me', 'online'],
  ['member removal', 'DELETE', '/api/households/home/members/kazu', 'offline'],
  ['member removal', 'DELETE', '/api/households/home/members/kazu', 'online'],
])('a %s refused after going offline (%s %s, answered %s) brings back no notice and reads nothing more', async (write, method, path, when) => {
  const server = serve();
  let refuse!: () => void;
  server.handle = (call) => call.method === method && call.path === path
    ? new Promise<Response>((resolve) => { refuse = () => resolve(empty(403)); }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await section('成員');
  await within(members).findByText('kazu@example.com');
  if (write === 'rename') {
    await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
    fireEvent.change(screen.getByLabelText('家庭名稱'), { target: { value: '木村家' } });
    await user.click(screen.getByRole('button', { name: '儲存' }));
  } else if (write === 'role label') {
    await user.click(screen.getByRole('button', { name: '編輯角色標籤' }));
    fireEvent.change(screen.getByLabelText('我的角色標籤'), { target: { value: '媽媽' } });
    await user.click(screen.getByRole('button', { name: '儲存' }));
  } else {
    await user.click(within(members).getByRole('button', { name: '移除成員' }));
    await user.click(within(members).getByRole('button', { name: '確認移除成員' }));
  }
  await waitFor(() => expect(refuse).toBeDefined());
  const lists = sent(server, 'GET', '/api/households').length;

  await act(async () => { window.dispatchEvent(new Event('offline')); });
  expect(await screen.findByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  if (when === 'offline') {
    await act(async () => refuse());
    expect(sent(server, 'GET', '/api/households')).toHaveLength(lists);
  }
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await section('成員');
  if (when === 'online') await act(async () => refuse());

  await waitFor(() => expect(screen.getByRole('button', { name: '編輯家庭名稱' })).toBeEnabled());
  expect(screen.queryByText('權限已變更，請重新載入家庭。')).toBeNull();
  expect(screen.queryByText('正在載入家庭…')).toBeNull();
  expect(sent(server, 'GET', '/api/households')).toHaveLength(lists + 1);
});

test('a household creation that fails after going offline does not bring a failure back to the cleared form', async () => {
  const server = serve();
  server.households = [];
  let fail!: () => void;
  server.handle = (call) => call.method === 'POST' && call.path === '/api/households'
    ? new Promise<Response>((resolve) => { fail = () => resolve(empty(500)); }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await user.type(await screen.findByLabelText('家庭名稱'), '湖畔');
  await user.click(screen.getByRole('button', { name: '建立家庭' }));
  await waitFor(() => expect(fail).toBeDefined());
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  expect(await screen.findByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  await act(async () => fail());
  await act(async () => { window.dispatchEvent(new Event('online')); });
  const form = await screen.findByLabelText('家庭名稱');
  await waitFor(() => expect(form).toBeEnabled());
  expect(form).toHaveValue('');
  expect(screen.queryByText('無法建立家庭，請再試一次。')).toBeNull();
});

test.each(['tab', 'offline'])('a member removal answered after the roster left (%s) has the roster shown since read again', async (how) => {
  const server = serve();
  let finish!: () => void;
  server.handle = (call) => call.method === 'DELETE' && call.path === '/api/households/home/members/kazu'
    ? new Promise<Response>((resolve) => {
      finish = () => {
        server.members.home = server.members.home.filter((row) => row.userId !== 'kazu');
        resolve(empty(204));
      };
    }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await ready();
  await user.click(within(members).getByRole('button', { name: '移除成員' }));
  await user.click(within(members).getByRole('button', { name: '確認移除成員' }));
  await waitFor(() => expect(finish).toBeDefined());

  if (how === 'tab') {
    await user.click(screen.getByRole('link', { name: '庫存' }));
    expect(location.pathname).toBe('/inventory');
    await user.click(screen.getByRole('link', { name: '家庭' }));
  } else {
    await act(async () => { window.dispatchEvent(new Event('offline')); });
    expect(await screen.findByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
    await act(async () => { window.dispatchEvent(new Event('online')); });
  }
  // Read again before the removal landed: the member is still listed.
  expect(await within(await section('成員')).findByText('kazu@example.com')).toBeInTheDocument();
  const reads = sent(server, 'GET', '/api/households/home/members').length;

  await act(async () => finish());
  await waitFor(() => expect(screen.queryByText('kazu@example.com')).toBeNull());
  expect(await screen.findByText('aoi@example.com', { selector: 'li p' })).toBeInTheDocument();
  expect(sent(server, 'GET', '/api/households/home/members')).toHaveLength(reads + 1);
  expect(screen.queryByText('權限已變更，請重新載入家庭。')).toBeNull();
});

test('a transfer answered after leaving the household page has the roster shown since read with the new owner', async () => {
  const server = serve();
  let finish!: () => void;
  server.handle = (call) => call.method === 'POST' && call.path === '/api/households/home/members/kazu/transfer'
    ? new Promise<Response>((resolve) => {
      finish = () => {
        server.members.home = [ownRow('member'), { ...kazu, role: 'owner' }];
        server.households[0].role = 'member';
        resolve(empty(204));
      };
    }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await ready();
  await user.click(within(members).getByRole('button', { name: '轉移擁有權' }));
  await user.click(within(members).getByRole('button', { name: '確認轉移擁有權' }));
  await waitFor(() => expect(finish).toBeDefined());
  await user.click(screen.getByRole('link', { name: '庫存' }));
  await user.click(screen.getByRole('link', { name: '家庭' }));
  expect(await within(await section('成員')).findByRole('button', { name: '移除成員' })).toBeInTheDocument();
  const reads = sent(server, 'GET', '/api/households/home/members').length;

  await act(async () => finish());
  await waitFor(() => expect(screen.getByRole('button', { name: '退出家庭' })).toBeEnabled());
  const kazuRow = screen.getByText('kazu@example.com').closest('li')!;
  expect(await within(kazuRow).findByText('擁有者')).toBeInTheDocument();
  expect(within(await screen.findByText('aoi@example.com', { selector: 'li p' }).then((p) => p.closest('li')!)).queryByText('擁有者')).toBeNull();
  expect(screen.queryByRole('button', { name: '移除成員' })).toBeNull();
  expect(screen.getByLabelText('目前家庭')).toHaveDisplayValue('木村家的冰箱（成員）');
  expect(sent(server, 'GET', '/api/households/home/members')).toHaveLength(reads + 1);
  expect(screen.queryByText('權限已變更，請重新載入家庭。')).toBeNull();
});

test('a role label answered after going offline and back has the roster shown since read with the saved label', async () => {
  const server = serve();
  let finish!: () => void;
  server.handle = (call) => call.method === 'PUT' && call.path === '/api/households/home/members/me'
    ? new Promise<Response>((resolve) => {
      finish = () => {
        const row = server.members.home.find((entry) => entry.userId === 'aoi')!;
        row.roleLabel = '媽媽';
        resolve(json(row));
      };
    }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '編輯角色標籤' }));
  fireEvent.change(screen.getByLabelText('我的角色標籤'), { target: { value: '媽媽' } });
  await user.click(screen.getByRole('button', { name: '儲存' }));
  await waitFor(() => expect(finish).toBeDefined());
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  expect(await screen.findByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await ready();
  expect(screen.getByText('尚未設定')).toBeInTheDocument();

  await act(async () => finish());
  await waitFor(() => expect(screen.queryByText('尚未設定')).toBeNull());
  expect(screen.getAllByText('媽媽', { selector: '.badge' })).toHaveLength(2);
  expect(sent(server, 'GET', '/api/households/home/members')).toHaveLength(3);
});

test('a role label answered after going offline and back keeps a household found unresolved since restricted', async () => {
  const server = serve();
  let finish!: () => void;
  let back = false;
  server.handle = (call) => {
    if (call.method === 'PUT' && call.path === '/api/households/home/members/me') {
      return new Promise<Response>((resolve) => { finish = () => resolve(json(ownRow('owner', { roleLabel: '媽媽' }))); });
    }
    if (!back || call.method !== 'GET' || call.path !== '/api/households/home/members') return undefined;
    // Since coming back the roster keeps disagreeing with the household list, then cannot be read at all.
    const reads = sent(server, 'GET', '/api/households/home/members').length;
    return reads <= 3 ? lateRoster('disagreeing') : empty(500);
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '編輯角色標籤' }));
  fireEvent.change(screen.getByLabelText('我的角色標籤'), { target: { value: '媽媽' } });
  await user.click(screen.getByRole('button', { name: '儲存' }));
  await waitFor(() => expect(finish).toBeDefined());
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  expect(await screen.findByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  back = true;
  await act(async () => { window.dispatchEvent(new Event('online')); });
  expect(await screen.findByText('無法確認你在這個家庭的權限，管理功能已暫停。')).toBeInTheDocument();
  await waitFor(() => expect(sent(server, 'GET', '/api/households/home/members')).toHaveLength(3));

  // The old PUT lands with the role it was saved under: the roster shown now is read again, and nothing is trusted.
  await act(async () => finish());
  await waitFor(() => expect(sent(server, 'GET', '/api/households/home/members')).toHaveLength(4));
  const members = await section('成員');
  expect(await within(members).findByRole('alert')).toHaveTextContent('無法載入家庭成員，請再試一次。');
  expect(screen.getByText('無法確認你在這個家庭的權限，管理功能已暫停。')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
  expect(screen.queryByRole('heading', { name: '邀請家人' })).toBeNull();
  expect(within(members).queryByRole('button', { name: '刪除家庭' })).toBeNull();
  expect(within(members).queryByRole('button', { name: '退出家庭' })).toBeNull();
});

test('a rename answered after going offline and back has the household list read again instead of its older role', async () => {
  const server = serve();
  let finish!: () => void;
  server.handle = (call) => call.method === 'PUT' && call.path === '/api/households/home'
    ? new Promise<Response>((resolve) => { finish = () => resolve(json({ id: 'home', name: '木村家', role: 'owner' })); })
    : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  fireEvent.change(screen.getByLabelText('家庭名稱'), { target: { value: '木村家' } });
  await user.click(screen.getByRole('button', { name: '儲存' }));
  await waitFor(() => expect(finish).toBeDefined());
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  expect(await screen.findByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  // Meanwhile the household changed hands and the name landed.
  server.households[0] = { id: 'home', name: '木村家', role: 'member' };
  server.members.home = [ownRow('member'), { ...kazu, role: 'owner' }];
  await act(async () => { window.dispatchEvent(new Event('online')); });
  expect(await screen.findByRole('option', { name: '木村家（成員）' })).toBeInTheDocument();
  await screen.findByText('kazu@example.com');
  const reads = sent(server, 'GET', '/api/households').length;

  await act(async () => finish());
  await waitFor(() => expect(sent(server, 'GET', '/api/households')).toHaveLength(reads + 1));
  expect(await screen.findByRole('option', { name: '木村家（成員）' })).toBeInTheDocument();
  expect(screen.queryByRole('option', { name: '木村家（擁有者）' })).toBeNull();
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
  expect(screen.queryByRole('heading', { name: '邀請家人' })).toBeNull();
  expect(await screen.findByRole('button', { name: '退出家庭' })).toBeEnabled();
  expect(screen.queryByText('家庭名稱已儲存。')).toBeNull();
});

test('a rename answered offline again after a household list was read leaves the reading to the next reconnect', async () => {
  const server = serve();
  let finish!: () => void;
  server.handle = (call) => call.method === 'PUT' && call.path === '/api/households/home'
    ? new Promise<Response>((resolve) => { finish = () => resolve(json({ id: 'home', name: '木村家', role: 'owner' })); })
    : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  fireEvent.change(screen.getByLabelText('家庭名稱'), { target: { value: '木村家' } });
  await user.click(screen.getByRole('button', { name: '儲存' }));
  await waitFor(() => expect(finish).toBeDefined());
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  server.households[0] = { id: 'home', name: '木村家', role: 'member' };
  server.members.home = [ownRow('member'), { ...kazu, role: 'owner' }];
  await act(async () => { window.dispatchEvent(new Event('online')); });
  expect(await screen.findByRole('option', { name: '木村家（成員）' })).toBeInTheDocument();
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  expect(await screen.findByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  const reads = sent(server, 'GET', '/api/households').length;

  await act(async () => finish());
  expect(sent(server, 'GET', '/api/households')).toHaveLength(reads);
  await act(async () => { window.dispatchEvent(new Event('online')); });
  expect(await screen.findByRole('option', { name: '木村家（成員）' })).toBeInTheDocument();
  expect(sent(server, 'GET', '/api/households')).toHaveLength(reads + 1);
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
});

test('a late rename reads the household list behind the check, so no editor of the household opens before it is verified', async () => {
  const server = serve();
  let finish!: () => void;
  let answer: ((response: Response) => void) | undefined;
  let hold = false;
  server.handle = (call) => {
    if (call.method === 'PUT' && call.path === '/api/households/home') {
      return new Promise<Response>((resolve) => { finish = () => resolve(json({ id: 'home', name: '木村家', role: 'owner' })); });
    }
    if (hold && call.method === 'GET' && call.path === '/api/households') {
      return new Promise<Response>((resolve) => { answer = resolve; });
    }
    return undefined;
  };
  const user = userEvent.setup();
  render(<AuthApp />);
  await ready();
  await user.click(screen.getByRole('button', { name: '編輯家庭名稱' }));
  fireEvent.change(screen.getByLabelText('家庭名稱'), { target: { value: '木村家' } });
  await user.click(screen.getByRole('button', { name: '儲存' }));
  await waitFor(() => expect(finish).toBeDefined());
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  expect(await screen.findByRole('heading', { name: '家庭設定需要網路連線' })).toBeInTheDocument();
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await screen.findByText('kazu@example.com');
  hold = true;

  // The old PUT lands and gives the lock back: the household list is read again behind the check's skeleton, as a
  // permission check is, so neither the name nor the role label can be edited meanwhile.
  await act(async () => finish());
  await waitFor(() => expect(answer).toBeDefined());
  const current = await section('目前家庭');
  expect(within(current).getByRole('status')).toHaveTextContent('正在載入家庭…');
  expect(screen.queryByLabelText('目前家庭')).toBeNull();
  expect(screen.queryByRole('button', { name: '編輯家庭名稱' })).toBeNull();
  expect(screen.queryByRole('heading', { name: '成員' })).toBeNull();
  expect(screen.queryByRole('button', { name: '編輯角色標籤' })).toBeNull();
  expect(within(current).getByRole('button', { name: '建立新家庭' })).toBeDisabled();
  // R2-01: the account card stays, but no new editor opens before the household list is verified.
  expect(screen.getByRole('button', { name: '編輯個人資料' })).toBeDisabled();

  // That read no longer lists the household: the next one opens, without any editor of the one before.
  await act(async () => answer!(json([server.households[1]])));
  expect(await screen.findByRole('option', { name: '台中小屋（成員）' })).toBeInTheDocument();
  await screen.findByText('kazu@example.com');
  expect(screen.queryByLabelText('家庭名稱')).toBeNull();
  expect(screen.queryByText('家庭名稱已儲存。')).toBeNull();
  expect(screen.getByRole('button', { name: '編輯個人資料' })).toBeEnabled();
  expect(sent(server, 'PUT', '/api/households/cottage')).toHaveLength(0);
});

test.each([
  ['rename', 'unreadable', '/api/households/home', '/api/households'],
  ['rename', 'another 2xx', '/api/households/home', '/api/households'],
  ['label', 'unreadable', '/api/households/home/members/me', '/api/households/home/members'],
  ['label', 'another 2xx', '/api/households/home/members/me', '/api/households/home/members'],
])('a %s whose %s answer comes after signing out reads nothing back with whoever is signed in now', async (kind, answer, put, read) => {
  const server = serve();
  let finish!: (response: Response) => void;
  server.handle = (call) => call.method === 'PUT' && call.path === put ? new Promise<Response>((resolve) => { finish = resolve; }) : undefined;
  const user = userEvent.setup();
  render(<AuthApp />);
  const members = await ready();
  if (kind === 'rename') {
    const current = await section('目前家庭');
    await user.click(within(current).getByRole('button', { name: '編輯家庭名稱' }));
    await user.type(within(current).getByLabelText('家庭名稱'), '!');
    await user.click(within(current).getByRole('button', { name: '儲存' }));
  } else {
    await user.click(within(members).getByRole('button', { name: '編輯角色標籤' }));
    await user.type(within(members).getByLabelText('我的角色標籤'), '媽媽{Enter}');
  }
  await waitFor(() => expect(finish).toBeDefined());
  act(() => { window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)); });
  expect(await screen.findByRole('heading', { name: '登入' })).toBeInTheDocument();
  const reads = sent(server, 'GET', read).length;
  const unauthorized = vi.fn();
  window.addEventListener(UNAUTHORIZED_EVENT, unauthorized);
  onTestFinished(() => window.removeEventListener(UNAUTHORIZED_EVENT, unauthorized));
  await act(async () => finish(answer === 'unreadable' ? new Response('<html>', { status: 200 }) : empty(204)));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  // The read that would confirm the write is never sent: it would carry the credentials of whoever signs in next.
  expect(sent(server, 'GET', read)).toHaveLength(reads);
  expect(unauthorized).not.toHaveBeenCalled();
  expect(screen.getByText('登入已過期，請重新登入。')).toBeInTheDocument();
  expect(screen.queryByText(/無法儲存/)).toBeNull();
});
