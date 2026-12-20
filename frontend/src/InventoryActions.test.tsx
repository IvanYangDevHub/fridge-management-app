// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useState } from 'react';
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { Shell, useLists } from './Shell';
import styles from './styles.css?raw';
import type { FoodItem } from './inventoryApi';

const inventory = '/api/households/home/inventory';
const shopping = '/api/households/home/shopping';
const foods: FoodItem[] = [
  { id: 'milk', name: '鮮奶', quantity: 2, unit: '瓶', location: 'fridge', category: 'dairy', expiresAt: null, status: 'active', version: 1, createdAt: '2026-12-01' },
  { id: 'rice', name: '白米', quantity: 3, unit: '包', location: 'pantry', category: 'staple', expiresAt: null, status: 'active', version: 1, createdAt: '2026-12-02' },
];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
function renderInventory(path = '/inventory', initial: FoodItem[] = foods, conflictOnPut = false, conflictOnPutCalls: number[] = [], deleteConflict: 'keep' | 'remove' | null = null, failOnPutCalls: number[] = [], failDelete = false) {
  let records = [...initial];
  let putCount = 0;
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path.startsWith(inventory) && options?.method === 'PUT') {
      putCount += 1;
      if (conflictOnPut || conflictOnPutCalls.includes(putCount)) return json({}, 409);
      if (failOnPutCalls.includes(putCount)) return json({}, 500);
      const body = JSON.parse(options.body as string);
      records = records.map((food) => food.id === body.id ? { ...body, version: Number(body.version ?? 1) + 1 } : food);
      return json(records.find((food) => food.id === body.id));
    }
    if (path.startsWith(inventory) && options?.method === 'DELETE') {
      if (failDelete) return json({}, 500);
      if (deleteConflict) {
        if (deleteConflict === 'remove') records = [];
        return json({}, 409);
      }
      const id = new URL(path, 'http://local').searchParams.get('id');
      records = records.filter((food) => food.id !== id);
      return new Response(null, { status: 204 });
    }
    if (path === inventory) return json(records);
    if (path === shopping) return json([]);
    throw new Error(path);
  });
  vi.stubGlobal('fetch', fetcher);
  function App() { const location = useLocation(); return <><Shell lists={useLists({ householdId: 'home', code: '' })} householdName="家" unset={null} household={null} /><span data-testid="route">{location.pathname}</span></>; }
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: <App /> }], { initialEntries: [path] })} />);
  return fetcher;
}
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test('search and location filters combine, and clearing search restores matching rows', async () => {
  renderInventory();
  const search = await screen.findByRole('searchbox', { name: '搜尋食材' });
  fireEvent.change(search, { target: { value: '米' } });
  expect(screen.getByText('白米', { selector: 'strong' })).toBeInTheDocument();
  expect(screen.queryByText('鮮奶', { selector: 'strong' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '冷藏' }));
  expect(screen.getByText('冷藏裡找不到「米」')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '看全部位置' }));
  fireEvent.click(screen.getByRole('button', { name: '清除搜尋' }));
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
});

test('search offers a quick add for missing foods and Escape clears the query', async () => {
  renderInventory();
  const search = await screen.findByRole('searchbox', { name: '搜尋食材' });
  fireEvent.change(search, { target: { value: '豆腐' } });
  expect(screen.getByText('找不到「豆腐」')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '加入「豆腐」' }));
  expect(await screen.findByLabelText('食材名稱')).toHaveValue('豆腐');
  fireEvent.click(screen.getByRole('button', { name: '關閉' }));
  fireEvent.keyDown(search, { key: 'Escape' });
  expect(search).toHaveValue('');
});

test('search result count appears after the debounce delay', async () => {
  vi.useFakeTimers();
  renderInventory();
  await act(async () => {});
  fireEvent.change(screen.getByRole('searchbox', { name: '搜尋食材' }), { target: { value: '米' } });
  expect(document.querySelector('.search-count')).toHaveTextContent('');
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(document.querySelector('.search-count')).toHaveTextContent('找到 1 項');
});

test('a whitespace q parameter keeps the search controls available when inventory is empty', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => path === inventory ? json([]) : path === shopping ? json([]) : json(null)));
  function App() { return <Shell lists={useLists({ householdId: 'home', code: '' })} householdName="家" unset={null} household={null} />; }
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: <App /> }], { initialEntries: ['/inventory?q=%20'] })} />);
  expect(await screen.findByRole('searchbox', { name: '搜尋食材' })).toHaveValue(' ');
  expect(screen.getByRole('button', { name: '清除搜尋' })).toBeInTheDocument();
});

test('switching back to a household after flushing its delayed delete reloads its inventory', async () => {
  const records = new Map([['home', [...foods]], ['other', [] as typeof foods]]);
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    const household = path.includes('/households/other/') ? 'other' : 'home';
    if (path.includes('/inventory/item?') && options?.method === 'DELETE') {
      const id = new URL(path, 'http://local').searchParams.get('id');
      records.set(household, records.get(household)!.filter((food) => food.id !== id));
      return new Response(null, { status: 204 });
    }
    if (path.endsWith('/inventory')) return json(records.get(household));
    if (path.endsWith('/shopping')) return json([]);
    throw new Error(path);
  });
  vi.stubGlobal('fetch', fetcher);
  function App() {
    const [household, setHousehold] = useState('home');
    return <><button onClick={() => setHousehold(household === 'home' ? 'other' : 'home')}>切換家庭</button>
      <Shell lists={useLists({ householdId: household, code: '' })} householdName={household} unset={null} household={null} /></>;
  }
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: <App /> }], { initialEntries: ['/inventory'] })} />);
  await screen.findByRole('button', { name: '更多操作：鮮奶' });
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }), { detail: 1 });
  fireEvent.click(screen.getByRole('button', { name: '切換家庭' }));
  await act(async () => {});
  expect(fetcher.mock.calls.some(([path, options]) => path.includes('/households/home/inventory/item?id=milk') && (options as RequestInit | undefined)?.method === 'DELETE')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '切換家庭' }));
  await act(async () => {});
  expect(await screen.findByText('白米', { selector: 'strong' })).toBeInTheDocument();
  expect(screen.queryByText('鮮奶', { selector: 'strong' })).not.toBeInTheDocument();
  expect(records.get('home')?.some((food) => food.id === 'milk')).toBe(false);
});

test('a delete response arriving after switching back reloads the original household', async () => {
  const records = new Map([['home', [...foods]], ['other', [] as typeof foods]]);
  let releaseDelete!: () => void;
  let startedDelete!: () => void;
  const started = new Promise<void>((resolve) => { startedDelete = resolve; });
  const delayed = new Promise<void>((resolve) => { releaseDelete = resolve; });
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    const target = path.includes('/households/other/') ? 'other' : 'home';
    if (path.includes('/inventory/item?') && options?.method === 'DELETE') {
      startedDelete();
      await delayed;
      const id = new URL(path, 'http://local').searchParams.get('id');
      records.set(target, records.get(target)!.filter((food) => food.id !== id));
      return new Response(null, { status: 204 });
    }
    if (path.endsWith('/inventory')) return json(records.get(target));
    if (path.endsWith('/shopping')) return json([]);
    throw new Error(path);
  });
  vi.stubGlobal('fetch', fetcher);
  function App() {
    const [scope, setScope] = useState('home');
    return <><button onClick={() => setScope(scope === 'home' ? 'other' : 'home')}>切換家庭</button>
      <Shell lists={useLists({ householdId: scope, code: '' })} householdName={scope} unset={null} household={null} /></>;
  }
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: <App /> }], { initialEntries: ['/inventory'] })} />);
  await screen.findByRole('button', { name: '更多操作：鮮奶' });
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }));
  fireEvent.click(screen.getByRole('button', { name: '切換家庭' }));
  await started;
  fireEvent.click(screen.getByRole('button', { name: '切換家庭' }));
  await act(async () => { releaseDelete(); await Promise.resolve(); });
  expect(await screen.findByRole('button', { name: '更多操作：白米' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '更多操作：鮮奶' })).not.toBeInTheDocument();
  expect(fetcher.mock.calls.filter(([path]) => path.endsWith('/inventory'))).toHaveLength(4);
});

test.each([true, false])('a changed pairing code deletes with the original code in its request header (version=%s)', async (withVersion) => {
  const milk = { ...foods[0] };
  if (!withVersion) delete (milk as { version?: number }).version;
  const initial = [milk, foods[1]];
  const deletePath = `/api/inventory/item?id=milk${withVersion ? '&version=1' : ''}`;
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === deletePath && options?.method === 'DELETE') return new Response(null, { status: 204 });
    if (path === '/api/inventory') return json(initial);
    if (path === '/api/shopping') return json([]);
    throw new Error(path);
  });
  vi.stubGlobal('fetch', fetcher);
  function App() {
    const [code, setCode] = useState('123456');
    return <><button onClick={() => setCode(code === '123456' ? '654321' : '123456')}>切換配對碼</button>
      <Shell lists={useLists({ code })} householdName="家" unset={null} household={null} /></>;
  }
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: <App /> }], { initialEntries: ['/inventory'] })} />);
  await screen.findByRole('button', { name: '更多操作：鮮奶' });
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }));
  fireEvent.click(screen.getByRole('button', { name: '切換配對碼' }));
  await waitFor(() => expect(fetcher.mock.calls.some(([path, options]) => path === deletePath && (options as RequestInit | undefined)?.method === 'DELETE')).toBe(true));
  const deletion = fetcher.mock.calls.find(([path, options]) => path === deletePath && (options as RequestInit | undefined)?.method === 'DELETE');
  expect(new Headers(deletion?.[1]?.headers).get('x-household-code')).toBe('123456');
});

test.each([[409, '被家人改過'], [500, '沒有刪除成功']])('switching household reports delayed delete response %i', async (status, message) => {
  const fetcher = vi.fn(async (path: string, _options?: RequestInit) => {
    if (path.includes('/inventory/item?')) return json({}, status);
    if (path.endsWith('/inventory')) return json(foods);
    if (path.endsWith('/shopping')) return json([]);
    throw new Error(path);
  });
  vi.stubGlobal('fetch', fetcher);
  function App() {
    const [household, setHousehold] = useState('home');
    return <><button onClick={() => setHousehold(household === 'home' ? 'other' : 'home')}>切換家庭</button>
      <Shell lists={useLists({ householdId: household, code: '' })} householdName={household} unset={null} household={null} /></>;
  }
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: <App /> }], { initialEntries: ['/inventory'] })} />);
  await screen.findByRole('button', { name: '更多操作：鮮奶' });
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }));
  fireEvent.click(screen.getByRole('button', { name: '切換家庭' }));
  expect((await screen.findByRole('alert')).textContent).toContain(message);
  expect(fetcher.mock.calls.some(([path, options]) => path.includes('id=milk') && (options as RequestInit | undefined)?.method === 'DELETE')).toBe(true);
});

test('partial use updates quantity, with zero treated as fully consumed', async () => {
  renderInventory();
  fireEvent.click(await screen.findByRole('button', { name: '用掉 鮮奶' }));
  fireEvent.click(screen.getByRole('button', { name: '用掉一部分' }));
  expect(screen.getByLabelText('剩下多少？')).toHaveValue(1);
  fireEvent.change(screen.getByLabelText('剩下多少？'), { target: { value: '0' } });
  fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
  expect(await screen.findByText('鮮奶 已用完')).toBeInTheDocument();
});

test('partial use keeps a positive remaining quantity and reports it in the toast', async () => {
  renderInventory();
  fireEvent.click(await screen.findByRole('button', { name: '用掉 鮮奶' }));
  fireEvent.click(screen.getByRole('button', { name: '用掉一部分' }));
  expect(screen.getByLabelText('剩下多少？')).toHaveValue(1);
  fireEvent.click(screen.getByRole('button', { name: '更新為 1 瓶' }));
  expect(await screen.findByText('鮮奶 剩 1 瓶')).toBeInTheDocument();
});

test('using a different food flushes an already pending deletion', async () => {
  vi.useFakeTimers();
  const fetcher = renderInventory();
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }), { detail: 1 });
  fireEvent.click(screen.getByRole('button', { name: '用掉 白米' }));
  fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
  await act(async () => {});
  expect(fetcher.mock.calls.some(([, options]) => (options as RequestInit | undefined)?.method === 'DELETE')).toBe(true);
  expect(screen.getByText('白米 已用完')).toBeInTheDocument();
});

test('today lets the user consume an urgent food directly from its row', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-17T04:00:00Z'));
  const fetcher = renderInventory('/today', [{ ...foods[0], expiresAt: '2026-12-17' }]);
  await act(async () => {});
  expect(screen.getByRole('heading', { name: '需要優先處理' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '用掉 鮮奶' }));
  fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
  await act(async () => {});
  expect(screen.getByText('鮮奶 已用完')).toBeInTheDocument();
  expect(fetcher.mock.calls.some(([, options]) => (options as RequestInit | undefined)?.method === 'PUT')).toBe(true);
});

test('today identifies a food changed by a family member after a failed use action', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-17T04:00:00Z'));
  const fetcher = renderInventory('/today', [{ ...foods[0], expiresAt: '2026-12-17' }], true);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '用掉 鮮奶' }));
  fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
  await act(async () => {});
  expect(screen.getAllByRole('alert').some((alert) => alert.textContent?.includes('家人剛更新了這筆'))).toBe(true);
  expect(fetcher.mock.calls.some(([, options]) => (options as RequestInit | undefined)?.method === 'PUT')).toBe(true);
});

test.each(['/today', '/inventory'])('the conflict row on %s wraps its message onto its own line instead of squeezing the food', async (path) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-17T04:00:00Z'));
  const sheet = document.createElement('style');
  sheet.textContent = styles;
  document.head.append(sheet);
  try {
    renderInventory(path, [{ ...foods[0], expiresAt: '2026-12-17' }], true);
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: '用掉 鮮奶' }));
    fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
    await act(async () => {});
    const row = document.querySelector<HTMLElement>('.food-conflict')!;
    // The message takes a whole line (flex-basis 100%), so a row that does not wrap squeezes the name and overflows the page.
    expect(getComputedStyle(row.querySelector('.food-conflict-message')!).flexBasis).toBe('100%');
    expect(getComputedStyle(row).flexWrap).toBe('wrap');
    // Today's row has a single button: the message follows it, so the name and the button keep their usual first line.
    if (path === '/today') expect(row.lastElementChild).toHaveClass('food-conflict-message');
  } finally { sheet.remove(); }
});

test.each(['/today', '/inventory'])('on %s the conflict notice\'s "知道了" stays on one line and lets the message wrap instead', async (path) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-17T04:00:00Z'));
  const sheet = document.createElement('style');
  sheet.textContent = styles;
  document.head.append(sheet);
  try {
    renderInventory(path, [{ ...foods[0], expiresAt: '2026-12-17' }], true);
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: '用掉 鮮奶' }));
    fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
    await act(async () => {});
    // At 320px "知道了" broke into "知道／了"; the button must neither wrap nor shrink.
    const ok = getComputedStyle(screen.getByRole('button', { name: '知道了' }));
    expect(ok.whiteSpace).toBe('nowrap');
    expect(ok.flexShrink).toBe('0');
  } finally { sheet.remove(); }
});

test('the "+" steps aside while a row\'s more menu is open, so it cannot cover that row', async () => {
  renderInventory();
  const fab = () => document.querySelector<HTMLButtonElement>('.fab')!;
  await screen.findByText('鮮奶', { selector: 'strong' });
  expect(fab()).not.toHaveAttribute('hidden');
  fireEvent.click(screen.getByRole('button', { name: '更多操作：白米' }));
  expect(fab()).toHaveAttribute('hidden');
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  expect(fab()).not.toHaveAttribute('hidden');
  // Leaving the page with the menu open brings the "+" back on the next page.
  fireEvent.click(screen.getByRole('button', { name: '更多操作：白米' }));
  fireEvent.click(screen.getByRole('link', { name: '今天' }));
  await screen.findByRole('heading', { name: '今天' });
  expect(fab()).not.toHaveAttribute('hidden');
});

test('pressing outside the more menu closes it, brings the "+" back and returns a stranded focus to its "⋯"', async () => {
  renderInventory();
  const fab = () => document.querySelector<HTMLButtonElement>('.fab')!;
  await screen.findByText('鮮奶', { selector: 'strong' });
  const more = screen.getByRole('button', { name: '更多操作：白米' });
  fireEvent.click(more);
  expect(screen.getByRole('menu')).toBeInTheDocument();

  // A press on the page's background: nothing there takes focus, so it would fall to the body.
  fireEvent.pointerDown(document.body);

  expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  expect(more).toHaveAttribute('aria-expanded', 'false');
  expect(fab()).not.toHaveAttribute('hidden');
  await waitFor(() => expect(more).toHaveFocus());
});

test('a press outside the more menu still acts on what it lands on, including another row\'s "⋯"', async () => {
  renderInventory();
  const user = userEvent.setup();
  await screen.findByText('鮮奶', { selector: 'strong' });
  await user.click(screen.getByRole('button', { name: '更多操作：白米' }));
  expect(screen.getByRole('menu')).toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  expect(screen.getAllByRole('menu')).toHaveLength(1);
  expect(screen.getByRole('menuitem', { name: '編輯 鮮奶' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '更多操作：白米' })).toHaveAttribute('aria-expanded', 'false');

  await user.click(screen.getByRole('button', { name: '用掉 白米' }));
  expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  expect(screen.getByRole('dialog', { name: '用掉 白米' })).toBeInTheDocument();
});

test('scrolling the page closes the more menu and puts focus back on its "⋯"', async () => {
  renderInventory();
  const fab = () => document.querySelector<HTMLButtonElement>('.fab')!;
  await screen.findByText('鮮奶', { selector: 'strong' });
  const more = screen.getByRole('button', { name: '更多操作：白米' });
  fireEvent.click(more);
  expect(screen.getByRole('menuitem', { name: '編輯 白米' })).toHaveFocus();

  fireEvent.scroll(window);

  expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  expect(fab()).not.toHaveAttribute('hidden');
  expect(more).toHaveFocus();
});

test('scrolling while focus has already left the more menu closes it but leaves focus where it is', async () => {
  renderInventory();
  await screen.findByText('鮮奶', { selector: 'strong' });
  fireEvent.click(screen.getByRole('button', { name: '更多操作：白米' }));
  const searchField = screen.getByRole('searchbox', { name: '搜尋食材' });
  searchField.focus();

  fireEvent.scroll(window);

  expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  expect(searchField).toHaveFocus();
});

test('a consumed food can be restored from the success toast', async () => {
  const fetcher = renderInventory();
  await act(async () => {});
  fireEvent.click(await screen.findByRole('button', { name: '用掉 鮮奶' }));
  fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '復原' }));
  await act(async () => {});
  expect(screen.getByText('已復原 鮮奶')).toBeInTheDocument();
  expect(fetcher.mock.calls.filter(([, options]) => (options as RequestInit | undefined)?.method === 'PUT')).toHaveLength(2);
});

test('a failed request to restore consumed food reports an error', async () => {
  const fetcher = renderInventory('/inventory', foods, false, [], null, [2]);
  await act(async () => {});
  fireEvent.click(await screen.findByRole('button', { name: '用掉 鮮奶' }));
  fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '復原' }));
  await act(async () => {});
  expect(screen.getByText('沒有復原成功，請再試一次。')).toBeInTheDocument();
  expect(fetcher.mock.calls.filter(([, options]) => (options as RequestInit | undefined)?.method === 'PUT')).toHaveLength(2);
});

test.each([[false, '家人剛更新了這筆'], [true, '已經被家人刪除了']])('undoing a consumed food handles a conflict after reload (deleted=%s)', async (deleted, message) => {
  const fetcher = renderInventory('/inventory', foods, false, [2]);
  await act(async () => {});
  fireEvent.click(await screen.findByRole('button', { name: '用掉 鮮奶' }));
  fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
  await act(async () => {});
  if (deleted) {
    // The next conflict reload sees the item missing from the family list.
    fetcher.mockImplementation(async (path: string, options?: RequestInit) => {
      if (path.startsWith(inventory) && options?.method === 'PUT') return json({}, 409);
      if (path === inventory) return json([]);
      if (path === shopping) return json([]);
      throw new Error(path);
    });
  }
  fireEvent.click(screen.getByRole('button', { name: '復原' }));
  await act(async () => {});
  expect(document.body).toHaveTextContent(message);
  // Food the family deleted gets only its toast, never the general conflict notice (§5.7).
  expect(document.body).not.toHaveTextContent('清單已被其他成員更新');
  if (deleted) expect(screen.queryByRole('button', { name: '關閉儲存衝突提示' })).not.toBeInTheDocument();
});

test('closing the use panel returns to the same inventory location', async () => {
  renderInventory();
  fireEvent.click(await screen.findByRole('button', { name: '用掉 鮮奶' }));
  expect(screen.getByRole('dialog', { name: '用掉 鮮奶' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(await screen.findByRole('button', { name: '用掉 鮮奶' })).toBeInTheDocument();
  expect(screen.getByTestId('route')).toHaveTextContent('/inventory');
});

test('closing an edit after its trigger disconnects skips restoring focus to it', async () => {
  renderInventory();
  const trigger = await screen.findByRole('button', { name: '更多操作：鮮奶' });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('menuitem', { name: '編輯 鮮奶' }));
  trigger.remove();
  fireEvent.click(screen.getByRole('button', { name: '取消編輯' }));
  expect(await screen.findByRole('button', { name: '更多操作：白米' })).toBeInTheDocument();
});

test('closing a use sheet after its trigger disconnects skips focus restoration', async () => {
  renderInventory();
  const trigger = await screen.findByRole('button', { name: '用掉 鮮奶' });
  fireEvent.click(trigger);
  trigger.remove();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(await screen.findByRole('button', { name: '用掉 白米' })).toBeInTheDocument();
});

test('deleting a row can be undone within five seconds without sending a request', async () => {
  vi.useFakeTimers();
  const fetcher = renderInventory();
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }));
  expect(screen.queryByText('鮮奶', { selector: 'strong' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '復原' }));
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(fetcher.mock.calls.some(([, options]) => (options as RequestInit | undefined)?.method === 'DELETE')).toBe(false);
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
});

test('the more menu opens with ArrowDown and Escape restores focus to its trigger', async () => {
  renderInventory();
  const trigger = await screen.findByRole('button', { name: '更多操作：鮮奶' });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  expect(screen.getByRole('menuitem', { name: '編輯 鮮奶' })).toHaveFocus();
  fireEvent.keyDown(screen.getByRole('menuitem', { name: '編輯 鮮奶' }), { key: 'Escape' });
  expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  expect(trigger).toHaveFocus();
});

test('clicking an open more-menu trigger closes it', async () => {
  renderInventory();
  const trigger = await screen.findByRole('button', { name: '更多操作：鮮奶' });
  fireEvent.click(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  fireEvent.click(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('menu')).not.toBeInTheDocument();
});

test('a non-arrow key on the more trigger leaves its menu closed', async () => {
  renderInventory();
  const trigger = await screen.findByRole('button', { name: '更多操作：鮮奶' });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  expect(screen.queryByRole('menu')).not.toBeInTheDocument();
});

test('moving focus between toast actions keeps focus inside the toast', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => path === inventory ? json(foods) : json([])));
  function App() {
    const lists = useLists({ householdId: 'home', code: '' });
    useEffect(() => lists.setToast({ message: '操作完成', link: <><button type="button">第一個動作</button><button type="button">第二個動作</button></> }), []);
    return <Shell lists={lists} householdName="家" unset={null} household={null} />;
  }
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: <App /> }], { initialEntries: ['/inventory'] })} />);
  const first = await screen.findByRole('button', { name: '第一個動作' });
  const second = screen.getByRole('button', { name: '第二個動作' });
  first.focus();
  second.focus();
  expect(second).toHaveFocus();
  expect(screen.getByRole('status')).toHaveTextContent('操作完成');
});

test('hovering the empty toast does not create toast state', async () => {
  renderInventory();
  await screen.findByRole('searchbox', { name: '搜尋食材' });
  const toast = screen.getByRole('status');
  expect(toast).toBeEmptyDOMElement();
  fireEvent.mouseEnter(toast);
  fireEvent.mouseLeave(toast);
  expect(toast).toBeEmptyDOMElement();
  fireEvent(window, new Event('pagehide'));
});

test('the more menu supports ArrowUp, Home, End and closes on Tab', async () => {
  renderInventory();
  const trigger = await screen.findByRole('button', { name: '更多操作：鮮奶' });
  fireEvent.click(trigger);
  const edit = screen.getByRole('menuitem', { name: '編輯 鮮奶' });
  const remove = screen.getByRole('menuitem', { name: '刪除 鮮奶' });
  fireEvent.keyDown(edit, { key: 'Enter' });
  expect(screen.getByRole('menu')).toBeInTheDocument();
  fireEvent.keyDown(edit, { key: 'End' });
  expect(remove).toHaveFocus();
  fireEvent.keyDown(remove, { key: 'Home' });
  expect(edit).toHaveFocus();
  fireEvent.keyDown(edit, { key: 'ArrowUp' });
  expect(remove).toHaveFocus();
  fireEvent.keyDown(remove, { key: 'Enter' });
  expect(screen.getByRole('menu')).toBeInTheDocument();
  fireEvent.keyDown(remove, { key: 'Tab' });
  expect(screen.queryByRole('menu')).not.toBeInTheDocument();
});

test('ArrowDown inside the more menu moves to the next item and wraps to the first', async () => {
  renderInventory();
  fireEvent.click(await screen.findByRole('button', { name: '更多操作：鮮奶' }));
  const edit = screen.getByRole('menuitem', { name: '編輯 鮮奶' });
  const remove = screen.getByRole('menuitem', { name: '刪除 鮮奶' });
  edit.focus();
  fireEvent.keyDown(edit, { key: 'ArrowDown' });
  expect(remove).toHaveFocus();
  fireEvent.keyDown(remove, { key: 'ArrowDown' });
  expect(edit).toHaveFocus();
  expect(screen.getByRole('menu')).toBeInTheDocument();
});

test('an empty location filter explains that other locations still have items', async () => {
  renderInventory();
  await screen.findByRole('searchbox', { name: '搜尋食材' });
  fireEvent.click(screen.getByRole('button', { name: '冷凍' }));
  expect(screen.getByText('冷凍裡沒有食材。')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '看全部' }));
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
});

test('quick add inherits the selected inventory location and defaults to fridge on Today', async () => {
  renderInventory();
  await screen.findByRole('searchbox', { name: '搜尋食材' });
  fireEvent.click(screen.getByRole('button', { name: '常溫' }));
  fireEvent.click(document.querySelector('.fab')!);
  fireEvent.click(screen.getByRole('button', { name: /更多欄位/ }));
  expect(screen.getByRole('radio', { name: '常溫' })).toBeChecked();
  cleanup();

  renderInventory('/today');
  await act(async () => {});
  fireEvent.click(document.querySelector('.fab')!);
  fireEvent.click(screen.getByRole('button', { name: /更多欄位/ }));
  expect(screen.getByRole('radio', { name: '冷藏' })).toBeChecked();
});

test.each([[375, 667, 339, 630, 8, 41], [320, 700, 282, 640, 10, 64]])(
  'the more menu uses viewport coordinates and stays inside %ix%i', async (width, height, x, y, expectedRight, expectedBottom) => {
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width);
  vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(height);
  renderInventory();
  const trigger = await screen.findByRole('button', { name: '更多操作：鮮奶' });
  vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
    x, y, top: y, right: x + 28, bottom: y + 28, left: x, width: 28, height: 28,
    toJSON: () => ({}),
  });
  fireEvent.click(trigger);
  const menu = screen.getByRole('menu');
  expect(menu.style.top).toBe('');
  expect(menu.style.right).toBe(`${expectedRight}px`);
  expect(menu.style.bottom).toBe(`${expectedBottom}px`);
});

/** Makes the browser report these safe-area insets for the more menu's probe (jsdom resolves no env()). */
function stubSafeArea(left: number, right: number) {
  const computed = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
    const style = computed(element, pseudo);
    if (!(element as HTMLElement).style.cssText.includes('var(--sal)')) return style;
    return { ...style, paddingLeft: `${left}px`, paddingRight: `${right}px` } as CSSStyleDeclaration;
  });
}

test.each([
  // Landscape, Dynamic Island on the right: a trigger near the right edge keeps the menu 8px clear of the safe area.
  [0, 59, 874, 360, 800, 100, 67],
  // Dynamic Island on the left: a menu pushed toward the left edge stops 8px clear of it.
  [59, 0, 300, 360, 20, 100, 53],
  // No safe areas: unchanged from before.
  [0, 0, 874, 360, 800, 100, 46],
])('the more menu stays clear of a %ipx left / %ipx right safe area', async (left, right, width, height, x, y, expectedRight) => {
  stubSafeArea(left, right);
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width);
  vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(height);
  renderInventory();
  const trigger = await screen.findByRole('button', { name: '更多操作：鮮奶' });
  vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
    x, y, top: y, right: x + 28, bottom: y + 28, left: x, width: 28, height: 28,
    toJSON: () => ({}),
  });
  fireEvent.click(trigger);
  const menu = screen.getByRole('menu');
  expect(menu.style.right).toBe(`${expectedRight}px`);
  expect(menu.style.top).toBe(`${y + 32}px`);
  // The measuring probe does not stay on the page.
  expect(document.body.querySelectorAll('[style*="--sal"]')).toHaveLength(0);
});

test('starting a second delayed deletion immediately sends the first one', async () => {
  vi.useFakeTimers();
  const fetcher = renderInventory();
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }));
  fireEvent.click(screen.getByRole('button', { name: '更多操作：白米' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 白米' }));
  expect(fetcher.mock.calls.some(([path, options]) => path.includes('id=milk') && (options as RequestInit | undefined)?.method === 'DELETE')).toBe(true);
  expect(screen.getByRole('button', { name: '復原' })).toBeInTheDocument();
});

test('delayed deletion reports a conflict when the refreshed item still exists', async () => {
  vi.useFakeTimers();
  const fetcher = renderInventory('/inventory', foods, false, [], 'keep');
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }), { detail: 1 });
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  await act(async () => {});
  expect(document.body).toHaveTextContent('被家人改過');
  expect(fetcher.mock.calls.some(([, options]) => (options as RequestInit | undefined)?.method === 'DELETE')).toBe(true);
});

test('a failed delayed deletion shows an error and restores the row', async () => {
  vi.useFakeTimers();
  const fetcher = renderInventory('/inventory', foods, false, [], null, [], true);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }), { detail: 1 });
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  await act(async () => {});
  expect(screen.getByRole('alert')).toHaveTextContent('沒有刪除成功，請再試一次。');
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
  expect(fetcher.mock.calls.some(([, options]) => (options as RequestInit | undefined)?.method === 'DELETE')).toBe(true);
});

test('hovering over the delete toast pauses its five second countdown', async () => {
  vi.useFakeTimers();
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0);
  const fetcher = renderInventory();
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }));
  const toast = screen.getByRole('status');
  fireEvent.mouseEnter(toast);
  await act(async () => vi.advanceTimersByTimeAsync(6000));
  expect(fetcher.mock.calls.some(([, options]) => (options as RequestInit | undefined)?.method === 'DELETE')).toBe(false);
  fireEvent.mouseLeave(toast);
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(fetcher.mock.calls.some(([, options]) => (options as RequestInit | undefined)?.method === 'DELETE')).toBe(true);
});

test('focusing the delete undo action pauses the delayed request until focus leaves', async () => {
  vi.useFakeTimers();
  const fetcher = renderInventory();
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }));
  const undo = screen.getByRole('button', { name: '復原' });
  undo.focus();
  await act(async () => vi.advanceTimersByTimeAsync(6000));
  expect(fetcher.mock.calls.some(([, options]) => (options as RequestInit | undefined)?.method === 'DELETE')).toBe(false);
  undo.blur();
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(fetcher.mock.calls.some(([, options]) => (options as RequestInit | undefined)?.method === 'DELETE')).toBe(true);
});

test('deletion sends DELETE after five seconds when the toast is not hovered or focused', async () => {
  vi.useFakeTimers();
  const fetcher = renderInventory();
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }), { detail: 1 });
  await act(async () => vi.advanceTimersByTimeAsync(4999));
  expect(fetcher.mock.calls.some(([path, options]) => path.includes('id=milk') && (options as RequestInit | undefined)?.method === 'DELETE')).toBe(false);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(fetcher.mock.calls.some(([path, options]) => path.includes('id=milk') && (options as RequestInit | undefined)?.method === 'DELETE')).toBe(true);
  expect(screen.queryByText('已刪除 鮮奶')).not.toBeInTheDocument();
});

test('a focused undo button removed from the toast cannot leave deletion paused forever', async () => {
  vi.useFakeTimers();
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => { callback(0); return 0; });
  const fetcher = renderInventory();
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }));
  const undo = screen.getByRole('button', { name: '復原' });
  undo.focus();
  undo.remove(); // React removing a focused descendant does not emit blur in jsdom or browsers.
  await act(async () => { await Promise.resolve(); });
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(fetcher.mock.calls.some(([path, options]) => path.includes('id=milk') && (options as RequestInit | undefined)?.method === 'DELETE')).toBe(true);
  expect(screen.queryByText('已刪除 鮮奶')).not.toBeInTheDocument();
});

test('leaving the delete toast hover does not resume its timer while focus remains inside', async () => {
  vi.useFakeTimers();
  const fetcher = renderInventory();
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }));
  const toast = screen.getByText('已刪除 鮮奶').parentElement!;
  const undo = screen.getByRole('button', { name: '復原' });
  await act(async () => vi.advanceTimersByTimeAsync(16));
  fireEvent.mouseEnter(toast);
  undo.focus();
  fireEvent.mouseLeave(toast);
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(fetcher.mock.calls.some(([path, options]) => path.includes('id=milk') && (options as RequestInit | undefined)?.method === 'DELETE')).toBe(false);
  undo.blur();
  await act(async () => vi.advanceTimersByTimeAsync(4984));
  expect(fetcher.mock.calls.some(([path, options]) => path.includes('id=milk') && (options as RequestInit | undefined)?.method === 'DELETE')).toBe(true);
});

test('a delayed deletion of food the family already deleted says so instead of reporting a conflict', async () => {
  vi.useFakeTimers();
  const fetcher = renderInventory('/inventory', foods, false, [], 'remove');
  const server = fetcher.getMockImplementation()!;
  // The DELETE answer arrives after a short network delay, as it would after the delete toast expires.
  fetcher.mockImplementation(async (path: string, options?: RequestInit) => {
    if (options?.method === 'DELETE') await new Promise((resolve) => setTimeout(resolve, 100));
    return server(path, options);
  });
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }), { detail: 1 });
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  await act(async () => vi.advanceTimersByTimeAsync(100));
  expect(fetcher.mock.calls.some(([path, options]) => path.includes('id=milk') && (options as RequestInit | undefined)?.method === 'DELETE')).toBe(true);
  expect(screen.getByText('「鮮奶」已經被家人刪除了')).toBeInTheDocument();
  expect(document.body).not.toHaveTextContent('被家人改過');
  expect(document.body).not.toHaveTextContent('清單已被其他成員更新');
  expect(screen.queryByRole('button', { name: '關閉儲存衝突提示' })).not.toBeInTheDocument();
  expect(screen.queryByText('鮮奶', { selector: 'strong' })).not.toBeInTheDocument();
});

test('undo still restores a row whose delayed deletion was abandoned when the page was hidden', async () => {
  vi.useFakeTimers();
  const fetcher = renderInventory();
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }), { detail: 1 });
  // Leaving the page drops the pending deletion; a back-forward cache restore shows the same toast again.
  fireEvent(window, new Event('pagehide'));
  fireEvent.click(screen.getByRole('button', { name: '復原' }));
  expect(screen.getByText('已復原 鮮奶')).toBeInTheDocument();
  expect(screen.getByText('鮮奶', { selector: 'strong' })).toBeInTheDocument();
  await act(async () => vi.advanceTimersByTimeAsync(6000));
  expect(fetcher.mock.calls.some(([, options]) => (options as RequestInit | undefined)?.method === 'DELETE')).toBe(false);
});

test.each([['全部用完', false], ['用掉一部分', true]])('%s on food a family member removed while the use panel was open says it was deleted and sends nothing', async (_label, partial) => {
  vi.useFakeTimers();
  const fetcher = renderInventory();
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '用掉 鮮奶' }));
  fetcher.mockImplementation(async (path: string) => {
    if (path === inventory) return json([foods[1]]);
    if (path === shopping) return json([]);
    throw new Error(path);
  });
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(screen.queryByText('鮮奶', { selector: 'strong' })).not.toBeInTheDocument();
  expect(screen.getByRole('dialog', { name: '用掉 鮮奶' })).toBeInTheDocument();
  if (partial) {
    fireEvent.click(screen.getByRole('button', { name: '用掉一部分' }));
    fireEvent.click(screen.getByRole('button', { name: '更新為 1 瓶' }));
  } else fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
  await act(async () => {});
  expect(fetcher.mock.calls.some(([, options]) => ['PUT', 'DELETE', 'POST'].includes((options as RequestInit | undefined)?.method ?? ''))).toBe(false);
  expect(screen.getByText('「鮮奶」已經被家人刪除了')).toBeInTheDocument();
  expect(document.body).not.toHaveTextContent('已用完');
  expect(document.body).not.toHaveTextContent('剩 1 瓶');
  expect(screen.queryByRole('button', { name: '復原' })).not.toBeInTheDocument();
  expect(screen.queryByText('家人剛更新了這筆，請重新確認')).not.toBeInTheDocument();
  expect(screen.queryByRole('dialog', { name: '用掉 鮮奶' })).not.toBeInTheDocument();
  expect(screen.getByText('白米', { selector: 'strong' })).toBeInTheDocument();
});

test('using up food that the family deleted before the save reports the deletion, not a conflict', async () => {
  const fetcher = renderInventory();
  fireEvent.click(await screen.findByRole('button', { name: '用掉 鮮奶' }));
  fetcher.mockImplementation(async (path: string, options?: RequestInit) => {
    if (path.startsWith(inventory) && options?.method === 'PUT') return json({}, 409);
    if (path === inventory) return json([foods[1]]);
    if (path === shopping) return json([]);
    throw new Error(path);
  });
  fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
  await act(async () => {});
  expect(screen.getByText('「鮮奶」已經被家人刪除了')).toBeInTheDocument();
  expect(screen.queryByText('家人剛更新了這筆，請重新確認')).not.toBeInTheDocument();
  expect(document.body).not.toHaveTextContent('清單已被其他成員更新');
  expect(screen.queryByRole('button', { name: '關閉儲存衝突提示' })).not.toBeInTheDocument();
  expect(screen.queryByRole('dialog', { name: '用掉 鮮奶' })).not.toBeInTheDocument();
  expect(screen.queryByText('鮮奶', { selector: 'strong' })).not.toBeInTheDocument();
});

test('choosing edit while the non-modal add panel is open shows that food and saving keeps its values', async () => {
  const fetcher = renderInventory();
  await screen.findByText('鮮奶', { selector: 'strong' });
  // jsdom has no showModal, so the panel opens without making the list inert, as in older browsers.
  fireEvent.click(document.querySelector<HTMLButtonElement>('.fab')!);
  expect(screen.getByRole('dialog', { name: '加入食材' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '編輯 鮮奶' }));

  expect(screen.getByRole('dialog', { name: '編輯食材' })).toBeInTheDocument();
  expect(screen.getByLabelText('食材名稱')).toHaveValue('鮮奶');
  expect(screen.getByLabelText('數量')).toHaveValue(2);
  fireEvent.click(screen.getByRole('button', { name: '增加數量' }));
  fireEvent.click(screen.getByRole('button', { name: '儲存變更' }));
  await screen.findByText('庫存已儲存');
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  const put = fetcher.mock.calls.find(([path, options]) => path.startsWith(inventory) && (options as RequestInit | undefined)?.method === 'PUT')!;
  expect(JSON.parse((put[1] as RequestInit).body as string)).toMatchObject({ id: 'milk', name: '鮮奶', quantity: 3, unit: '瓶', location: 'fridge', category: 'dairy', version: 1 });
});

const deleteSent = (fetcher: ReturnType<typeof vi.fn>) => fetcher.mock.calls.some(([path, options]) => String(path).includes('id=milk') && (options as RequestInit | undefined)?.method === 'DELETE');

test('switching household sends the pending deletion and takes its undo away', async () => {
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path.includes('/inventory/item?') && options?.method === 'DELETE') return new Response(null, { status: 204 });
    if (path.endsWith('/inventory')) return json(path.includes('/households/other/') ? [] : foods);
    if (path.endsWith('/shopping')) return json([]);
    throw new Error(path);
  });
  vi.stubGlobal('fetch', fetcher);
  function App() {
    const [household, setHousehold] = useState('home');
    return <><button onClick={() => setHousehold(household === 'home' ? 'other' : 'home')}>切換家庭</button>
      <Shell lists={useLists({ householdId: household, code: '' })} householdName={household} unset={null} household={null} /></>;
  }
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: <App /> }], { initialEntries: ['/inventory'] })} />);
  fireEvent.click(await screen.findByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }), { detail: 1 });
  expect(screen.getByRole('button', { name: '復原' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '切換家庭' }));
  await act(async () => {});
  expect(deleteSent(fetcher)).toBe(true);
  expect(screen.queryByText('已刪除 鮮奶')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '復原' })).not.toBeInTheDocument();
  expect(screen.queryByText('已復原 鮮奶')).not.toBeInTheDocument();
});

test('a failed use of another food sends the pending deletion and takes its undo away', async () => {
  vi.useFakeTimers();
  const fetcher = renderInventory('/inventory', foods, false, [], null, [1]);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }), { detail: 1 });
  fireEvent.click(screen.getByRole('button', { name: '用掉 白米' }));
  fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
  await act(async () => {});
  expect(deleteSent(fetcher)).toBe(true);
  expect(screen.getAllByText('沒有儲存成功，請再試一次。').length).toBeGreaterThan(0);
  expect(screen.queryByText('已刪除 鮮奶')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '復原' })).not.toBeInTheDocument();
});

test('a delete toast that was hovered disappears when its deletion is sent, not five seconds after the hover', async () => {
  vi.useFakeTimers();
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0);
  const fetcher = renderInventory();
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }), { detail: 1 });
  const toast = screen.getByRole('status');
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  fireEvent.mouseEnter(toast);
  fireEvent.mouseLeave(toast);
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(deleteSent(fetcher)).toBe(true);
  expect(screen.queryByText('已刪除 鮮奶')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '復原' })).not.toBeInTheDocument();
});

test('opening use over the non-modal add panel replaces it, and one close leaves no panel behind', async () => {
  renderInventory();
  await screen.findByText('鮮奶', { selector: 'strong' });
  fireEvent.click(document.querySelector<HTMLButtonElement>('.fab')!);
  expect(screen.getByRole('dialog', { name: '加入食材' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '用掉 鮮奶' }));
  await act(async () => {});
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  expect(screen.getByRole('dialog', { name: '用掉 鮮奶' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '全部用完' })).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(screen.getByTestId('route')).toHaveTextContent('/inventory');
});

test.each([['加入食材', () => fireEvent.click(document.querySelector<HTMLButtonElement>('.fab')!)], ['編輯食材', () => {
  fireEvent.click(screen.getByRole('button', { name: '更多操作：白米' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '編輯 白米' }));
}]])('opening %s over the non-modal use panel replaces it', async (title, open) => {
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => { callback(0); return 0; });
  renderInventory();
  await screen.findByText('鮮奶', { selector: 'strong' });
  fireEvent.click(screen.getByRole('button', { name: '用掉 鮮奶' }));
  expect(screen.getByRole('dialog', { name: '用掉 鮮奶' })).toBeInTheDocument();
  open();
  await act(async () => {});
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  expect(screen.getByRole('dialog', { name: title })).toBeInTheDocument();
  expect(screen.getByLabelText('食材名稱')).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: '關閉' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});

test.each([['用掉', () => fireEvent.click(screen.getByRole('button', { name: '用掉 鮮奶' }))], ['編輯', () => {
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '編輯 鮮奶' }));
}]])('%s over an add panel with an unsent name asks before throwing the name away', async (_label, open) => {
  renderInventory();
  await screen.findByText('鮮奶', { selector: 'strong' });
  fireEvent.click(document.querySelector<HTMLButtonElement>('.fab')!);
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '豆腐' } });
  open();
  await act(async () => {});
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  expect(screen.getByText('剛剛輸入的「豆腐」還沒加入，要放棄嗎？')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '留下' }));
  expect(screen.getByLabelText('食材名稱')).toHaveValue('豆腐');
  open();
  fireEvent.click(screen.getByRole('button', { name: '放棄並關閉' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(screen.getByTestId('route')).toHaveTextContent('/inventory');
});

test('sending a pending deletion leaves a newer, unrelated toast in place', async () => {
  vi.useFakeTimers();
  const fetcher = renderInventory();
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '刪除 鮮奶' }), { detail: 1 });
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  fireEvent.click(screen.getByRole('button', { name: '更多操作：白米' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '編輯 白米' }));
  fireEvent.click(screen.getByRole('button', { name: '增加數量' }));
  fireEvent.click(screen.getByRole('button', { name: '儲存變更' }));
  await act(async () => {});
  expect(screen.getByText('庫存已儲存')).toBeInTheDocument();
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(deleteSent(fetcher)).toBe(true);
  expect(screen.getByText('庫存已儲存')).toBeInTheDocument();
});

test('the compact inventory row rules only reach the inventory page\'s .row.stack, never Today\'s rows', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-17T04:00:00Z'));
  const start = styles.indexOf('/* #39 Inventory rows are compact');
  const block = styles.slice(start, styles.indexOf('\n.status {', start));
  const selectors = [...block.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{};]+)\{/g)]
    .map((match) => match[1].trim()).filter((selector) => !selector.startsWith('@media'));
  expect(selectors.length).toBeGreaterThan(5);
  for (const selector of selectors) expect(selector).toMatch(/^\.list > \.row\.stack(?![\w-])/);

  // The grid relies on this structure: .body (name + meta) and the actions are the row's children.
  renderInventory('/inventory', [{ ...foods[0], expiresAt: '2026-12-17' }]);
  await act(async () => {});
  const rows = document.querySelectorAll('.list > .row.stack');
  expect(rows).toHaveLength(1);
  expect(rows[0].querySelector(':scope > .body > .name')).not.toBeNull();
  expect(rows[0].querySelector(':scope > .body > .meta')).not.toBeNull();
  expect(rows[0].querySelector(':scope > .actions')).toContainElement(screen.getByRole('button', { name: '更多操作：鮮奶' }));
  cleanup();

  renderInventory('/today', [{ ...foods[0], expiresAt: '2026-12-17' }]);
  await act(async () => {});
  expect(document.querySelectorAll('.list > .row')).not.toHaveLength(0);
  expect(document.querySelectorAll('.list > .row.stack')).toHaveLength(0);
});
