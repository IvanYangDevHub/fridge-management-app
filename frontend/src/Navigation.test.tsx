// @vitest-environment jsdom
/// <reference types="vite/client" />
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import LegacyApp from './App';
import AuthApp from './AuthApp';
import HouseholdApp from './HouseholdApp';
import { Shell, useLists } from './Shell';
import styles from './styles.css?raw';

const inventoryPath = '/api/households/home/inventory';
const shoppingPath = '/api/households/home/shopping';
const recipesPath = '/api/households/home/recipes/recommendations';
const noRecipes = () => json({ mode: 'none', date: '2026-12-30', recipes: [] });
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const food = (id: string, name: string, expiresAt: string | null = null) =>
  ({ id, name, quantity: 1, unit: '瓶', location: 'fridge', category: 'other', expiresAt, status: 'active', version: 1 });
const milk = { ...food('milk', '鮮奶', '2000-01-01'), category: 'dairy' };

function HouseholdLists() {
  const lists = useLists({ householdId: 'home', code: '' });
  return <Shell lists={lists} householdName="台中家" unset={null} household={null} />;
}
const renderAt = (path: string, ui: ReactNode = <HouseholdLists />) =>
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: ui }], { initialEntries: [path] })} />);
const link = (name: string) => within(screen.getByRole('navigation', { name: '主要導覽' })).getByRole('link', { name });
const heading = (name: string) => screen.getByRole('heading', { level: 1, name });
const addFoodButtons = () => screen.getAllByRole('button', { name: '加入食材' }).filter((button) => !button.hasAttribute('aria-expanded'));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
  document.title = '';
});

test.each([
  ['/?source=family#invite=family-token', '/today?source=family#invite=family-token'],
  ['/somewhere/else', '/today'],
])('opening %s lands on the today page at %s', async (start, landing) => {
  history.replaceState(null, '', start);
  vi.stubGlobal('fetch', vi.fn(async () => json({ mode: 'phase-one' })));
  render(<AuthApp />);
  // The redirect renders the page as a transition, which yields every few milliseconds; a role query by name polled
  // in each of those gaps slows that render past `findByRole`'s 1 s on a loaded machine. The title is waited for by its
  // text, then checked to be the heading once.
  const title = await screen.findByText('先連線家庭冰箱', { selector: 'h2' });
  expect(screen.getByRole('heading', { name: '先連線家庭冰箱' })).toBe(title);
  expect(location.pathname + location.search + location.hash).toBe(landing);
  await waitFor(() => expect(document.title).toBe('今天 · 鮮日子'));

  await userEvent.click(screen.getByRole('link', { name: '前往家庭頁' }));
  expect(location.pathname).toBe('/household');
  expect(screen.getByLabelText('家庭配對碼')).toBeInTheDocument();
});

test('tabs change the address, mark the current page, move focus to its title and work with the back button', async () => {
  sessionStorage.setItem('fresh-days-household-code', 'family');
  history.replaceState(null, '', '/today');
  const fetcher = vi.fn(async (path: string) => {
    if (path === '/api/auth/config') return json({ mode: 'phase-one' });
    return json(path === '/api/inventory' ? [milk] : []);
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  render(<AuthApp />);
  expect(await screen.findByRole('button', { name: '用掉 鮮奶' })).toBeInTheDocument();
  await waitFor(() => expect(document.title).toBe('今天 · 鮮日子'));
  expect(heading('今天')).not.toHaveFocus();
  expect(link('今天')).toHaveAttribute('aria-current', 'page');

  await user.click(link('庫存'));
  expect(location.pathname).toBe('/inventory');
  expect(link('庫存')).toHaveAttribute('aria-current', 'page');
  expect(link('今天')).not.toHaveAttribute('aria-current');
  expect(heading('庫存')).toHaveFocus();
  expect(document.title).toBe('庫存 · 鮮日子');
  expect(screen.getByText('1 項')).toBeInTheDocument();

  const entries = history.length;
  await user.click(link('庫存'));
  expect(history.length).toBe(entries);
  expect(location.pathname).toBe('/inventory');

  await user.click(link('採買'));
  expect(heading('採買清單')).toHaveFocus();
  expect(document.title).toBe('採買清單 · 鮮日子');
  await user.click(link('家庭'));
  expect(document.title).toBe('家庭 · 鮮日子');
  expect(screen.getByRole('link', { name: '家庭冰箱' })).toHaveAttribute('href', '/household');

  // jsdom fires popstate in a task of its own, outside act(): the address changes first, React renders the page as a
  // transition and focuses its title in an effect after that commit. Each step waits for that focus, the last thing
  // the page does, not just for the address.
  act(() => history.back());
  await waitFor(() => expect(heading('採買清單')).toHaveFocus());
  expect(location.pathname).toBe('/shopping');
  act(() => history.back());
  await waitFor(() => expect(heading('庫存')).toHaveFocus());
  expect(location.pathname).toBe('/inventory');
  act(() => history.back());
  await waitFor(() => expect(heading('今天')).toHaveFocus());
  expect(location.pathname).toBe('/today');
  expect(link('今天')).toHaveAttribute('aria-current', 'page');
  expect(fetcher.mock.calls.filter(([path]) => path === '/api/inventory')).toHaveLength(1);
});

test('a shared shopping link opens the shopping list directly', async () => {
  sessionStorage.setItem('fresh-days-household-code', 'family');
  history.replaceState(null, '', '/shopping');
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path === '/api/auth/config') return json({ mode: 'phase-one' });
    return json(path === '/api/shopping' ? [{ id: 's', name: '蒜頭', completed: false }] : []);
  }));
  render(<AuthApp />);
  expect(await screen.findByRole('checkbox', { name: '蒜頭' })).toBeInTheDocument();
  expect(heading('採買清單')).toBeInTheDocument();
  expect(screen.getByText('1 項待買')).toBeInTheDocument();
  await waitFor(() => expect(document.title).toBe('採買清單 · 鮮日子'));
  expect(location.pathname).toBe('/shopping');
});

test('a save conflict stays visible when the family switches pages until it is dismissed', async () => {
  let records = [food('rice', '白米')];
  vi.stubGlobal('fetch', vi.fn(async (path: string, options?: RequestInit) => {
    if (path === shoppingPath) return json([]);
    if (path === recipesPath) return noRecipes();
    if (options?.method === 'PUT') {
      records = [{ ...records[0], quantity: 2, version: 2 }];
      return json({}, 409);
    }
    return json(records);
  }));
  const user = userEvent.setup();
  renderAt('/inventory');
  await user.click(await screen.findByRole('button', { name: '用掉 白米' }));
  await user.click(await screen.findByRole('button', { name: '全部用完' }));
  expect((await screen.findAllByRole('alert')).some((a) => a.textContent?.includes('「白米」已經換成最新內容'))).toBe(true);

  await user.click(link('採買'));
  expect(screen.getByRole('alert')).toHaveTextContent('家人剛更新了這筆，請重新確認');
  await user.click(link('今天'));
  expect(screen.getByRole('alert')).toHaveTextContent('家人剛更新了這筆，請重新確認');
  await user.click(screen.getByRole('button', { name: '關閉儲存衝突提示' }));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test.each([inventoryPath, shoppingPath])('when %s cannot load, retry reads the lists again right away', async (failing) => {
  let failures = 1;
  const fetcher = vi.fn(async (path: string) => {
    if (path === failing && failures-- > 0) return json({}, 503);
    if (path === recipesPath) return noRecipes();
    return json(path === inventoryPath ? [milk] : []);
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  renderAt('/today');
  const banner = await screen.findByRole('alert');
  expect(banner).toHaveTextContent('無法載入清單');
  expect(banner).not.toHaveTextContent('伺服器錯誤');
  expect(screen.queryByRole('button', { name: '加入食材' })).not.toBeInTheDocument();

  await user.click(within(banner).getByRole('button', { name: '重試' }));
  expect(await screen.findByRole('button', { name: '用掉 鮮奶' })).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(fetcher.mock.calls.filter(([path]) => path === failing)).toHaveLength(2);
});

test('a rejected pairing code is the one load error the banner spells out', async () => {
  sessionStorage.setItem('fresh-days-household-code', 'wrong');
  vi.stubGlobal('fetch', vi.fn(async () => json({}, 401)));
  renderAt('/today', <LegacyApp />);
  const banner = await screen.findByRole('alert');
  expect(banner).toHaveTextContent('無法載入清單');
  expect(within(banner).getByText('配對碼不正確')).toBeInTheDocument();
});

test('the shopping header only counts items once the lists have loaded', async () => {
  let respond!: () => void;
  const loaded = new Promise<void>((resolve) => { respond = resolve; });
  vi.stubGlobal('fetch', vi.fn(async () => {
    await loaded;
    return json([]);
  }));
  renderAt('/shopping');
  expect(screen.getByText('正在載入清單…')).toBeInTheDocument();
  expect(heading('採買清單')).toBeInTheDocument();
  expect(screen.queryByText('沒有待買項目')).not.toBeInTheDocument();

  await act(async () => respond());
  expect(await screen.findByRole('heading', { name: '採買清單是空的' })).toBeInTheDocument();
  expect(screen.getByText('沒有待買項目')).toBeInTheDocument();
});

test('the shopping header stays quiet when the lists cannot load', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => json({}, 500)));
  renderAt('/shopping');
  const banner = await screen.findByRole('alert');
  expect(banner).toHaveTextContent('無法載入清單');
  expect(banner).not.toHaveTextContent('伺服器錯誤 500');
  expect(screen.queryByText('沒有待買項目')).not.toBeInTheDocument();
});

test('the inventory page has no inline add form and opens the dialog from its header', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => json(path === inventoryPath ? [food('rice', '白米', '2026-12-15')] : [])));
  const user = userEvent.setup();
  renderAt('/inventory');
  await waitFor(() => expect(document.querySelector('.desktop-only')).not.toBeNull());
  const toggle = document.querySelector<HTMLButtonElement>('.desktop-only')!;
  expect(screen.queryByRole('textbox', { name: '食材名稱' })).not.toBeInTheDocument();
  expect(screen.getByText('2026-12-15')).toHaveClass('nowrap');

  await user.click(toggle);
  expect(screen.getByRole('dialog', { name: '加入食材' })).toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: '食材名稱' })).toBeVisible();
});

test('the stylesheet lets the hidden attribute win over component display rules', () => {
  expect(styles).toMatch(/\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/);
  expect(styles).toMatch(/\.nowrap\s*\{\s*white-space:\s*nowrap;?\s*\}/);
  expect(styles).toMatch(/\.row \.meta\s*\{[^}]*word-break:\s*keep-all/);
  expect(styles).not.toMatch(/:has\s*\(/);
});

test('a storage location option is a full 44px target: its radio covers the label border too', () => {
  // The label is min-height 44px with a 1px border; a radio inset 0 only fills the 42px inside the border.
  const rule = styles.match(/\.segmented input\s*\{([^}]*)\}/)![1];
  expect(rule).toMatch(/inset:\s*-1px/);
  expect(rule).toMatch(/width:\s*calc\(100% \+ 2px\)/);
  expect(rule).toMatch(/height:\s*calc\(100% \+ 2px\)/);
});

test('the conflict notice title breaks only at punctuation, so no character is left alone on a line', () => {
  // 「家人剛更新了這筆，請重新確認」 at 375px otherwise wraps its last character 「認」 by itself.
  expect(styles).toMatch(/\.conflict-notice \.banner-text strong\s*\{[^}]*word-break:\s*keep-all/);
  expect(styles).toMatch(/\.conflict-notice \.banner-text strong\s*\{[^}]*overflow-wrap:\s*anywhere/);
});

test('the inventory search hides the browser-provided search clear control', () => {
  expect(styles).toMatch(/input\[type=['"]search['"]\]::?-webkit-search-cancel-button/);
  expect(styles).toMatch(/\.more-menu\s*\{[^}]*position:\s*fixed/);
});

test('inventory search supports Escape, clear, missing results, location empty states, and restoring all locations', async () => {
  sessionStorage.setItem('fresh-days-household-code', 'family');
  history.replaceState(null, '', '/inventory');
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path === '/api/auth/config') return json({ mode: 'phase-one' });
    return json(path === '/api/inventory' ? [{ ...food('pantry-rice', '白米'), location: 'pantry' }, { ...food('freezer-fish', '魚', '2099-01-01'), location: 'freezer' }] : []);
  }));
  const user = userEvent.setup();
  render(<AuthApp />);
  const search = await screen.findByRole('searchbox', { name: '搜尋食材' });
  await user.click(screen.getByRole('button', { name: '常溫' }));
  expect(screen.getByText('白米', { selector: 'strong' })).toBeInTheDocument();
  await user.type(search, '魚');
  expect(screen.getByText(/常溫裡找不到/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '看全部位置' }));
  expect(screen.getByText('魚', { selector: 'strong' })).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '清除搜尋' }));
  expect(search).toHaveValue('');
  await user.type(search, '完全沒有');
  expect(screen.getByRole('heading', { name: '找不到「完全沒有」' })).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '加入「完全沒有」' }));
  expect(screen.getByRole('dialog', { name: '加入食材' })).toBeInTheDocument();
  expect(screen.getByLabelText('食材名稱')).toHaveValue('完全沒有');
});

test('inventory search Escape clears the URL query and keyboard menu keys wrap focus', async () => {
  sessionStorage.setItem('fresh-days-household-code', 'family');
  history.replaceState(null, '', '/inventory?q=白');
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path === '/api/auth/config') return json({ mode: 'phase-one' });
    return json(path === '/api/inventory' ? [food('rice', '白米')] : []);
  }));
  const user = userEvent.setup();
  render(<AuthApp />);
  const search = await screen.findByRole('searchbox', { name: '搜尋食材' });
  expect(search).toHaveValue('白');
  fireEvent.keyDown(search, { key: 'Escape' });
  expect(search).toHaveValue('');
  const trigger = await screen.findByRole('button', { name: '更多操作：白米' });
  await user.click(trigger);
  const edit = screen.getByRole('menuitem', { name: '編輯 白米' });
  fireEvent.keyDown(edit, { key: 'ArrowUp' });
  expect(screen.getByRole('menuitem', { name: '刪除 白米' })).toHaveFocus();
  fireEvent.keyDown(screen.getByRole('menuitem', { name: '刪除 白米' }), { key: 'End' });
  expect(screen.getByRole('menuitem', { name: '刪除 白米' })).toHaveFocus();
  fireEvent.keyDown(screen.getByRole('menuitem', { name: '刪除 白米' }), { key: 'Home' });
  expect(edit).toHaveFocus();
  fireEvent.keyDown(edit, { key: 'Tab' });
  expect(screen.queryByRole('menu')).not.toBeInTheDocument();
});

test('the shopping list adds typed items once, ignores blanks and open duplicates, and restores text that fails to save', async () => {
  let posts = 0;
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === inventoryPath) return json([]);
    if (path === shoppingPath && options?.method === 'POST') {
      const item = JSON.parse(options.body as string);
      return posts++ === 0 ? json({ ...item, id: 'new-milk', version: 1 }, 201) : json({}, 503);
    }
    return json([{ id: 'salt', name: '鹽', completed: false, version: 1 }, { id: 'old-milk', name: '牛奶', completed: true, version: 1 }]);
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  renderAt('/shopping');
  const field = await screen.findByRole('textbox', { name: '新增採買項目' });
  const add = screen.getByRole('button', { name: '加入' });
  expect(field).toHaveAttribute('placeholder', '要買什麼？');
  expect(field).toHaveAttribute('maxLength', '100');
  expect(add).toBeDisabled();
  expect(screen.getByText('已買到 1')).toBeInTheDocument();

  await user.type(field, '   {Enter}');
  await user.clear(field);
  await user.type(field, ' 鹽 {Enter}');
  expect(screen.getByText('清單裡已經有「鹽」')).toHaveAttribute('id', field.getAttribute('aria-describedby'));
  expect(add).toBeDisabled();
  expect(fetcher).not.toHaveBeenCalledWith(shoppingPath, expect.objectContaining({ method: 'POST' }));

  await user.clear(field);
  await user.type(field, ' 牛奶 {Enter}');
  expect(fetcher).toHaveBeenCalledWith(shoppingPath, expect.objectContaining({
    method: 'POST', body: JSON.stringify({ name: '牛奶', completed: false }),
  }));
  expect(field).toHaveValue('');
  expect(field).toHaveFocus();
  expect(await screen.findByText('採買清單已儲存')).toBeInTheDocument();
  const open = screen.getAllByRole('checkbox', { checked: false });
  expect(open.map((box) => box.closest('label')!.textContent)).toEqual(['牛奶', '鹽']);
  expect(screen.getByText('2 項待買')).toBeInTheDocument();

  await user.type(field, '雞蛋');
  await user.click(add);
  expect(await screen.findByText('伺服器錯誤 503')).toBeInTheDocument();
  expect(field).toHaveValue('雞蛋');
  expect(field).toHaveFocus();
  await user.click(screen.getByRole('button', { name: '關閉' }));
  expect(screen.queryByText('沒有儲存成功')).not.toBeInTheDocument();
});

test('an empty shopping list explains how to start and keeps bought items in their own group', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string, options?: RequestInit) => {
    if (path === shoppingPath && options?.method === 'POST') return json({ id: 'garlic', name: '蒜頭', completed: false, version: 1 }, 201);
    if (path.startsWith(shoppingPath + '/item')) return json({ id: 'garlic', name: '蒜頭', completed: true, version: 2 });
    return json([]);
  }));
  const user = userEvent.setup();
  renderAt('/shopping');
  expect(await screen.findByRole('heading', { name: '採買清單是空的' })).toBeInTheDocument();
  expect(screen.getByText('沒有待買項目')).toBeInTheDocument();
  await user.type(screen.getByRole('textbox', { name: '新增採買項目' }), '蒜頭{Enter}');
  await user.click(await screen.findByRole('checkbox', { name: '蒜頭' }));
  expect(await screen.findByText('已買到 1')).toBeInTheDocument();
  expect(screen.getByRole('checkbox', { name: '蒜頭' })).toBeChecked();
  expect(screen.getAllByRole('list')).toHaveLength(1);
  expect(screen.getByText('沒有待買項目')).toBeInTheDocument();
});

test('today lists at most five urgent foods and hands the rest to the inventory page', async () => {
  const urgent = ['甲', '乙', '丙', '丁', '戊', '己'].map((name, index) => food(name, name, `2000-01-0${index + 1}`));
  vi.stubGlobal('fetch', vi.fn(async (path: string) => path === recipesPath ? noRecipes() : json(path === inventoryPath ? urgent : [])));
  const user = userEvent.setup();
  renderAt('/today');
  expect(await screen.findByRole('button', { name: '用掉 甲' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '用掉 己' })).not.toBeInTheDocument();
  expect(screen.getByText('6', { selector: '.stat.alert strong' })).toBeInTheDocument();

  await user.click(screen.getByRole('link', { name: '還有 1 項，到庫存查看' }));
  expect(heading('庫存')).toHaveFocus();
  expect(screen.getByRole('button', { name: '用掉 己' })).toBeInTheDocument();
});

test('the add-food button opens the shared panel on the current page', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => json(path === inventoryPath ? [food('rice', '白米')] : [])));
  const user = userEvent.setup();
  renderAt('/today');
  expect(await screen.findByText('今天沒有快到期的食材。')).toBeInTheDocument();
  const [, fab] = addFoodButtons();
  expect(fab).toHaveClass('fab');
  await user.click(fab);
  expect(heading('今天')).toBeInTheDocument();
  expect(screen.getByRole('dialog', { name: '加入食材' })).toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: '食材名稱' })).toHaveFocus();
  const [desktopAdd] = addFoodButtons();
  expect(desktopAdd).toHaveClass('desktop-only');
  await user.click(screen.getByRole('button', { name: '關閉' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  await user.click(desktopAdd);
  expect(heading('今天')).toBeInTheDocument();
  expect(screen.getByRole('dialog', { name: '加入食材' })).toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: '食材名稱' })).toHaveFocus();
});

test.each(['/today', '/inventory'])('an empty fridge on %s offers to add the first food', async (path) => {
  vi.stubGlobal('fetch', vi.fn(async () => json([])));
  const user = userEvent.setup();
  renderAt(path);
  const empty = (await screen.findByRole('heading', { name: '冰箱還是空的' })).parentElement!;
  await user.click(within(empty).getByRole('button', { name: '加入食材' }));
  expect(heading(path === '/today' ? '今天' : '庫存')).toBeInTheDocument();
  expect(screen.getByRole('dialog', { name: '加入食材' })).toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: '食材名稱' })).toHaveFocus();
});

test('a save failure without a reason still tells the family to try again', async () => {
  sessionStorage.setItem('fresh-days-household-code', 'family');
  vi.stubGlobal('fetch', vi.fn(async (_path: string, options?: RequestInit) => {
    if (options?.method === 'PUT') throw new TypeError('');
    return json([]);
  }));
  const user = userEvent.setup();
  renderAt('/shopping', <LegacyApp />);
  await user.type(await screen.findByRole('textbox', { name: '新增採買項目' }), '鹽{Enter}');
  const banner = await screen.findByRole('alert');
  expect(banner).toHaveTextContent('沒有儲存成功請再試一次。');
  await user.click(within(banner).getByRole('button', { name: '關閉' }));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('saved toasts disappear after three seconds', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(async (_path: string, options?: RequestInit) => {
    if (options?.method === 'POST') return json({ id: 'salt', name: '鹽', completed: false, version: 1 }, 201);
    return json([]);
  }));
  renderAt('/shopping');
  await act(async () => {});
  const field = screen.getByRole('textbox', { name: '新增採買項目' });
  fireEvent.change(field, { target: { value: '鹽' } });
  await act(async () => fireEvent.submit(field.closest('form')!));
  expect(screen.getByRole('status')).toHaveTextContent('採買清單已儲存');
  await act(async () => vi.advanceTimersByTimeAsync(2999));
  expect(screen.getByRole('status')).toHaveTextContent('採買清單已儲存');
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
});

test('an owner can open the new-household form from the household page', async () => {
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === '/api/households') {
      return options?.method === 'POST' ? json({ id: 'cottage', name: '台北家', role: 'owner' }, 201) : json([{ id: 'home', name: '台中家', role: 'member' }]);
    }
    return json([]);
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  renderAt('/household', <HouseholdApp preferredHouseholdId="" />);
  expect(await screen.findByRole('option', { name: '台中家（成員）' })).toBeInTheDocument();
  expect(screen.queryByLabelText('家庭名稱')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '建立新家庭' }));
  await user.type(screen.getByLabelText('家庭名稱'), '台北家');
  await user.click(screen.getByRole('button', { name: '建立家庭' }));
  expect(await screen.findByRole('option', { name: '台北家（擁有者）' })).toBeInTheDocument();
  expect(screen.getByLabelText('目前家庭')).toHaveValue('cottage');
  expect(screen.queryByLabelText('家庭名稱')).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: '台北家' })).toBeInTheDocument();
});
