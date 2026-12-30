// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Shell, useLists } from './Shell';

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const soon = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const milk = { id: 'milk', name: '鮮奶', quantity: 2, unit: '瓶', location: 'fridge', category: 'dairy', expiresAt: soon, status: 'active', version: 1 };
const egg = { id: 'egg', name: '雞蛋', quantity: 6, unit: '個', location: 'fridge', category: 'protein', expiresAt: null, status: 'active', version: 1 };
const salt = { id: 'salt', name: '鹽', completed: false, version: 1 };
const sugar = { id: 'sugar', name: '糖', completed: true, version: 1 };

type Lists = { inventory: unknown[]; shopping: unknown[] };
/** A fake API for two households; `offline` fails every request like fetch without a network. */
function serve() {
  const server = {
    offline: false,
    status: 200,
    data: { home: { inventory: [milk, egg], shopping: [salt, sugar] }, cottage: { inventory: [], shopping: [] } } as Record<string, Lists>,
    hang: null as null | ((path: string, init?: RequestInit) => boolean),
    /** Fails the requests held by `hang`, in order. */
    held: [] as ((error: Error) => void)[],
    writes: [] as string[],
    recipes: { mode: 'none', date: soon, recipes: [] } as unknown,
  };
  vi.stubGlobal('fetch', vi.fn((path: string, init?: RequestInit) => {
    if (server.hang?.(path, init)) return new Promise((_resolve, reject) => { server.held.push(reject); });
    if (server.offline) return Promise.reject(new TypeError('Failed to fetch'));
    const method = init?.method ?? 'GET';
    if (path.endsWith('/recipes/recommendations')) return Promise.resolve(json(server.recipes));
    const [, household, list] = /^\/api\/households\/([^/]+)\/(inventory|shopping)/.exec(path)!;
    const data = server.data[household];
    if (method === 'GET') return Promise.resolve(server.status === 200 ? json(data[list as keyof Lists]) : json({}, server.status));
    server.writes.push(`${method} ${path}`);
    if (method === 'DELETE') {
      const id = new URL(path, 'http://x').searchParams.get('id');
      data[list as keyof Lists] = data[list as keyof Lists].filter((entry) => (entry as { id: string }).id !== id);
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    const body = JSON.parse(init!.body as string);
    return Promise.resolve(json({ ...body, id: body.id ?? 'new', version: 2 }));
  }));
  return server;
}

let switchHousehold: (id: string) => void;
function App() {
  const [household, setHousehold] = useState('home');
  switchHousehold = setHousehold;
  const lists = useLists({ householdId: household, code: '' });
  return <Shell lists={lists} householdName="台中家" unset={null} household={<p>家庭設定</p>} />;
}
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function settle() {
  for (let index = 0; index < 8; index++) await tick();
}
async function renderAt(path: string) {
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: <App /> }], { initialEntries: [path] })} />);
  await settle();
}
const goOffline = (server: ReturnType<typeof serve>) => {
  server.offline = true;
  act(() => { window.dispatchEvent(new Event('offline')); });
};
async function goOnline(server: ReturnType<typeof serve>) {
  server.offline = false;
  act(() => { window.dispatchEvent(new Event('online')); });
  await settle();
}
const bar = () => document.getElementById('offline-status')!;
const toast = () => document.querySelector('.toast')!;
const expectLocked = (control: HTMLElement) => {
  expect(control).toHaveAttribute('aria-disabled', 'true');
  expect(control).toHaveAttribute('aria-describedby', expect.stringContaining('offline-status'));
  expect(control).not.toBeDisabled();
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('offline, adding food is locked everywhere but still visible, and pressing it says why', async () => {
  serve();
  const server = serve();
  await renderAt('/inventory');
  goOffline(server);
  const fab = document.querySelector<HTMLButtonElement>('.fab')!;
  expectLocked(fab);
  const desktop = document.querySelector<HTMLButtonElement>('.page-head .btn.primary')!;
  expectLocked(desktop);
  expect(bar()).toHaveTextContent('離線模式');
  fireEvent.click(fab);
  fireEvent.click(desktop);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  // The bar is emptied, then written again, so its reason is announced once more.
  expect(bar().querySelector('.offline-text')).toBeEmptyDOMElement();
  await tick(50);
  expect(bar()).toHaveTextContent('離線模式');
  expect(document.querySelector('.shell')).toHaveClass('offline-visible');
});

test('offline, "用掉" and the "⋯" menu items are locked; the menu still opens and its items only close it', async () => {
  const server = serve();
  await renderAt('/inventory');
  goOffline(server);
  const use = screen.getByRole('button', { name: '用掉 鮮奶' });
  expectLocked(use);
  fireEvent.click(use);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  const more = screen.getByRole('button', { name: '更多操作：鮮奶' });
  expect(more).not.toHaveAttribute('aria-disabled');
  fireEvent.click(more);
  for (const name of ['編輯 鮮奶', '刪除 鮮奶']) {
    const item = screen.getByRole('menuitem', { name });
    expectLocked(item);
  }
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }), { detail: 1 });
  expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  expect(more).toHaveFocus();
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
  fireEvent.click(more);
  fireEvent.click(screen.getByRole('menuitem', { name: '編輯 鮮奶' }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  await tick(6000);
  expect(server.writes).toEqual([]);
  // Searching is browsing, so it stays; adding the searched name does not.
  fireEvent.change(screen.getByRole('searchbox', { name: '搜尋食材' }), { target: { value: '豆腐' } });
  const addSearched = screen.getByRole('button', { name: '加入「豆腐」' });
  expectLocked(addSearched);
  fireEvent.click(addSearched);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  for (const clear of screen.getAllByRole('button', { name: '清除搜尋' })) expect(clear).not.toHaveAttribute('aria-disabled');
});

test('online again, the same controls open their panels', async () => {
  const server = serve();
  await renderAt('/inventory');
  goOffline(server);
  await goOnline(server);
  expect(bar()).toHaveTextContent('已更新至最新資料');
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '編輯 鮮奶' }));
  expect(screen.getByRole('dialog', { name: '編輯食材' })).toBeInTheDocument();
});

test('offline on today, "用掉" and adding the missing ingredients are locked', async () => {
  const server = serve();
  server.data.home.shopping = [];
  server.recipes = { mode: 'expiring', date: soon, recipes: [{ id: 'milk-egg', title: '鮮奶蒸蛋', steps: ['蒸。'],
    uses: [{ inventoryId: 'milk', name: '鮮奶', expiresAt: soon }], missing: [{ key: 'salt', name: '鹽', shoppingIds: [] }], seasonings: [] }] };
  await renderAt('/today');
  fireEvent.click(screen.getByRole('button', { name: /鮮奶蒸蛋/ }));
  goOffline(server);
  const use = screen.getByRole('button', { name: '用掉 鮮奶' });
  expectLocked(use);
  fireEvent.click(use);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  const addMissing = screen.getByRole('button', { name: '加入採買清單（1 項）' });
  expectLocked(addMissing);
  fireEvent.click(addMissing);
  await settle();
  expect(server.writes).toEqual([]);
  await goOnline(server);
  fireEvent.click(screen.getByRole('button', { name: '加入採買清單（1 項）' }));
  await settle();
  expect(server.writes.length).toBeGreaterThan(0);
});

test('offline with an empty inventory, its add button is locked too', async () => {
  const server = serve();
  server.data.home.inventory = [];
  await renderAt('/today');
  goOffline(server);
  const add = within(screen.getByRole('heading', { name: '冰箱還是空的' }).parentElement!).getByRole('button', { name: '加入食材' });
  expectLocked(add);
  fireEvent.click(add);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  cleanup();
  server.offline = false;
  await renderAt('/inventory');
  goOffline(server);
  const inventoryAdd = within(screen.getByRole('heading', { name: '冰箱還是空的' }).parentElement!).getByRole('button', { name: '加入食材' });
  expectLocked(inventoryAdd);
  fireEvent.click(inventoryAdd);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

test('offline shopping keeps what was typed, never toggles or removes, and sends nothing', async () => {
  const server = serve();
  await renderAt('/shopping');
  goOffline(server);
  const field = screen.getByRole('textbox', { name: '新增採買項目' });
  fireEvent.change(field, { target: { value: '醬油' } });
  const add = screen.getByRole('button', { name: '加入' });
  expectLocked(add);
  fireEvent.submit(field.closest('form')!);
  fireEvent.click(add);
  expect(field).toHaveValue('醬油');
  // A duplicate is still pointed out while typing.
  fireEvent.change(field, { target: { value: '鹽' } });
  expect(screen.getByText('清單裡已經有「鹽」')).toBeInTheDocument();
  const box = screen.getByRole('checkbox', { name: '鹽' });
  expectLocked(box);
  expect(box.closest('label')).toHaveClass('check', 'is-locked');
  // The click is cancelled, so the browser puts the box back (jsdom does not, so only the cancellation is checked).
  expect(fireEvent.click(box)).toBe(false);
  expect(fireEvent.click(screen.getByText('鹽', { selector: 'span' }))).toBe(true);
  expect(fireEvent.click(screen.getByRole('checkbox', { name: '糖' }))).toBe(false);
  const remove = screen.getByRole('button', { name: '移除 鹽' });
  expectLocked(remove);
  fireEvent.click(remove);
  await settle();
  expect(screen.getByText('鹽', { selector: 'span' })).toBeInTheDocument();
  expect(server.writes).toEqual([]);

  await goOnline(server);
  expect(box.closest('label')).not.toHaveClass('is-locked');
  fireEvent.click(box);
  await settle();
  expect(server.writes).toEqual(['PUT /api/households/home/shopping/item?id=salt']);
});

test('a request in flight keeps its native disabled state when the network drops', async () => {
  const server = serve();
  await renderAt('/shopping');
  server.hang = (_path, init) => init?.method === 'PUT';
  fireEvent.click(screen.getByRole('checkbox', { name: '鹽' }));
  goOffline(server);
  const remove = screen.getByRole('button', { name: '移除 鹽' });
  expect(remove).toBeDisabled();
  expect(remove).not.toHaveAttribute('aria-disabled');
});

test('a "復原" after using food is a write, so it is locked offline', async () => {
  const server = serve();
  await renderAt('/inventory');
  fireEvent.click(screen.getByRole('button', { name: '用掉 雞蛋' }));
  fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
  await settle();
  expect(toast()).toHaveTextContent('雞蛋 已用完');
  goOffline(server);
  const undo = within(toast() as HTMLElement).getByRole('button', { name: '復原' });
  expectLocked(undo);
  server.writes = [];
  fireEvent.click(undo);
  await settle();
  expect(server.writes).toEqual([]);
  await goOnline(server);
});

test('using food that never gets an answer says it was not saved', async () => {
  const server = serve();
  await renderAt('/inventory');
  fireEvent.click(screen.getByRole('button', { name: '用掉 雞蛋' }));
  server.offline = true;
  fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
  await settle();
  expect(screen.getAllByText('沒有儲存成功，請再試一次。').length).toBeGreaterThan(0);
  expect(bar()).toHaveTextContent('離線模式');
});

test('a deletion whose countdown ends offline is not sent and the food comes back', async () => {
  const server = serve();
  await renderAt('/inventory');
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }), { detail: 1 });
  expect(screen.queryByText('鮮奶', { selector: 'strong' })).not.toBeInTheDocument();
  goOffline(server);
  await tick(5000);
  expect(server.writes).toEqual([]);
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
  expect(toast()).toHaveTextContent('目前離線，「鮮奶」沒有刪除');
});

test('the undo of a pending deletion stays available offline', async () => {
  const server = serve();
  await renderAt('/inventory');
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }), { detail: 1 });
  goOffline(server);
  const undo = within(toast() as HTMLElement).getByRole('button', { name: '復原' });
  expect(undo).not.toHaveAttribute('aria-disabled');
  fireEvent.click(undo);
  expect(toast()).toHaveTextContent('已復原 鮮奶');
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
});

async function deleteUnanswered(server: ReturnType<typeof serve>, name: string, path = '/inventory') {
  fireEvent.click(screen.getByRole('button', { name: `更多操作：${name}` }));
  fireEvent.click(screen.getByRole('menuitem', { name: `刪除 ${name}` }), { detail: 1 });
  await tick(4999);
  server.offline = true;
  await tick(1);
  await settle();
  void path;
}

test('a deletion sent without an answer shows the food again, marked, then settles it after the next sync', async () => {
  const server = serve();
  await renderAt('/inventory');
  await deleteUnanswered(server, '鮮奶');
  const row = screen.getByText('鮮奶', { selector: 'strong' }).closest('li')!;
  expect(within(row).getByText('刪除結果待確認')).toHaveClass('row-note');
  expect(toast()).toHaveTextContent('無法確認「鮮奶」是否已刪除，連線後會重新整理清單');
  expect(bar()).toHaveTextContent('離線模式');
  expectLocked(within(row).getByRole('button', { name: '用掉 鮮奶' }));
  await tick(4999);
  expect(toast()).toHaveTextContent('無法確認「鮮奶」是否已刪除');
  await tick(1);
  expect(toast()).toBeEmptyDOMElement();

  // The server did delete it.
  server.data.home.inventory = [egg];
  const writes = server.writes.length;
  await goOnline(server);
  expect(server.writes.length).toBe(writes);
  expect(screen.queryByText('鮮奶', { selector: 'strong' })).not.toBeInTheDocument();
  expect(toast()).toHaveTextContent('「鮮奶」已刪除');
});

test('an unanswered deletion the server never received is unmarked and can be deleted again', async () => {
  const server = serve();
  await renderAt('/today');
  await deleteFromToday(server);
  expect(screen.getByText('刪除結果待確認')).toBeInTheDocument();
  await goOnline(server);
  expect(screen.queryByText('刪除結果待確認')).not.toBeInTheDocument();
  expect(toast()).toHaveTextContent('「鮮奶」沒有刪除，需要的話請再刪除一次');
});

async function deleteFromToday(server: ReturnType<typeof serve>) {
  // Today has no menu: delete from the inventory, then come back.
  fireEvent.click(screen.getByRole('link', { name: '看全部庫存' }));
  await settle();
  await deleteUnanswered(server, '鮮奶');
  fireEvent.click(screen.getByRole('link', { name: '今天' }));
  await settle();
}

test('a failed sync keeps the unanswered deletion marked; the retry that succeeds settles it', async () => {
  const server = serve();
  await renderAt('/inventory');
  await deleteUnanswered(server, '鮮奶');
  server.status = 503;
  await goOnline(server);
  expect(bar()).toHaveTextContent('已恢復連線，但無法更新資料');
  expect(screen.getByText('刪除結果待確認')).toBeInTheDocument();
  server.status = 200;
  fireEvent.click(within(bar()).getByRole('button', { name: '重試' }));
  await settle();
  expect(screen.queryByText('刪除結果待確認')).not.toBeInTheDocument();
  expect(toast()).toHaveTextContent('「鮮奶」沒有刪除，需要的話請再刪除一次');
});

test('two unanswered deletions settled by one sync get one combined message', async () => {
  const server = serve();
  await renderAt('/inventory');
  server.hang = (_path, init) => init?.method === 'DELETE';
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }), { detail: 1 });
  await tick(5000);
  // The second deletion waits for the first one, still on its way.
  fireEvent.click(screen.getByRole('button', { name: '更多操作：雞蛋' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 雞蛋' }), { detail: 1 });
  await tick(5000);
  expect(server.held).toHaveLength(1);
  server.hang = null;
  server.offline = true;
  await act(async () => server.held[0](new TypeError('Failed to fetch')));
  await settle();
  expect(screen.getAllByText('刪除結果待確認')).toHaveLength(2);
  server.data.home.inventory = [egg];
  await goOnline(server);
  expect(screen.queryByText('刪除結果待確認')).not.toBeInTheDocument();
  expect(screen.queryByText('鮮奶', { selector: 'strong' })).not.toBeInTheDocument();
  expect(toast()).toHaveTextContent('已重新整理清單，請確認剛才的刪除結果');
});

test('switching households sends a pending deletion through the old household; an unanswered one says where to check', async () => {
  const server = serve();
  await renderAt('/inventory');
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }), { detail: 1 });
  server.offline = true;
  act(() => switchHousehold('cottage'));
  await settle();
  expect(toast()).toHaveTextContent('無法確認「鮮奶」是否已刪除，請稍後到原本的家庭確認');
});

test('switching households while read-only gives up a pending deletion instead of sending it', async () => {
  const server = serve();
  await renderAt('/inventory');
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }), { detail: 1 });
  goOffline(server);
  act(() => switchHousehold('cottage'));
  await settle();
  expect(server.writes).toEqual([]);
  expect(toast()).toHaveTextContent('目前離線，「鮮奶」沒有刪除');
});

test('a read that succeeds while offline brings everything up to date', async () => {
  const server = serve();
  await renderAt('/inventory');
  goOffline(server);
  server.offline = false;
  await tick(15_000);
  await settle();
  expect(bar()).toHaveTextContent('已更新至最新資料');
});

test('a sync failing on the server keeps the lists and offers a retry', async () => {
  const server = serve();
  await renderAt('/shopping');
  goOffline(server);
  server.status = 503;
  await goOnline(server);
  expect(bar()).toHaveTextContent('已恢復連線，但無法更新資料目前仍顯示上次的清單，暫時只能瀏覽');
  expect(screen.getByText('鹽', { selector: 'span' })).toBeInTheDocument();
  expectLocked(screen.getByRole('button', { name: '移除 鹽' }));
});

test.each(['/household', '/household/'])('going offline on the household page at %s, whose guide explains it, shows no bar', async (path) => {
  const server = serve();
  await renderAt(path);
  goOffline(server);
  await settle();
  expect(document.getElementById('offline-status')).toBeNull();
  expect(document.querySelector('.shell')).not.toHaveClass('offline-visible');
  fireEvent.click(screen.getByRole('link', { name: '庫存' }));
  await settle();
  expect(bar()).toBeInTheDocument();
});

test('the bar is not shown on the household page, nor on a list page that has nothing to show', async () => {
  const server = serve();
  server.offline = true;
  await renderAt('/household');
  expect(document.getElementById('offline-status')).toBeNull();
  fireEvent.click(screen.getByRole('link', { name: '採買' }));
  await settle();
  expect(screen.getByRole('heading', { name: '目前沒有網路' })).toBeInTheDocument();
  expect(document.getElementById('offline-status')).toBeNull();
  expect(document.querySelector('.shell')).not.toHaveClass('offline-visible');
});
