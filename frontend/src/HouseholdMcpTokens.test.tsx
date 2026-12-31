// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import styles from './styles.css?raw';
import HouseholdMcpTokens from './HouseholdMcpTokens';
import { HouseholdScopeContext, type Draft, type HouseholdScope } from './householdScope';
import { getRole } from './test/roles';

const path = '/api/households/home/mcp-tokens';
const createdAt = '2026-12-21T03:15:42Z';
const token = (id: number, name = 'Bot') => ({
  id: String(id), name, tokenPrefix: `fd_mcp_000${id}`, createdAt, lastUsedAt: null,
});
const old = { ...token(1), lastUsedAt: createdAt };
const issued = { ...token(2), token: 'fd_mcp_0002-test-only', mcpEndpoint: '/mcp' };
const ten = Array.from({ length: 10 }, (_, i) => token(i + 3));
const fetcher = vi.fn<typeof fetch>();
const writeText = vi.fn<(text: string) => Promise<void>>();
const reload = vi.fn();
const reply = (status: number, data?: unknown) => fetcher.mockResolvedValueOnce(new Response(JSON.stringify(data), { status }));
const rows = (...items: (typeof old | ReturnType<typeof token>)[]) => reply(200, items);
const button = (name: string) => getRole('button', { name });
const input = () => screen.getByPlaceholderText('例如 Grok Bot');
const title = () => screen.getByText('已建立的 Token');
const revoke = (id: number) => `撤銷「Bot」的 Token，前綴 fd_mcp_000${id}`;
const hide = '我已複製，隱藏 Token';
const click = async (name: string) => act(async () => { fireEvent.click(button(name)); });
const escape = () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
const change = (value: string) => fireEvent.change(input(), { target: { value } });
const tick = (ms = 50) => act(() => { vi.advanceTimersByTime(ms); });
const live = () => document.querySelector('[aria-live="polite"]');
const transition = async (type: string, persisted = true) => act(async () => {
  window.dispatchEvent(new PageTransitionEvent(type, { persisted }));
});

function delay() {
  let resolve!: (response: Response) => void;
  fetcher.mockReturnValueOnce(new Promise<Response>((done) => { resolve = done; }));
  return async (status: number, data?: unknown) => act(async () => { resolve(new Response(JSON.stringify(data), { status })); });
}

async function mount() {
  await act(async () => { render(<HouseholdMcpTokens householdId="home" householdName="家" onForbidden={reload} />); });
}

async function create() {
  change(' Bot ');
  await click('產生 Token');
}

async function reveal() {
  rows(old);
  await mount();
  reply(201, issued);
  await create();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetcher.mockReset());
  vi.stubGlobal('navigator', { clipboard: { writeText: writeText.mockReset().mockResolvedValue(undefined) } });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, 'execCommand');
});

test('loading is announced outside the busy list, retry restores focus and empty state', async () => {
  const finish = delay();
  await mount();
  expect(fetcher).toHaveBeenCalledWith(path, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(input()).toBeDisabled();
  expect(document.querySelectorAll('.mcp-skeleton[aria-hidden=true] .row')).toHaveLength(2);
  const loading = screen.getByRole('status');
  expect(loading).toHaveTextContent('正在載入 Token…');
  expect(loading.closest('[aria-busy]')).toBeNull();
  fireEvent.submit(input().closest('form')!);
  await finish(503);
  expect(screen.getByRole('alert')).toHaveTextContent('無法載入 Token 清單');
  expect(input()).toBeDisabled();
  reply(200, {});
  await click('重試');
  rows();
  await click('重試');
  expect(title()).toHaveFocus();
  expect(screen.getByText(/尚未建立 API Token/)).toHaveTextContent('「家」');
  expect(screen.getByRole('status')).toBe(loading);
  expect(input()).toHaveAttribute('maxlength', '50');
  expect(input()).toHaveAccessibleDescription(/最多 50 字/);
  change('   ');
  expect(button('產生 Token')).toBeDisabled();
  fireEvent.submit(input().closest('form')!);
  expect(fetcher).toHaveBeenCalledTimes(3);
});

test('validates UTF-16 length and NUL, handles invalid_name and 413 without losing the draft', async () => {
  rows();
  await mount();
  for (const value of ['😀'.repeat(26), 'X\0', '😀'.repeat(25)]) {
    change(value);
    if (value.length === 50) reply(400, { error: 'invalid_name' });
    await click('產生 Token');
    expect(input()).toHaveAttribute('aria-invalid', 'true');
    expect(input()).toHaveFocus();
    expect(screen.getByRole('alert')).toHaveTextContent('這個名稱無法使用');
  }
  expect(fetcher).toHaveBeenCalledTimes(2);
  reply(413);
  await create();
  expect(screen.getByRole('alert')).toHaveTextContent('無法產生 Token');
  expect(button('產生 Token')).toHaveFocus();
  expect(input()).toHaveValue(' Bot ');
});

test('serializes POST, shows the secret once, copies absolute URL and real JSON, clears the reveal', async () => {
  rows(old);
  await mount();
  await click(revoke(1));
  const finish = delay();
  await create();
  expect(input()).toHaveAttribute('readonly');
  expect(button('產生中…')).toHaveAttribute('aria-disabled', 'true');
  expect(button(revoke(1))).toHaveAttribute('aria-disabled', 'true');
  await click(revoke(1));
  await click('產生中…');
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher).toHaveBeenLastCalledWith(path, expect.objectContaining({ method: 'POST', body: '{"name":"Bot"}' }));
  await finish(201, issued);
  expect(getRole('heading', { name: /的 Token 已產生/ })).toHaveFocus();
  expect(screen.getByRole('region')).toHaveAccessibleName('「Bot」的 Token 已產生');
  expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('剛建立');
  expect(screen.getByText('2／10 把')).toBeVisible();
  expect(document.querySelectorAll('time')).toHaveLength(3);
  expect(document.querySelector('time')).toHaveAttribute('datetime', createdAt);
  const secret = screen.getByLabelText('Token');
  expect(secret).toHaveValue(issued.token);
  expect(secret).not.toHaveAttribute('name');
  expect(secret).toHaveAttribute('autocomplete', 'off');
  expect(secret).toHaveAttribute('readonly');
  const url = location.origin + '/mcp';
  expect(screen.getByLabelText('MCP 端點')).toHaveValue(url);
  await click('複製 MCP 端點');
  expect(writeText).toHaveBeenCalledWith(url);
  await click(hide);
  expect(button('取消')).toHaveFocus();
  escape();
  expect(button(hide)).toHaveFocus();
  expect(document.querySelector('details')).not.toHaveAttribute('open');
  fireEvent.click(screen.getByText('連線設定範例'));
  await click('複製連線設定範例');
  expect(JSON.parse(writeText.mock.calls[1][0])).toEqual({ mcpServers: {
    'fresh-days': { type: 'http', url, headers: { Authorization: 'Bearer ' + issued.token } },
  } });
  tick();
  expect(live()).toHaveTextContent('已複製連線設定範例');
  expect(button('複製連線設定範例')).toHaveClass('is-copied');
  tick(3000);
  expect(button('複製連線設定範例')).not.toHaveClass('is-copied');
  expect(JSON.stringify([localStorage, sessionStorage, location.href])).not.toContain(issued.token);
  await click(hide);
  expect(input()).toHaveFocus();
  expect(input()).toHaveValue('');
  expect(document.body.innerHTML).not.toContain(issued.token);
  expect(screen.queryByText('剛建立')).toBeNull();
  tick();
  expect(live()).toHaveTextContent('已隱藏 Token');
});

test('copy fallback selects the input or entire pre and manual copies still require confirmation', async () => {
  await reveal();
  writeText.mockRejectedValue(new Error());
  await click('複製 Token');
  const field = screen.getByLabelText('Token') as HTMLInputElement;
  expect(field).toHaveFocus();
  expect(field.selectionEnd).toBe(issued.token.length);
  tick();
  expect(live()).toHaveTextContent('無法自動複製');
  document.execCommand = vi.fn().mockReturnValue(false);
  fireEvent.click(screen.getByText('連線設定範例'));
  await click('複製連線設定範例');
  expect(window.getSelection()!.toString()).toContain(issued.token);
  await click(hide);
  await click(revoke(1));
  expect(screen.queryByText('確認隱藏')).toBeNull();
  await click(hide);
  expect(screen.queryByText('確認撤銷')).toBeNull();
  await click('確認隱藏');
  expect(input()).toHaveFocus();
});

test('execCommand success counts as a backup, hiding number ten focuses the list', async () => {
  rows(...ten.slice(1));
  await mount();
  reply(201, { ...issued, mcpEndpoint: undefined });
  await create();
  vi.stubGlobal('navigator', {});
  document.execCommand = vi.fn().mockReturnValue(true);
  await click('複製 Token');
  expect(document.execCommand).toHaveBeenCalledWith('copy');
  expect(button('複製 Token')).toHaveFocus();
  await click(hide);
  expect(title()).toHaveFocus();
  expect(input()).toBeDisabled();
  expect(input()).toHaveAccessibleDescription(/已達 10 把上限/);
});

test.each(['full', 'available', 'failed'])('409 verifies the current count before unlocking (%s)', async (result) => {
  rows(old);
  await mount();
  reply(409, { error: 'token_limit_reached' });
  const finish = delay();
  await create();
  expect(button('確認中…')).toHaveFocus();
  expect(screen.getByText(/正在更新清單/)).toHaveAttribute('role', 'status');
  expect(screen.getByRole('list')).toHaveAttribute('aria-busy', 'true');
  await click(revoke(1));
  expect(screen.queryByText('確認撤銷')).toBeNull();
  await finish(result === 'failed' ? 500 : 200, result === 'full' ? ten : []);
  expect(screen.queryByText(/正在更新清單/)).toBeNull();
  if (result === 'full') {
    expect(title()).toHaveFocus();
    expect(screen.getByText('10／10 把・已達上限')).toBeVisible();
    tick();
    expect(live()).toHaveTextContent('已達 10 把上限');
  } else if (result === 'available') {
    expect(button('產生 Token')).toHaveFocus();
    expect(screen.getByRole('alert')).toHaveTextContent('目前未達上限');
  } else {
    expect(screen.getByRole('alert')).toHaveTextContent('無法載入');
    expect(input()).toBeDisabled();
  }
});

test.each(['GET', 'POST', 'DELETE'])('403 during %s removes controls and all personal data', async (method) => {
  if (method === 'DELETE') await reveal();
  if (method === 'POST') {
    rows(old);
    await mount();
  }
  reply(403);
  if (method === 'GET') await mount();
  if (method === 'POST') await create();
  if (method === 'DELETE') {
    await click(revoke(1));
    await click('確認撤銷');
  }
  expect(title()).toHaveFocus();
  expect(screen.getByRole('alert')).toHaveTextContent('無法管理這個家庭的 Token');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('list')).toBeNull();
  expect(document.body.innerHTML).not.toContain(issued.token);
  await click('重新載入家庭清單');
  expect(reload).toHaveBeenCalled();
});

test('lost response without matches can be rechecked against the original IDs and dismissed', async () => {
  rows(old);
  await mount();
  fetcher.mockRejectedValueOnce(new TypeError());
  rows(old, token(3, 'Another'));
  await create();
  expect(input()).toHaveValue(' Bot ');
  expect(screen.getByText(/目前沒有新的「Bot」/)).toBeVisible();
  await click(revoke(1));
  const finish = delay();
  await click('確認撤銷');
  await click('重新整理清單');
  expect(fetcher).toHaveBeenCalledTimes(4);
  await finish(204);
  rows(old, token(2, ' Bot '));
  await click('重新整理清單');
  expect(screen.getByText('可能是本次建立')).toBeVisible();
  tick();
  expect(live()).toHaveTextContent('請先核對建立時間與前綴');
  expect(document.body.textContent).not.toContain('請撤銷');
  await click('知道了');
  expect(screen.queryByText('可能是本次建立')).toBeNull();
});

test('unknown outcome survives repeated failed GETs and retry, never singles out one of several matches', async () => {
  rows(old);
  await mount();
  reply(502);
  reply(500);
  await create();
  reply(500);
  await click('重試');
  expect(screen.getByText(/無法確認 Token/)).toBeVisible();
  expect(screen.queryByText(/正在確認/)).toBeNull();
  rows(token(2), token(3), old);
  await click('重試');
  expect(screen.getAllByText('同名新項目')).toHaveLength(2);
  expect(screen.getByText(/無法判斷哪一把/)).toBeVisible();
  await click(revoke(2));
  reply(204);
  await click('確認撤銷');
  expect(button(revoke(3))).toHaveFocus();
  expect(screen.getByText(/原先找到 2 把同名新項目，目前剩下 1 把/)).toBeVisible();
  expect(screen.getByText('同名新項目')).toBeVisible();
  await click(revoke(3));
  reply(204);
  await click('確認撤銷');
  expect(screen.queryByText('知道了')).toBeNull();
});

test('revoke identifies duplicates, supports escape, locks all writes and handles 404 with refresh', async () => {
  rows(old, token(2));
  await mount();
  await click(revoke(1));
  expect(button('取消')).toHaveFocus();
  expect(button('取消')).toHaveAccessibleDescription(/fd_mcp_0001…/);
  expect(button(revoke(1))).toHaveAttribute('aria-expanded', 'true');
  expect(button(revoke(1))).toHaveAttribute('aria-controls', 'mcp-confirm-1');
  escape();
  expect(button(revoke(1))).toHaveFocus();
  change('Draft');
  await click(revoke(2));
  const finish = delay();
  const refresh = delay();
  await click('確認撤銷');
  expect(button('撤銷中…')).toHaveAttribute('aria-disabled', 'true');
  expect(button('產生 Token')).toHaveAttribute('aria-disabled', 'true');
  await click('產生 Token');
  await click('取消');
  await click('撤銷中…');
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher).toHaveBeenLastCalledWith(path + '/2', expect.objectContaining({ method: 'DELETE' }));
  await finish(404);
  expect(button(revoke(1))).toHaveFocus();
  expect(screen.getByText(/已無法使用/)).toBeVisible();
  expect(screen.getByRole('list')).toHaveAttribute('aria-busy', 'true');
  await refresh(200, [old]);
  await click(revoke(1));
  reply(204);
  await click('確認撤銷');
  expect(input()).toHaveFocus();
  tick();
  expect(live()).toHaveTextContent('已撤銷「Bot」');
});

test.each(['row', 'input'])('404 refresh removes the next token while focus is on the %s', async (target) => {
  rows(old, token(2));
  await mount();
  await click(revoke(1));
  reply(404);
  const refresh = delay();
  await click('確認撤銷');
  expect(button(revoke(2))).toHaveFocus();
  if (target === 'input') input().focus();

  await refresh(200, []);
  expect(screen.queryByRole('list')).toBeNull();
  expect(target === 'input' ? input() : title()).toHaveFocus();
});

test('revoke errors override the confirmation paragraph colour', () => {
  expect(styles).toMatch(/\.mcp-token \.confirm-block > \.field-error\s*\{[^}]*color:\s*var\(--danger-text\)/);
});

test.each([1, 2])('failed DELETE %i waits for hide confirmation before restoring the correct retry', async (id) => {
  await reveal();
  await click(revoke(id));
  const finish = delay();
  await click('確認撤銷');
  await click(hide);
  await finish(503);
  tick();
  expect(live()).toHaveTextContent('無法撤銷 Token');
  expect(button('取消')).toHaveFocus();
  await click(id === 1 ? '取消' : '確認隱藏');
  expect(button(revoke(id))).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('alert')).toHaveTextContent('無法撤銷');
  expect(id === 1 ? button(hide) : input()).toHaveFocus();
});

test('closing hide before DELETE fails restores busy state, failure focuses retry, success clears secret', async () => {
  await reveal();
  await click(revoke(2));
  const finish = delay();
  await click('確認撤銷');
  await click(hide);
  escape();
  expect(button('撤銷中…')).toBeVisible();
  await finish(500);
  expect(button('確認撤銷')).toHaveFocus();
  reply(204);
  await click('確認撤銷');
  expect(button(revoke(1))).toHaveFocus();
  expect(document.body.innerHTML).not.toContain(issued.token);
});

test.each(['hide', 'revoke', 'pagehide', 'unmount'])('late clipboard completion after %s cannot bypass the next confirmation', async (action) => {
  await reveal();
  let finish!: () => void;
  writeText.mockReturnValueOnce(new Promise<void>((done) => { finish = done; }));
  await click('複製 Token');
  expect(writeText).toHaveBeenCalledWith(issued.token);
  if (action === 'hide') {
    await click(hide);
    await click('確認隱藏');
  } else if (action === 'revoke') {
    await click(revoke(2));
    reply(204);
    await click('確認撤銷');
  } else if (action === 'pagehide') {
    await transition('pagehide');
    expect(document.body.innerHTML).not.toContain(issued.token);
    rows(old);
    await transition('pageshow');
  } else {
    cleanup();
    rows(old);
    await mount();
  }
  expect(document.body.innerHTML).not.toContain(issued.token);
  reply(201, { ...issued, id: '3', token: 'next' });
  await create();
  await act(async () => finish());
  await click(hide);
  expect(button('確認隱藏')).toBeVisible();
});

test('bfcache invalidates old reads and POST, intersects existing candidate IDs on subsequent restores', async () => {
  const stale = delay();
  await mount();
  await transition('pageshow', false);
  await transition('pagehide');
  expect(fetcher.mock.calls[0][1]!.signal!.aborted).toBe(true);
  rows(old);
  await transition('pageshow');
  const post = delay();
  await create();
  await transition('pagehide');
  rows(old, token(2), token(3));
  await transition('pageshow');
  await post(201, issued);
  await stale(200, []);
  expect(document.body.innerHTML).not.toContain(issued.token);
  expect(screen.getAllByText('同名新項目')).toHaveLength(2);
  await transition('pagehide');
  rows(token(2), token(4));
  await transition('pageshow');
  expect(screen.getByText(/目前剩下 1 把/)).toBeVisible();
  await transition('pagehide');
  rows(token(4));
  await transition('pageshow');
  expect(screen.queryByText('知道了')).toBeNull();
});

test('bfcache keeps the original snapshot across a failed verification and an interrupted retry', async () => {
  rows(old);
  await mount();
  reply(201, {});
  reply(503);
  await create();
  await transition('pagehide');
  reply(503);
  await transition('pageshow');
  const stale = delay();
  await click('重試');
  await transition('pagehide');
  rows(old, ...ten);
  await transition('pageshow');
  await stale(200, []);
  expect(screen.getAllByText('同名新項目')).toHaveLength(10);
  expect(title()).toHaveFocus();
});

test('404 refresh failure preserves focus on a still usable secret control', async () => {
  await reveal();
  await click(revoke(1));
  reply(404);
  const finish = delay();
  await click('確認撤銷');
  const secret = screen.getByLabelText('Token');
  secret.focus();
  fireEvent.keyDown(secret, { key: 'Tab' });
  await finish(503);
  expect(secret).toHaveFocus();
  expect(screen.getByRole('alert')).toHaveTextContent('無法載入 Token 清單');
});

test('refresh removes the reveal if another device has already revoked that token', async () => {
  await reveal();
  await click(revoke(1));
  reply(404);
  const refresh = delay();
  await click('確認撤銷');
  const secret = screen.getByLabelText('Token');
  secret.focus();
  expect(secret).toHaveFocus();
  await refresh(200, [token(3)]);
  expect(document.body.innerHTML).not.toContain(issued.token);
  expect(title()).toHaveFocus();
  expect(button(revoke(3))).toBeVisible();
});

test('refresh clears the reveal and keeps focus on a surviving revoke button', async () => {
  rows(old, token(5));
  await mount();
  reply(201, issued);
  await create();
  expect(document.body.innerHTML).toContain(issued.token);
  await click(revoke(1));
  reply(404);
  const refresh = delay();
  await click('確認撤銷');
  const remaining = button(revoke(5));
  expect(remaining).toHaveFocus();

  await refresh(200, [token(5)]);
  expect(document.querySelector('.mcp-issued')).toBeNull();
  expect(document.body.innerHTML).not.toContain(issued.token);
  expect(remaining).toHaveFocus();
});

/** Mounts the card inside a household page that records its draft registration. */
async function mountScoped() {
  let draft!: Draft;
  const scope: HouseholdScope = {
    locked: false, ready: () => true, begin: () => () => {}, current: () => true, edited: () => {},
    register: (registered) => { draft = registered; return () => {}; },
  };
  await act(async () => {
    render(<HouseholdScopeContext.Provider value={scope}>
      <HouseholdMcpTokens householdId="home" householdName="家" onForbidden={reload} />
    </HouseholdScopeContext.Provider>);
  });
  return () => draft;
}

test('a name is no draft only while it is being sent; refreshing the list after a lost response keeps an edited name', async () => {
  rows(old);
  const draft = await mountScoped();
  change('Bot');
  expect(draft().dirty()).toBe(true);
  const post = delay();
  await click('產生 Token');
  expect(draft().dirty()).toBe(false);
  const verify = delay();
  await post(502);
  expect(button('確認中…')).toBeVisible();
  expect(draft().dirty()).toBe(false);
  await verify(200, [old]);
  expect(screen.getByText(/目前沒有新的「Bot」/)).toBeVisible();
  expect(draft().dirty()).toBe(true);
  change('Bot 2');
  const refresh = delay();
  await click('重新整理清單');
  expect(button('確認中…')).toBeVisible();
  expect(draft().dirty()).toBe(true);
  await refresh(200, [old]);
  expect(draft().dirty()).toBe(true);
  expect(input()).toHaveValue('Bot 2');
  await act(async () => { draft().clear(); });
  expect(input()).toHaveValue('');
});

test('a refused name stays a draft while the limit is checked, and a revealed token leaves none', async () => {
  rows(old);
  const draft = await mountScoped();
  change('Bot');
  reply(409, { error: 'token_limit_reached' });
  const limit = delay();
  await click('產生 Token');
  expect(button('確認中…')).toBeVisible();
  expect(draft().dirty()).toBe(true);
  reply(201, issued);
  await limit(200, [old]);
  await click('產生 Token');
  expect(screen.getByText('「Bot」的 Token 已產生')).toBeVisible();
  expect(draft().dirty()).toBe(false);
  await click(hide);
  await click('確認隱藏');
  change('Next');
  expect(draft().dirty()).toBe(true);
});

test.each(['POST', 'GET', 'DELETE'])('403 during %s clears the hidden name instead of keeping an unreachable draft', async (method) => {
  rows(old);
  const draft = await mountScoped();
  change('Bot');
  reply(403);
  if (method === 'POST') await click('產生 Token');
  if (method === 'GET') {
    rows(old);
    fetcher.mockReset();
    reply(404, { error: 'token_not_found' });
    reply(403);
    await click(revoke(1));
    await click('確認撤銷');
  }
  if (method === 'DELETE') {
    await click(revoke(1));
    await click('確認撤銷');
  }
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.getByText('無法管理這個家庭的 Token')).toBeVisible();
  expect(draft().dirty()).toBe(false);
});

// #57 item 4: after a revoke gets 404, the 'removed' refresh may natively disable the focused form control (the list
// reaches the limit, or the empty name disables 產生 Token once nothing is busy). Focus must move to the list title.
describe('#57 focus after a 404 refresh disables the focused form control', () => {
  const nine = Array.from({ length: 9 }, (_, i) => token(i + 3));
  const eight = nine.slice(1);
  const refilled = [...eight, token(20), token(21)];

  async function revokeGone(initial = nine, draft = '') {
    rows(...initial);
    await mount();
    if (draft) change(draft);
    await click(revoke(Number(initial[0].id)));
    reply(404);
    const refresh = delay();
    await click('確認撤銷');
    return refresh;
  }

  test('name field focused, refresh reaches the limit: title takes focus', async () => {
    const refresh = await revokeGone();
    input().focus();
    await refresh(200, refilled);
    expect(input()).toBeDisabled();
    expect(title()).toHaveFocus();
  });

  test('產生 Token focused with a name, refresh reaches the limit: title takes focus', async () => {
    const refresh = await revokeGone(nine, 'Draft');
    button('產生 Token').focus();
    expect(button('產生 Token')).toHaveFocus();
    await refresh(200, refilled);
    expect(button('產生 Token')).toBeDisabled();
    expect(title()).toHaveFocus();
  });

  test('產生 Token focused with an empty name, refresh stays below the limit: title takes focus', async () => {
    const refresh = await revokeGone();
    button('產生 Token').focus();
    expect(button('產生 Token')).toHaveFocus();
    await refresh(200, eight);
    expect(button('產生 Token')).toBeDisabled();
    expect(input()).toBeEnabled();
    expect(title()).toHaveFocus();
  });

  test('the only token is gone, focus falls to the name field, refresh returns ten: title takes focus', async () => {
    const refresh = await revokeGone([token(3)]);
    expect(input()).toHaveFocus();
    await refresh(200, ten);
    expect(input()).toBeDisabled();
    expect(title()).toHaveFocus();
  });

  test('control: name field focused, refresh stays below the limit: focus stays', async () => {
    const refresh = await revokeGone();
    input().focus();
    await refresh(200, eight);
    expect(input()).toBeEnabled();
    expect(input()).toHaveFocus();
  });

  test('control: 產生 Token focused with a name, refresh stays below the limit: focus stays', async () => {
    const refresh = await revokeGone(nine, 'Draft');
    button('產生 Token').focus();
    await refresh(200, eight);
    expect(button('產生 Token')).toBeEnabled();
    expect(button('產生 Token')).toHaveFocus();
  });

  test('control: a surviving revoke button keeps focus when the refresh reaches the limit', async () => {
    const refresh = await revokeGone();
    expect(button(revoke(4))).toHaveFocus();
    await refresh(200, refilled);
    expect(button(revoke(4))).toHaveFocus();
  });

  test('regression: name field focused, refresh fails: title takes focus as before', async () => {
    const refresh = await revokeGone();
    input().focus();
    await refresh(503);
    expect(title()).toHaveFocus();
  });
});
