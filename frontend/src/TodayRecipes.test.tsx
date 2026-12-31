// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { readCachedRecipes, writeCachedList, writeCachedRecipes, writeOfflineHint } from './offlineData';
import { Shell, useLists } from './Shell';
import type { ShoppingItem } from './shoppingApi';
import { getRole } from './test/roles';

// 18:00 on 2026-12-30 in Taipei.
const NOW = new Date('2026-12-30T10:00:00Z');
const TODAY = '2026-12-30';
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const food = (id: string, name: string, expiresAt: string | null, extra: Record<string, unknown> = {}) => ({
  id, name, quantity: 1, unit: '個', location: 'fridge', category: 'vegetable', expiresAt, status: 'active', version: 1, createdAt: '2026-12-01', ...extra,
});
const fridge = () => [food('i1', '牛番茄', '2026-12-30'), food('i2', '青江菜', '2026-12-31'), food('i3', '板豆腐', '2027-01-01'), food('i4', '高麗菜', null)];
const use = (inventoryId: string, name: string, expiresAt: string | null) => ({ inventoryId, name, expiresAt });
const missing = (key: string, name: string, shoppingIds: string[] = []) => ({ key, name, shoppingIds });

const soup = { id: 'tomato-tofu-soup', title: '番茄豆腐湯', steps: ['牛番茄切塊。', '炒軟出汁。', '加水煮滾放豆腐。', '加鹽調味。'],
  uses: [use('i1', '牛番茄', '2026-12-30'), use('i3', '板豆腐', '2027-01-01')], missing: [], seasonings: ['鹽', '食用油', '香油'] };
const greens = { id: 'greens-pork', title: '青江菜炒肉絲', steps: ['切段。', '炒肉絲。', '炒青菜。', '拌炒。'],
  uses: [use('i2', '青江菜', '2026-12-31')], missing: [missing('pork', '梅花肉片')], seasonings: ['醬油', '鹽', '蒜頭'] };
const omelette = { id: 'tomato-egg', title: '番茄炒蛋', steps: ['打蛋。', '炒蛋。', '炒番茄。', '拌勻。'],
  uses: [use('i1', '牛番茄', '2026-12-30')], missing: [missing('egg', '雞蛋'), missing('scallion', '青蔥')], seasonings: ['鹽', '糖'] };
const eggSoup = { id: 'greens-egg-soup', title: '青江菜蛋花湯', steps: ['煮水。', '放菜。', '倒蛋液。'],
  uses: [use('i2', '青江菜', '2026-12-31')], missing: [missing('egg', '雞蛋'), missing('mushroom', '鴻喜菇')], seasonings: [] };
const cabbage = { id: 'cabbage-pork', title: '高麗菜炒豬肉片', steps: ['剝菜。', '炒肉。', '炒菜。'],
  uses: [use('i4', '高麗菜', null), use('i5', '梅花豬肉片', '2027-01-08')], missing: [], seasonings: [] };
const answer = (mode: string, recipes: unknown[], date = TODAY) => ({ mode, date, recipes });

type Answer = number | 'hold' | 'network' | Record<string, unknown>;
type Held = { resolve: (response: Response) => void; reject: (error: unknown) => void };

/** A fake API for two households, its recommendations answered in order from `recipeAnswers` (then `recipes`). */
function serve() {
  let ids = 0;
  const server = {
    offline: false,
    inventory: { home: fridge(), cottage: [food('c1', '奇異果', '2026-12-31')] } as Record<string, unknown[]>,
    inventoryStatus: 200,
    shopping: { home: [] as ShoppingItem[], cottage: [] as ShoppingItem[] } as Record<string, ShoppingItem[]>,
    recipes: { home: answer('expiring', [soup, greens, omelette]), cottage: answer('pantry', [cabbage]) } as Record<string, unknown>,
    recipeAnswers: [] as Answer[],
    held: [] as Held[],
    /**
     * How the next shopping item POSTs go: null adds it, a status or `network` fails, `hold` waits, `lost` adds it but
     * answers 500, `cut` answers 403 and the network drops right after, `body` adds it but its body is cut off.
     */
    posts: [] as (null | number | 'network' | 'hold' | 'lost' | 'cut' | 'body')[],
    heldPosts: [] as (() => void)[],
    /** The next shopping list reads that fail with 500. */
    shoppingReadsFailing: 0,
    /** How moving bought items into the inventory (#59) answers; `hold` waits for `heldConverts`. */
    convertStatus: 200 as number | 'hold',
    heldConverts: [] as ((status: number) => void)[],
    calls: [] as string[],
  };
  vi.stubGlobal('fetch', vi.fn((path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    server.calls.push(`${method} ${path}`);
    if (server.offline) return Promise.reject(new TypeError('Failed to fetch'));
    if (path.endsWith('/inventory/suggestions')) {
      const { names } = JSON.parse(init!.body as string) as { names: string[] };
      return Promise.resolve(json(names.map((name) => ({ name, location: 'fridge', category: 'other', shelfLifeDays: null, expiresAt: null, source: 'none' }))));
    }
    if (path.endsWith('/shopping/convert-to-inventory')) {
      const status = server.convertStatus;
      if (status === 'hold') return new Promise<Response>((resolve) => { server.heldConverts.push((code) => resolve(json({}, code))); });
      return Promise.resolve(json({}, status));
    }
    const [, household, list] = /^\/api\/households\/([^/]+)\/(inventory|shopping|recipes)/.exec(path)!;
    if (list === 'recipes') {
      const next = server.recipeAnswers.shift();
      if (next === 'hold') return new Promise((resolve, reject) => { server.held.push({ resolve, reject }); });
      if (next === 'network') return Promise.reject(new TypeError('Failed to fetch'));
      if (typeof next === 'number') return Promise.resolve(json({}, next));
      return Promise.resolve(json(next ?? server.recipes[household]));
    }
    if (list === 'inventory') return Promise.resolve(server.inventoryStatus === 200 ? json(server.inventory[household]) : json({}, server.inventoryStatus));
    if (method === 'GET') {
      if (server.shoppingReadsFailing > 0) {
        server.shoppingReadsFailing--;
        return Promise.resolve(json({}, 500));
      }
      return Promise.resolve(json(server.shopping[household]));
    }
    const post = server.posts.shift() ?? null;
    const commit = () => {
      const item = { id: `s${++ids}`, name: JSON.parse(init!.body as string).name, completed: false, version: 1 };
      server.shopping[household] = [...server.shopping[household], item];
      return json(item, 201);
    };
    if (post === 'hold') return new Promise<Response>((resolve) => { server.heldPosts.push(() => resolve(commit())); });
    if (post === 'network') return Promise.reject(new TypeError('Failed to fetch'));
    if (post === 'cut') {
      server.offline = true;
      return Promise.resolve(json({}, 403));
    }
    if (post === 'body') {
      commit();
      return Promise.resolve({ status: 201, ok: true, json: () => Promise.reject(new TypeError('network error')) } as unknown as Response);
    }
    if (post === 'lost') {
      commit();
      return Promise.resolve(json({}, 500));
    }
    if (post !== null) return Promise.resolve(json({}, post));
    return Promise.resolve(commit());
  }));
  return server;
}
type Server = ReturnType<typeof serve>;

let switchHousehold: (id: string) => void;
function App({ userId, startOffline }: { userId?: string; startOffline?: boolean }) {
  const [household, setHousehold] = useState('home');
  switchHousehold = setHousehold;
  const lists = useLists({ householdId: household, code: '' }, { userId, startOffline });
  return <Shell lists={lists} householdName="陳家" unset={null} household={<p>家庭設定</p>} />;
}
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function settle() {
  for (let index = 0; index < 8; index++) await tick();
}
async function renderToday(options: { userId?: string; startOffline?: boolean } = {}) {
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: <App {...options} /> }], { initialEntries: ['/today'] })} />);
  await settle();
}
/** The 15 s list poll, which also brings family changes. */
async function poll() {
  await tick(15_000);
  await settle();
}
const recipeReads = (server: Server) => server.calls.filter((call) => call.includes('/recipes/recommendations')).length;
const posts = (server: Server) => server.calls.filter((call) => call.startsWith('POST'));
const section = () => getRole('region', { name: '今晚吃什麼' });
const toggle = (title: string) => getRole('button', { name: new RegExp(`^${title}`) });
const open = (title: string) => fireEvent.click(toggle(title));
const detailElement = (id: string) => document.getElementById(`d-${id}`)!;
const detail = (id: string) => within(detailElement(id));
const tab = (name: string) => fireEvent.click(getRole('link', { name }, getRole('navigation', { name: '主要導覽' })));
async function goOffline(server: Server) {
  server.offline = true;
  act(() => { window.dispatchEvent(new Event('offline')); });
  await settle();
}
async function goOnline(server: Server) {
  server.offline = false;
  act(() => { window.dispatchEvent(new Event('online')); });
  await settle();
}
const owner = { userId: 'u1', householdId: 'home' };
/** The device remembers this account and household, so lists and recommendations are cached for it. */
function remember(lists = true) {
  writeOfflineHint('u1', { id: 'home', name: '陳家' });
  if (!lists) return;
  writeCachedList(owner, 'inventory', fridge(), NOW.getTime());
  writeCachedList(owner, 'shopping', [], NOW.getTime());
}
const expectLocked = (control: HTMLElement) => {
  expect(control).toHaveAttribute('aria-disabled', 'true');
  expect(control).toHaveAttribute('aria-describedby', expect.stringContaining('offline-status'));
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

test('expiring recipes say what they use, how soon it expires, and open into their steps', async () => {
  const server = serve();
  await renderToday();
  expect(recipeReads(server)).toBe(1);
  expect(within(section()).getByText('先用快到期的食材').closest('p')).toHaveClass('recipe-lede', 'is-expiring');
  expect(within(section()).getByText('，3 天內到期的會標出來。')).toBeInTheDocument();
  expect(within(section()).getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual([
    '番茄豆腐湯現在就能煮用到 牛番茄（今天到期）、板豆腐（2 天後到期）',
    '青江菜炒肉絲缺 1 樣用到 青江菜（明天到期）',
    '番茄炒蛋缺 2 樣用到 牛番茄（今天到期）',
  ]);
  expect(within(section()).getByText('缺 2 樣')).toHaveClass('status', 'short');

  const button = toggle('番茄炒蛋');
  expect(button).toHaveAttribute('aria-expanded', 'false');
  expect(button).not.toHaveAttribute('aria-controls');
  fireEvent.click(button);
  expect(button).toHaveAttribute('aria-expanded', 'true');
  expect(button).toHaveAttribute('aria-controls', 'd-tomato-egg');
  const shown = detail('tomato-egg');
  expect(shown.getAllByRole('listitem').slice(0, 4).map((step) => step.textContent)).toEqual(omelette.steps);
  expect(shown.getByText('今天到期')).toHaveClass('status', 'today');
  expect(getRole('group', { name: '缺料（勾選要買的）' }, detailElement('tomato-egg'))).toBeInTheDocument();
  expect(getRole('checkbox', { name: '雞蛋' }, detailElement('tomato-egg'))).toBeChecked();
  expect(getRole('checkbox', { name: '青蔥' }, detailElement('tomato-egg'))).toBeChecked();
  expect(shown.getByText('常備配料（不算缺料）：鹽、糖')).toBeInTheDocument();
  expect(getRole('button', { name: '加入採買清單（2 項）' }, detailElement('tomato-egg'))).toBeEnabled();

  // A recipe that is ready has neither missing ingredients nor an action.
  open('番茄豆腐湯');
  expect(detail('tomato-tofu-soup').queryByRole('group')).not.toBeInTheDocument();
  expect(detail('tomato-tofu-soup').queryByRole('button')).not.toBeInTheDocument();
  expect(detail('tomato-tofu-soup').getByText('2 天後到期')).toHaveClass('status', 'soon');

  fireEvent.click(button);
  expect(button).toHaveAttribute('aria-expanded', 'false');
  expect(document.getElementById('d-tomato-egg')).toBeNull();
  expect(recipeReads(server)).toBe(1);
});

test.each([
  ['pantry', '用冰箱裡的食材', '，今天沒有快到期的東西。'],
  ['fallback', '用冰箱裡其他食材', '，快到期的食材暫時配不出菜。'],
])('%s says where its recipes come from', async (mode, lead, rest) => {
  const server = serve();
  const expired = { ...cabbage, id: 'old-tofu', title: '豆腐煲', uses: [use('i9', '豆腐', '2026-12-29')], seasonings: [] };
  server.recipes.home = answer(mode, [cabbage, expired]);
  await renderToday();
  const lede = within(section()).getByText(lead).closest('p')!;
  expect(lede).toHaveClass('recipe-lede');
  expect(lede).not.toHaveClass('is-expiring');
  expect(lede).toHaveTextContent(lead + rest);
  // Beyond three days or without a date, nothing is marked.
  expect(toggle('高麗菜炒豬肉片')).toHaveTextContent('高麗菜炒豬肉片現在就能煮用到 高麗菜、梅花豬肉片');
  expect(within(toggle('豆腐煲')).getByText('（已過期）')).toHaveClass('use-when', 'is-expired');
  open('豆腐煲');
  expect(detail('old-tofu').getByText('已過期')).toHaveClass('status', 'expired');
  expect(detail('old-tofu').queryByText(/常備配料/)).not.toBeInTheDocument();
});

test('nothing to cook searches the most urgent food not expired yet, or home cooking when all of it has', async () => {
  const server = serve();
  server.inventory.home = [food('a', '鮮奶', '2026-12-27'), food('b', '蘋果', '2026-12-30', { status: 'consumed' }),
    food('c', '香蕉', '2027-01-02'), food('d', '奇異果', '2026-12-31')];
  server.recipes.home = answer('none', []);
  await renderToday();
  const search = getRole('link', { name: '用 Google 搜尋「奇異果 食譜」（在新分頁開啟）' }, section());
  expect(search).toHaveAttribute('href', `https://www.google.com/search?q=${encodeURIComponent('奇異果 食譜')}`);
  expect(search).toHaveAttribute('target', '_blank');
  expect(search).toHaveAttribute('rel', 'noopener noreferrer');
  expect(within(section()).getByText('冰箱裡的食材暫時配不出內建的菜')).toBeInTheDocument();
  expect(within(section()).getByText('可以上網找找看用這項食材的做法。')).toBeInTheDocument();

  // A food deleted a moment ago (still undoable) is not searched for.
  tab('庫存');
  fireEvent.click(getRole('button', { name: '更多操作：奇異果' }));
  fireEvent.click(getRole('menuitem', { name: '刪除 奇異果' }), { detail: 1 });
  tab('今天');
  await settle();
  expect(getRole('link', { name: /香蕉 食譜/ }, section())).toBeInTheDocument();

  cleanup();
  const expired = serve();
  expired.inventory.home = [food('a', '鮮奶', '2026-12-27')];
  expired.recipes.home = answer('none', []);
  await renderToday();
  expect(getRole('link', { name: /家常菜 食譜/ }, section())).toHaveAttribute('href', `https://www.google.com/search?q=${encodeURIComponent('家常菜 食譜')}`);
  expect(within(section()).getByText('可以上網找找家常菜的做法。')).toBeInTheDocument();
});

test('while the first answer is on its way the card shows placeholders', async () => {
  const server = serve();
  server.recipeAnswers = ['hold'];
  await renderToday();
  const card = section().querySelector('.card.recipes')!;
  expect(card).toHaveAttribute('aria-busy', 'true');
  expect(card.querySelectorAll('.sk-recipe[aria-hidden="true"]')).toHaveLength(3);
  expect(within(section()).getByRole('status')).toHaveTextContent('正在找今晚可以煮的菜…');
  await act(async () => server.held[0].resolve(json(server.recipes.home)));
  await settle();
  expect(toggle('番茄炒蛋')).toBeInTheDocument();
  expect(section().querySelector('[aria-busy]')).toBeNull();
});

test.each([
  ['a server error', 500 as Answer],
  ['an answer of the wrong shape', { mode: 'expiring', date: TODAY }],
])('after %s only this card fails, and retrying reads again', async (_case, failure) => {
  const server = serve();
  server.recipeAnswers = [failure, 'hold'];
  await renderToday();
  const alert = within(section()).getByRole('alert');
  expect(alert).toHaveTextContent('暫時無法取得推薦其他內容不受影響，可以再試一次。');
  expect(getRole('button', { name: '用掉 牛番茄' })).toBeInTheDocument();
  // Nothing reads again by itself.
  await poll();
  expect(recipeReads(server)).toBe(1);
  fireEvent.click(getRole('button', { name: '重試' }, alert));
  await settle();
  expect(recipeReads(server)).toBe(2);
  expect(section().querySelector('[aria-busy]')).not.toBeNull();
  await act(async () => server.held[0].resolve(json(server.recipes.home)));
  await settle();
  expect(toggle('番茄炒蛋')).toBeInTheDocument();
});

test('a refusal drops what was shown and cached, reloads the lists, and only a later answer brings recipes back', async () => {
  const server = serve();
  remember(false);
  await renderToday({ userId: 'u1' });
  expect(readCachedRecipes(owner)).toEqual({ data: { ...(server.recipes.home as object), basis: {} }, fetchedAt: NOW.getTime() });
  const inventoryReads = () => server.calls.filter((call) => call.endsWith('/inventory')).length;
  const before = inventoryReads();

  server.recipeAnswers = [403, 403];
  server.shopping.home = [{ id: 'f1', name: '豬肉絲', completed: false, version: 1 }];
  await poll();
  expect(within(section()).getByRole('alert')).toHaveTextContent('目前無法查看這個家庭的推薦家庭成員權限可能有變動，請重新載入確認。');
  expect(screen.queryByRole('button', { name: /^番茄炒蛋/ })).not.toBeInTheDocument();
  expect(readCachedRecipes(owner)).toBeNull();
  expect(inventoryReads()).toBe(before + 2);

  // Reloading reads the lists and asks again; refused again, it stays as it is.
  fireEvent.click(getRole('button', { name: '重新載入' }));
  await settle();
  expect(recipeReads(server)).toBe(3);
  expect(within(section()).getByRole('alert')).toHaveTextContent('目前無法查看這個家庭的推薦');

  // Offline, neither memory nor the cache is used for a refused household.
  writeCachedRecipes(owner, server.recipes.home, NOW.getTime());
  await goOffline(server);
  expect(within(section()).getByText('離線中，還沒有可以看的推薦')).toBeInTheDocument();
  await goOnline(server);
  expect(toggle('番茄炒蛋')).toBeInTheDocument();
  expect(within(section()).queryByRole('alert')).not.toBeInTheDocument();
});

test('an answer to a request already replaced changes nothing, whether it succeeded or failed', async () => {
  const server = serve();
  server.recipeAnswers = ['hold', 'hold'];
  await renderToday();
  server.shopping.home = [{ id: 'f1', name: '豬肉絲', completed: false, version: 1 }];
  await poll();
  expect(recipeReads(server)).toBe(2);
  // The first answer comes after the second request replaced it.
  await act(async () => server.held[0].resolve(json(answer('pantry', [cabbage]))));
  await settle();
  expect(section().querySelector('[aria-busy]')).not.toBeNull();
  await act(async () => server.held[1].resolve(json({}, 403)));
  await settle();
  expect(within(section()).getByRole('alert')).toHaveTextContent('目前無法查看這個家庭的推薦');

  // A late failure does not undo a newer success either.
  server.recipeAnswers = ['hold'];
  fireEvent.click(getRole('button', { name: '重新載入' }));
  await settle();
  server.shopping.home = [...server.shopping.home, { id: 'f2', name: '鹽', completed: false, version: 1 }];
  await poll();
  expect(toggle('番茄炒蛋')).toBeInTheDocument();
  await act(async () => server.held[2].reject(new Error('late')));
  await settle();
  expect(toggle('番茄炒蛋')).toBeInTheDocument();
  expect(within(section()).queryByRole('status')).not.toBeInTheDocument();
});

test('a failed refresh keeps the recipes with a note and a retry, for nothing to cook too', async () => {
  const server = serve();
  await renderToday();
  open('番茄炒蛋');
  server.recipeAnswers = [500];
  server.shopping.home = [{ id: 'f1', name: '豬肉絲', completed: false, version: 1 }];
  await poll();
  const stale = within(section()).getByRole('status');
  expect(stale).toHaveClass('recipe-stale');
  expect(stale).toHaveTextContent('推薦沒有更新到最新。重試');
  expect(toggle('番茄炒蛋')).toHaveAttribute('aria-expanded', 'true');
  // The same list again is no reason to retry; the next change is.
  await poll();
  expect(recipeReads(server)).toBe(2);
  server.recipes.home = answer('none', []);
  fireEvent.click(getRole('button', { name: '重試' }, stale));
  await settle();
  expect(within(section()).queryByRole('status')).not.toBeInTheDocument();
  expect(getRole('link', { name: /牛番茄 食譜/ }, section())).toBeInTheDocument();

  server.recipeAnswers = [503];
  server.shopping.home = [{ id: 'f1', name: '豬肉', completed: false, version: 1 }];
  await poll();
  expect(getRole('link', { name: /牛番茄 食譜/ }, section())).toBeInTheDocument();
  expect(within(section()).getByRole('status')).toHaveTextContent('推薦沒有更新到最新。');
  expect(recipeReads(server)).toBe(4);
});

test('a shopping item added or renamed reads again once; the same list, a deletion or a checkoff does not', async () => {
  const server = serve();
  server.shopping.home = [{ id: 's1', name: '鮮奶', completed: false, version: 1 }, { id: 's2', name: '蔥', completed: false, version: 1 }];
  await renderToday();
  open('番茄炒蛋');
  fireEvent.click(getRole('checkbox', { name: '青蔥' }, detailElement('tomato-egg')));
  await poll();
  server.shopping.home = [{ ...server.shopping.home[0], completed: true, version: 2 }];
  await poll();
  expect(recipeReads(server)).toBe(1);

  server.shopping.home = [...server.shopping.home, { id: 's3', name: '豬肉絲', completed: false, version: 1 }];
  server.recipes.home = answer('expiring', [soup, { ...greens, missing: [missing('pork', '梅花肉片', ['s3'])] }, omelette]);
  await poll();
  expect(recipeReads(server)).toBe(2);
  // The family's "豬肉絲" now covers "梅花肉片"; the reading kept what was open and unticked.
  open('青江菜炒肉絲');
  const listed = detail('greens-pork').getByText('梅花肉片').closest('li')!;
  expect(listed).toHaveClass('missing-listed');
  expect(listed).toHaveTextContent('梅花肉片已在採買清單清單上是「豬肉絲」');
  expect(getRole('group', { name: '缺料' }, detailElement('greens-pork'))).toBeInTheDocument();
  expect(getRole('checkbox', { name: '青蔥' }, detailElement('tomato-egg'))).not.toBeChecked();
  await poll();
  expect(recipeReads(server)).toBe(2);

  server.shopping.home = server.shopping.home.map((item) => item.id === 's3' ? { ...item, name: '豬里肌 ', version: 2 } : item);
  await poll();
  expect(recipeReads(server)).toBe(3);
});

test('a change to the unused food reads again, whoever made it', async () => {
  const server = serve();
  await renderToday();
  server.inventory.home = fridge().map((item) => item.id === 'i1' ? { ...item, status: 'consumed', version: 2 } : item);
  await poll();
  expect(recipeReads(server)).toBe(2);
  await poll();
  server.inventory.home = [...server.inventory.home, food('i9', '洋蔥', null)];
  await poll();
  expect(recipeReads(server)).toBe(3);
});

test('nothing is read offline; the reconnect that brings the lists up to date reads once', async () => {
  const server = serve();
  await renderToday();
  await goOffline(server);
  server.shopping.home = [{ id: 'f1', name: '豬肉絲', completed: false, version: 1 }];
  await poll();
  const reads = recipeReads(server);
  expect(server.calls.filter((call) => call.includes('/recipes/') && call.startsWith('GET')).length).toBe(reads);
  await goOnline(server);
  expect(recipeReads(server)).toBe(reads + 1);
  await tick(3000);
  await settle();
  expect(recipeReads(server)).toBe(reads + 1);
});

test('a recommendation read that cannot reach the server takes the app offline, keeping what it showed', async () => {
  const server = serve();
  await renderToday();
  server.recipeAnswers = ['network'];
  server.shopping.home = [{ id: 'f1', name: '豬肉絲', completed: false, version: 1 }];
  await poll();
  expect(document.getElementById('offline-status')).toHaveTextContent('離線模式');
  expect(within(section()).getByText(/^離線中，顯示 今天 \d\d:\d\d 的推薦，只能瀏覽。$/)).toBeInTheDocument();
  expect(within(section()).queryByRole('status')).not.toBeInTheDocument();
  await goOnline(server);
  expect(within(section()).queryByText(/離線中/)).not.toBeInTheDocument();
  expect(toggle('番茄炒蛋')).toBeInTheDocument();
});

test('offline, the recipes stay readable while their boxes and buttons are locked', async () => {
  const server = serve();
  await renderToday();
  open('番茄炒蛋');
  await goOffline(server);
  expect(within(section()).getByText(/^離線中，顯示 今天 \d\d:\d\d 的推薦，只能瀏覽。$/)).toHaveClass('recipe-note');
  const box = getRole('checkbox', { name: '雞蛋' }, detailElement('tomato-egg'));
  expect(box.closest('label')).toHaveClass('check', 'is-locked');
  expectLocked(box);
  // The click is cancelled (the browser then puts the box back) and nothing is unticked.
  expect(fireEvent.click(box)).toBe(false);
  const add = getRole('button', { name: '加入採買清單（2 項）' }, detailElement('tomato-egg'));
  expectLocked(add);
  fireEvent.click(add);
  await settle();
  expect(posts(server)).toEqual([]);
  open('番茄豆腐湯');
  expect(detail('tomato-tofu-soup').getByText('鹽、食用油、香油', { exact: false })).toBeInTheDocument();
});

test('opened offline, the cached recommendations of this account and household are shown', async () => {
  serve().offline = true;
  remember();
  writeCachedRecipes(owner, answer('expiring', [soup, omelette]), NOW.getTime() - 3_600_000);
  await renderToday({ userId: 'u1', startOffline: true });
  expect(within(section()).getByText(/^離線中，顯示 今天 \d\d:\d\d 的推薦，只能瀏覽。$/)).toBeInTheDocument();
  expect(within(section()).getByText('先用快到期的食材')).toBeInTheDocument();
  open('番茄炒蛋');
  expectLocked(getRole('button', { name: '加入採買清單（2 項）' }, detailElement('tomato-egg')));
});

test('cached recommendations from an earlier day leave out recipes using food expired since', async () => {
  serve().offline = true;
  remember();
  const yesterday = '2026-12-29';
  writeCachedRecipes(owner, answer('expiring', [
    { ...soup, uses: [use('i1', '牛番茄', yesterday), use('i3', '板豆腐', '2027-01-01')] },
    { ...greens, uses: [use('i2', '青江菜', TODAY)] }, cabbage,
  ], yesterday), Date.parse('2026-12-29T12:15:00Z'));
  await renderToday({ userId: 'u1', startOffline: true });
  expect(within(section()).getByText('這是先前的推薦（12月29日 20:15 更新），已拿掉 1 道用到過期食材的菜。離線中只能瀏覽。')).toHaveClass('recipe-note');
  expect(section().querySelector('.recipe-lede')).toBeNull();
  expect(within(section()).getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual([
    '青江菜炒肉絲缺 1 樣用到 青江菜（今天到期）', '高麗菜炒豬肉片現在就能煮用到 高麗菜、梅花豬肉片',
  ]);
});

test('an earlier day whose recipes all use expired food, nothing cached, or a broken copy each say so offline', async () => {
  serve().offline = true;
  remember();
  writeCachedRecipes(owner, answer('pantry', [{ ...cabbage, uses: [use('i1', '牛番茄', '2026-12-29')] }], '2026-12-29'), NOW.getTime());
  await renderToday({ userId: 'u1', startOffline: true });
  const state = section().querySelector('.recipe-state.is-offline')!;
  expect(state).toHaveTextContent('先前的推薦都用到已過期的食材連上網路後會重新推薦。');

  for (const copy of [undefined, { mode: 'expiring' }]) {
    cleanup();
    localStorage.clear();
    serve().offline = true;
    remember();
    if (copy) writeCachedRecipes(owner, copy, NOW.getTime());
    await renderToday({ userId: 'u1', startOffline: true });
    expect(section().querySelector('.recipe-state.is-offline')).toHaveTextContent('離線中，還沒有可以看的推薦連上網路後會自動載入。');
    expect(within(section()).queryByRole('button')).not.toBeInTheDocument();
  }
});

test('offline, nothing to cook only names the search to try once connected', async () => {
  serve().offline = true;
  remember();
  writeCachedRecipes(owner, answer('none', [], '2026-12-29'), NOW.getTime());
  await renderToday({ userId: 'u1', startOffline: true });
  expect(within(section()).getByText(/^離線中，顯示 今天 \d\d:\d\d 的推薦，只能瀏覽。$/)).toBeInTheDocument();
  expect(within(section()).getByText('連上網路後，可以用 Google 搜尋「牛番茄 食譜」。')).toHaveClass('recipe-note');
  expect(within(section()).queryByRole('link')).not.toBeInTheDocument();
});

test('offline without an account to cache for, coming back to the page has nothing to show', async () => {
  const server = serve();
  await renderToday();
  await goOffline(server);
  tab('採買');
  tab('今天');
  await settle();
  expect(within(section()).getByText('離線中，還沒有可以看的推薦')).toBeInTheDocument();
});

test('past midnight online, earlier recipes are filtered at once and today\'s are read once', async () => {
  vi.setSystemTime(new Date('2026-12-30T15:59:50Z'));
  const server = serve();
  server.recipes.home = answer('expiring', [soup, greens]);
  await renderToday();
  server.recipeAnswers = ['hold'];
  await tick(10_000);
  await settle();
  expect(recipeReads(server)).toBe(2);
  expect(within(section()).getByText('這是先前的推薦（12月30日 23:59 更新），已拿掉 1 道用到過期食材的菜。')).toBeInTheDocument();
  expect(section().querySelector('.recipe-lede')).toBeNull();
  expect(toggle('青江菜炒肉絲')).toHaveTextContent('青江菜（今天到期）');
  // Rendering again before the answer sends nothing more.
  open('青江菜炒肉絲');
  await settle();
  expect(recipeReads(server)).toBe(2);
  await act(async () => server.held[0].resolve(json(answer('pantry', [cabbage], '2026-12-31'))));
  await settle();
  expect(section().querySelector('.recipe-note')).toBeNull();
  expect(within(section()).getByText('用冰箱裡的食材')).toBeInTheDocument();
});

test('past midnight online with every recipe expired, placeholders wait for today\'s, and a failure says so', async () => {
  vi.setSystemTime(new Date('2026-12-30T15:59:50Z'));
  const server = serve();
  server.recipes.home = answer('expiring', [soup]);
  await renderToday();
  server.recipeAnswers = ['hold'];
  await tick(10_000);
  await settle();
  expect(section().querySelector('[aria-busy]')).not.toBeNull();
  await act(async () => server.held[0].resolve(json({}, 500)));
  await settle();
  expect(within(section()).getByRole('alert')).toHaveTextContent('暫時無法取得推薦');
});

test('past midnight offline, earlier recipes are filtered without a request', async () => {
  vi.setSystemTime(new Date('2026-12-30T15:59:50Z'));
  const server = serve();
  server.recipes.home = answer('expiring', [soup, greens]);
  await renderToday();
  await goOffline(server);
  await tick(10_000);
  await settle();
  expect(within(section()).getByText(/^這是先前的推薦（12月30日 23:59 更新），已拿掉 1 道用到過期食材的菜。離線中只能瀏覽。$/)).toBeInTheDocument();
  expect(server.calls.filter((call) => call.includes('/recipes/')).length).toBe(1);
});

test('another household starts over and never shows the answer meant for the one before', async () => {
  const server = serve();
  await renderToday();
  open('番茄炒蛋');
  server.recipeAnswers = ['hold', 'hold', 'hold'];
  server.shopping.home = [{ id: 'f1', name: '豬肉絲', completed: false, version: 1 }];
  await poll();
  act(() => switchHousehold('cottage'));
  await settle();
  expect(section().querySelector('[aria-busy]')).not.toBeNull();
  expect(screen.queryByRole('button', { name: /^番茄炒蛋/ })).not.toBeInTheDocument();
  await act(async () => server.held[0].resolve(json(answer('expiring', [omelette]))));
  await settle();
  expect(screen.queryByRole('button', { name: /^番茄炒蛋/ })).not.toBeInTheDocument();
  await act(async () => server.held.at(-1)!.resolve(json(server.recipes.cottage)));
  await settle();
  expect(toggle('高麗菜炒豬肉片')).toHaveAttribute('aria-expanded', 'false');
});

test('adding the ticked ingredients writes them, tells in a toast, reads again once and moves focus to the result', async () => {
  const server = serve();
  await renderToday();
  open('番茄炒蛋');
  const add = getRole('button', { name: '加入採買清單（2 項）' }, detailElement('tomato-egg'));
  add.focus();
  fireEvent.click(add);
  await settle();
  expect(posts(server).length).toBe(2);
  expect(document.querySelector('.toast')).toHaveTextContent('已把 2 項加入採買清單查看');
  const done = detail('tomato-egg').getByText('缺料都在採買清單了').closest('p')!;
  expect(done).toHaveClass('recipe-done');
  expect(done).toHaveFocus();
  expect(getRole('link', { name: '查看採買清單' }, done)).toHaveAttribute('href', '/shopping');
  expect(getRole('group', { name: '缺料' }, detailElement('tomato-egg'))).toBeInTheDocument();
  expect(recipeReads(server)).toBe(2);
  await poll();
  expect(recipeReads(server)).toBe(2);
});

test('adding some of a recipe\'s ingredients moves focus from the button left waiting to the box still unticked', async () => {
  const server = serve();
  await renderToday();
  open('番茄炒蛋');
  fireEvent.click(getRole('checkbox', { name: '青蔥' }, detailElement('tomato-egg')));
  const add = getRole('button', { name: '加入採買清單（1 項）' }, detailElement('tomato-egg'));
  add.focus();
  fireEvent.click(add);
  await settle();
  expect(server.shopping.home.map((item) => item.name)).toEqual(['雞蛋']);
  expect(getRole('button', { name: '加入採買清單' }, detailElement('tomato-egg'))).toBeDisabled();
  expect(getRole('checkbox', { name: '青蔥' }, detailElement('tomato-egg'))).toHaveFocus();
});

test('adding some of a recipe\'s ingredients brings focus lost with the disabled button back to the box still unticked', async () => {
  const server = serve();
  server.posts = ['hold'];
  await renderToday();
  open('番茄炒蛋');
  fireEvent.click(getRole('checkbox', { name: '青蔥' }, detailElement('tomato-egg')));
  const add = getRole('button', { name: '加入採買清單（1 項）' }, detailElement('tomato-egg'));
  add.focus();
  fireEvent.click(add);
  await settle();
  // A browser drops focus to the page when the focused button is disabled while it is written; jsdom keeps it there,
  // so focus is lost here the way jsdom loses it, with the focused element removed.
  const lost = document.body.appendChild(document.createElement('button'));
  lost.focus();
  lost.remove();
  expect(document.body).toHaveFocus();
  await act(async () => server.heldPosts[0]());
  await settle();
  expect(server.shopping.home.map((item) => item.name)).toEqual(['雞蛋']);
  expect(getRole('checkbox', { name: '青蔥' }, detailElement('tomato-egg'))).toHaveFocus();
});

test('adding some of a recipe\'s ingredients leaves focus that moved on while it was written', async () => {
  const server = serve();
  server.posts = ['hold'];
  await renderToday();
  open('番茄炒蛋');
  fireEvent.click(getRole('checkbox', { name: '青蔥' }, detailElement('tomato-egg')));
  const add = getRole('button', { name: '加入採買清單（1 項）' }, detailElement('tomato-egg'));
  add.focus();
  fireEvent.click(add);
  await settle();
  toggle('青江菜炒肉絲').focus();
  await act(async () => server.heldPosts[0]());
  await settle();
  expect(getRole('button', { name: '加入採買清單' }, detailElement('tomato-egg'))).toBeDisabled();
  expect(toggle('青江菜炒肉絲')).toHaveFocus();
});

test('unticked ingredients are left out, and with none ticked the button waits', async () => {
  const server = serve();
  await renderToday();
  open('番茄炒蛋');
  const shown = detail('tomato-egg');
  fireEvent.click(getRole('checkbox', { name: '雞蛋' }, detailElement('tomato-egg')));
  expect(getRole('checkbox', { name: '雞蛋' }, detailElement('tomato-egg'))).not.toBeChecked();
  fireEvent.click(getRole('checkbox', { name: '青蔥' }, detailElement('tomato-egg')));
  expect(getRole('button', { name: '加入採買清單' }, detailElement('tomato-egg'))).toBeDisabled();
  fireEvent.click(getRole('checkbox', { name: '雞蛋' }, detailElement('tomato-egg')));
  fireEvent.click(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('tomato-egg')));
  await settle();
  expect(server.shopping.home.map((item) => item.name)).toEqual(['雞蛋']);
  // The same ingredient in another recipe is on the list now too.
  open('青江菜炒肉絲');
  expect(shown.getByText('雞蛋').closest('li')).toHaveTextContent('雞蛋已在採買清單');
});

test('items already listed under a matched or the same name are not added again; bought ones do not count', async () => {
  const server = serve();
  server.shopping.home = [{ id: 's2', name: '蔥', completed: false, version: 1 }, { id: 's3', name: '梅花肉片', completed: true, version: 1 },
    { id: 's4', name: ' 雞蛋', completed: false, version: 1 }];
  server.recipes.home = answer('expiring', [{ ...greens, missing: [missing('pork', '梅花肉片', ['s3'])] },
    { ...omelette, missing: [missing('egg', '雞蛋'), missing('scallion', '青蔥', ['s2'])] }]);
  await renderToday();
  open('番茄炒蛋');
  expect(detail('tomato-egg').getByText('青蔥').closest('li')).toHaveTextContent('青蔥已在採買清單清單上是「蔥」');
  expect(detail('tomato-egg').getByText('雞蛋').closest('li')).toHaveTextContent(/^雞蛋已在採買清單$/);
  expect(getRole('group', { name: '缺料' }, detailElement('tomato-egg'))).toBeInTheDocument();
  expect(detail('tomato-egg').getByText('缺料都在採買清單了')).toBeInTheDocument();
  open('青江菜炒肉絲');
  expect(getRole('checkbox', { name: '梅花肉片' }, detailElement('greens-pork'))).toBeChecked();
});

test('while adding, every add button waits and this recipe\'s boxes are disabled', async () => {
  const server = serve();
  server.posts = ['hold'];
  await renderToday();
  open('番茄炒蛋');
  open('青江菜炒肉絲');
  fireEvent.click(getRole('button', { name: '加入採買清單（2 項）' }, detailElement('tomato-egg')));
  await settle();
  expect(getRole('button', { name: '加入中…' }, detailElement('tomato-egg'))).toBeDisabled();
  expect(getRole('checkbox', { name: '雞蛋' }, detailElement('tomato-egg'))).toBeDisabled();
  expect(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('greens-pork'))).toBeDisabled();
  expect(getRole('checkbox', { name: '梅花肉片' }, detailElement('greens-pork'))).toBeEnabled();
  // A family change meanwhile is read once the addition is over, not during it.
  server.inventory.home = [...fridge(), food('i9', '洋蔥', null)];
  await poll();
  expect(recipeReads(server)).toBe(1);
  await act(async () => server.heldPosts[0]());
  await settle();
  expect(recipeReads(server)).toBe(2);
  expect(document.querySelector('.toast')).toHaveTextContent('已把 2 項加入採買清單');
});

test('a partial failure tells what was added and offers the rest; pressing again clears the message', async () => {
  const server = serve();
  server.posts = [null, 500];
  await renderToday();
  open('番茄炒蛋');
  fireEvent.click(getRole('button', { name: '加入採買清單（2 項）' }, detailElement('tomato-egg')));
  await settle();
  const alert = detail('tomato-egg').getByRole('alert');
  expect(alert).toHaveClass('recipe-feedback');
  expect(alert).toHaveTextContent('只加入了 1 項：雞蛋其餘沒有加入，請再試一次。');
  const rest = getRole('button', { name: '加入剩下 1 項' }, detailElement('tomato-egg'));
  expect(rest).toHaveFocus();
  fireEvent.click(rest);
  await settle();
  expect(detail('tomato-egg').queryByRole('alert')).not.toBeInTheDocument();
  expect(server.shopping.home.map((item) => item.name)).toEqual(['雞蛋', '青蔥']);
});

test('a recipe gone from a newer answer drops its message; back again, it offers a fresh addition', async () => {
  const server = serve();
  server.posts = [null, 500];
  await renderToday();
  open('番茄炒蛋');
  fireEvent.click(getRole('button', { name: '加入採買清單（2 項）' }, detailElement('tomato-egg')));
  await settle();
  expect(detail('tomato-egg').getByRole('alert')).toHaveTextContent('只加入了 1 項：雞蛋');
  server.recipes.home = answer('expiring', [soup, greens]);
  server.shopping.home = [...server.shopping.home, { id: 'f1', name: '豬肉絲', completed: false, version: 1 }];
  await poll();
  expect(screen.queryByRole('button', { name: /^番茄炒蛋/ })).not.toBeInTheDocument();
  server.recipes.home = answer('expiring', [soup, greens, omelette]);
  server.shopping.home = [...server.shopping.home, { id: 'f2', name: '鹽', completed: false, version: 1 }];
  await poll();
  open('番茄炒蛋');
  expect(detail('tomato-egg').queryByRole('alert')).not.toBeInTheDocument();
  expect(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('tomato-egg'))).toBeInTheDocument();
});

test.each([
  ['a server error', 500, '伺服器錯誤 500，請再試一次。'],
  ['a conflict', 409, '清單已被其他成員更新，請再試一次。'],
])('after %s nothing was added; closing the recipe clears the message', async (_case, status, text) => {
  const server = serve();
  server.posts = [status];
  await renderToday();
  open('青江菜炒肉絲');
  fireEvent.click(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('greens-pork')));
  await settle();
  expect(detail('greens-pork').getByRole('alert')).toHaveTextContent(`沒有加入採買清單${text}`);
  expect(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('greens-pork'))).toHaveFocus();
  if (status === 409) expect(screen.getByText('儲存衝突')).toBeInTheDocument();
  open('青江菜炒肉絲');
  open('青江菜炒肉絲');
  expect(detail('greens-pork').queryByRole('alert')).not.toBeInTheDocument();
});

test('a write the network dropped may have added part of it; the button is locked until connected', async () => {
  const server = serve();
  server.posts = ['network'];
  await renderToday();
  open('青江菜炒肉絲');
  fireEvent.click(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('greens-pork')));
  await settle();
  expect(detail('greens-pork').getByRole('alert')).toHaveTextContent('網路中斷，可能只加入了一部分連線後會重新整理採買清單，請再確認一次。');
  expectLocked(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('greens-pork')));
});

test('a write whose answer the network dropped after the server took it says only what the reconnect read', async () => {
  const server = serve();
  server.posts = ['network'];
  await renderToday();
  open('青江菜炒肉絲');
  fireEvent.click(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('greens-pork')));
  await settle();
  expect(detail('greens-pork').getByRole('alert')).toHaveTextContent('網路中斷，可能只加入了一部分');
  server.shopping.home = [{ id: 's9', name: '梅花肉片', completed: false }];
  await goOnline(server);
  expect(detail('greens-pork').getByText('缺料都在採買清單了')).toBeInTheDocument();
  expect(detail('greens-pork').queryByRole('alert')).not.toBeInTheDocument();
});

test('a write whose body was cut off while the app stays writable is confirmed before anything is sent again', async () => {
  const server = serve();
  server.posts = ['body'];
  await renderToday();
  open('青江菜炒肉絲');
  fireEvent.click(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('greens-pork')));
  await settle();
  expect(posts(server)).toHaveLength(1);
  expect(detail('greens-pork').queryByRole('alert')).not.toBeInTheDocument();
  expect(detail('greens-pork').getByText('缺料都在採買清單了')).toBeInTheDocument();
  expect(screen.getByText('已把 1 項加入採買清單')).toBeInTheDocument();
});

test('a write whose body was cut off and whose list cannot be read is held as unconfirmed', async () => {
  const server = serve();
  server.posts = ['body'];
  await renderToday();
  server.shoppingReadsFailing = 1;
  open('青江菜炒肉絲');
  fireEvent.click(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('greens-pork')));
  await settle();
  expect(detail('greens-pork').getByRole('alert')).toHaveTextContent('暫時無法確認是否已加入：梅花肉片');
  expect(detail('greens-pork').queryByRole('button', { name: /加入採買清單/ })).not.toBeInTheDocument();
  expect(posts(server)).toHaveLength(1);
});

test('an unconfirmed addition holds every recipe missing those names until a refresh of the list settles it', async () => {
  const server = serve();
  server.recipes.home = answer('expiring', [soup, omelette, eggSoup]);
  server.posts = [null, 500];
  await renderToday();
  // The read after the failed save and the one confirming it both fail.
  server.shoppingReadsFailing = 2;
  open('番茄炒蛋');
  open('青江菜蛋花湯');
  fireEvent.click(getRole('button', { name: '加入採買清單（2 項）' }, detailElement('tomato-egg')));
  await settle();
  const refresh = getRole('button', { name: '重新整理採買清單' }, detailElement('tomato-egg'));
  expect(refresh).toHaveFocus();
  expect(detail('tomato-egg').getByRole('alert')).toHaveClass('recipe-feedback', 'is-unknown');
  expect(detail('tomato-egg').getByRole('alert')).toHaveTextContent('暫時無法確認是否已加入：雞蛋、青蔥請重新整理採買清單，確認後再加入。');
  expect(detail('tomato-egg').getByText('雞蛋').closest('li')).toHaveClass('missing-listed', 'is-unknown');
  expect(getRole('group', { name: '缺料' }, detailElement('tomato-egg'))).toBeInTheDocument();
  // The other recipe shares "雞蛋": it waits too, and its other box cannot be sent.
  expect(detail('greens-egg-soup').getByText('待確認')).toHaveClass('status', 'unconfirmed');
  expect(getRole('checkbox', { name: '鴻喜菇' }, detailElement('greens-egg-soup'))).toBeDisabled();
  expect(detail('greens-egg-soup').getByRole('alert')).toHaveTextContent('暫時無法確認是否已加入：雞蛋');

  // Failing again says so.
  server.shoppingReadsFailing = 1;
  fireEvent.click(refresh);
  await settle();
  expect(detail('tomato-egg').getByRole('alert')).toHaveTextContent('還是無法確認是否已加入：雞蛋、青蔥請稍後再重新整理採買清單。');
  expect(getRole('button', { name: '重新整理採買清單' }, detailElement('tomato-egg'))).toHaveFocus();

  // A refresh that reads the list settles every batch: only "雞蛋" made it.
  server.posts = ['hold'];
  fireEvent.click(getRole('button', { name: '重新整理採買清單' }, detailElement('greens-egg-soup')));
  expect(getRole('button', { name: '正在確認採買清單…' }, detailElement('greens-egg-soup'))).toBeDisabled();
  expect(getRole('button', { name: '重新整理採買清單' }, detailElement('tomato-egg'))).toBeDisabled();
  await settle();
  expect(detail('tomato-egg').getByRole('alert')).toHaveTextContent('只加入了 1 項：雞蛋');
  expect(getRole('checkbox', { name: '鴻喜菇' }, detailElement('greens-egg-soup'))).toBeEnabled();
  expect(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('greens-egg-soup'))).toBeInTheDocument();
});

test('while the failed save is being confirmed, the button says so', async () => {
  const server = serve();
  server.posts = [500];
  await renderToday();
  open('青江菜炒肉絲');
  // Holding the confirming read (the second from now): the read after the failed save answers first.
  server.recipeAnswers = [];
  let release!: () => void;
  const fetcher = vi.mocked(fetch);
  const original = fetcher.getMockImplementation()!;
  let shoppingReads = 0;
  fetcher.mockImplementation((path, init) => {
    if (String(path).endsWith('/shopping') && init?.method === 'GET' && ++shoppingReads === 2) {
      return new Promise((resolve) => { release = () => resolve(original(path, init)); });
    }
    return original(path, init);
  });
  fireEvent.click(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('greens-pork')));
  await settle();
  expect(getRole('button', { name: '正在確認採買清單…' }, detailElement('greens-pork'))).toBeDisabled();
  await act(async () => release());
  await settle();
  expect(detail('greens-pork').getByRole('alert')).toHaveTextContent('沒有加入採買清單伺服器錯誤 500，請再試一次。');
  expect(server.calls.filter((call) => call.endsWith('/shopping') && call.startsWith('GET')).length).toBeGreaterThan(1);
});

test.each([
  ['partly', ['hold', 500], '「番茄炒蛋」只加入了 1 項，回到「今天」可以加入其餘的'],
  ['not at all', [500, 500], '「番茄炒蛋」的缺料沒有加入，回到「今天」可以再試一次'],
] as const)('an addition that fails %s after its recipe was closed is told in a toast', async (_case, answers, message) => {
  const server = serve();
  server.posts = [...answers];
  await renderToday();
  open('番茄炒蛋');
  fireEvent.click(getRole('button', { name: '加入採買清單（2 項）' }, detailElement('tomato-egg')));
  open('番茄炒蛋');
  await settle();
  await act(async () => server.heldPosts.forEach((release) => release()));
  await settle();
  expect(toggle('番茄炒蛋')).toHaveAttribute('aria-expanded', 'false');
  expect(document.querySelector('.toast')).toHaveTextContent(message);
  // Opened again, the recipe holds no message of it.
  open('番茄炒蛋');
  expect(detail('tomato-egg').queryByRole('alert')).not.toBeInTheDocument();
});

test('an addition that fails after a refresh took its recipe away is told in a toast', async () => {
  const server = serve();
  server.posts = ['hold', 500];
  await renderToday();
  // The family changed the list: the recommendations are being read again when the addition starts.
  server.recipeAnswers = ['hold'];
  server.shopping.home = [{ id: 'f1', name: '豬肉絲', completed: false, version: 1 }];
  await poll();
  open('番茄炒蛋');
  fireEvent.click(getRole('button', { name: '加入採買清單（2 項）' }, detailElement('tomato-egg')));
  await settle();
  // That answer no longer has the recipe, and comes while the write is still on its way.
  await act(async () => server.held[0].resolve(json(answer('expiring', [soup, greens]))));
  await settle();
  expect(screen.queryByRole('button', { name: /^番茄炒蛋/ })).not.toBeInTheDocument();
  await act(async () => server.heldPosts[0]());
  await settle();
  expect(document.querySelector('.toast')).toHaveTextContent('「番茄炒蛋」只加入了 1 項，回到「今天」可以加入其餘的');
});

test('an addition finishing on another page is told in a toast, and the guard is still there when coming back', async () => {
  const server = serve();
  server.recipes.home = answer('expiring', [omelette]);
  server.posts = ['hold'];
  await renderToday();
  open('番茄炒蛋');
  fireEvent.click(getRole('button', { name: '加入採買清單（2 項）' }, detailElement('tomato-egg')));
  await settle();
  tab('採買');
  await act(async () => server.heldPosts[0]());
  await settle();
  expect(document.querySelector('.toast')).toHaveTextContent('已把 2 項加入採買清單');

  // Unconfirmed while away: the toast says where to settle it, and the recipe still waits on return.
  server.shopping.home = [];
  await poll();
  server.posts = [500];
  server.shoppingReadsFailing = 2;
  tab('今天');
  await settle();
  open('番茄炒蛋');
  fireEvent.click(getRole('button', { name: '加入採買清單（2 項）' }, detailElement('tomato-egg')));
  tab('採買');
  await settle();
  expect(document.querySelector('.toast')).toHaveTextContent('無法確認「番茄炒蛋」的缺料是否已加入，請回到「今天」重新整理採買清單');
  tab('今天');
  await settle();
  expect(toggle('番茄炒蛋')).toHaveAttribute('aria-expanded', 'false');
  open('番茄炒蛋');
  expect(getRole('button', { name: '重新整理採買清單' }, detailElement('tomato-egg'))).toBeInTheDocument();
  expect(posts(server)).toHaveLength(3);
});

test('a recipe gone from a newer answer closes, and focus inside it moves to the heading', async () => {
  const server = serve();
  await renderToday();
  open('番茄炒蛋');
  open('番茄豆腐湯');
  toggle('番茄炒蛋').focus();
  server.recipes.home = answer('expiring', [soup, greens]);
  server.shopping.home = [{ id: 'f1', name: '豬肉絲', completed: false, version: 1 }];
  await poll();
  expect(getRole('heading', { level: 2, name: '今晚吃什麼' })).toHaveFocus();
  expect(toggle('番茄豆腐湯')).toHaveAttribute('aria-expanded', 'true');

  // Focus elsewhere stays there; a recipe coming back starts closed.
  toggle('番茄豆腐湯').focus();
  server.recipes.home = answer('expiring', [soup]);
  server.shopping.home = [...server.shopping.home, { id: 'f2', name: '鹽', completed: false, version: 1 }];
  await poll();
  expect(toggle('番茄豆腐湯')).toHaveFocus();
  server.recipes.home = answer('expiring', [soup, omelette]);
  server.shopping.home = [...server.shopping.home, { id: 'f3', name: '糖', completed: false, version: 1 }];
  await poll();
  expect(toggle('番茄炒蛋')).toHaveAttribute('aria-expanded', 'false');
});

test('a button replaced by "缺料都在採買清單了" hands its focus over; focus elsewhere stays', async () => {
  const server = serve();
  await renderToday();
  open('青江菜炒肉絲');
  open('番茄炒蛋');
  getRole('button', { name: '加入採買清單（1 項）' }, detailElement('greens-pork')).focus();
  server.shopping.home = [{ id: 'f1', name: '豬肉絲', completed: false, version: 1 }, { id: 'f2', name: '蔥', completed: false, version: 1 }];
  server.recipes.home = answer('expiring', [soup, { ...greens, missing: [missing('pork', '梅花肉片', ['f1'])] },
    { ...omelette, missing: [missing('egg', '雞蛋'), missing('scallion', '青蔥', ['f2'])] }]);
  await poll();
  expect(detail('greens-pork').getByText('缺料都在採買清單了').closest('p')).toHaveFocus();

  toggle('番茄炒蛋').focus();
  server.shopping.home = [...server.shopping.home, { id: 'f3', name: '雞蛋', completed: false, version: 1 }];
  await poll();
  expect(detail('tomato-egg').getByText('缺料都在採買清單了')).toBeInTheDocument();
  expect(toggle('番茄炒蛋')).toHaveFocus();
});

test('lists the household refuses take its cached recommendations with them', async () => {
  const server = serve();
  remember(false);
  await renderToday({ userId: 'u1' });
  expect(readCachedRecipes(owner)).not.toBeNull();
  server.inventoryStatus = 403;
  await poll();
  expect(screen.getByRole('alert')).toHaveTextContent('無法載入清單');
  expect(readCachedRecipes(owner)).toBeNull();
});

test('an empty fridge keeps its own page and asks for no recommendations', async () => {
  const server = serve();
  server.inventory.home = [food('a', '鮮奶', null, { status: 'consumed' })];
  await renderToday();
  expect(getRole('heading', { name: '冰箱還是空的' })).toBeInTheDocument();
  expect(recipeReads(server)).toBe(0);
});

test('a refresh finding the whole batch on the list counts as added; one finding none of it says so', async () => {
  const server = serve();
  server.posts = ['lost', 500];
  await renderToday();
  server.shoppingReadsFailing = 4;
  open('番茄炒蛋');
  open('青江菜炒肉絲');
  fireEvent.click(getRole('checkbox', { name: '青蔥' }, detailElement('tomato-egg')));
  fireEvent.click(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('tomato-egg')));
  await settle();
  // A recipe sharing none of those names can still add: its batch is left unconfirmed too.
  fireEvent.click(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('greens-pork')));
  await settle();
  expect(posts(server)).toHaveLength(2);
  expect(detail('tomato-egg').getByRole('alert')).toHaveTextContent('暫時無法確認是否已加入：雞蛋');
  expect(detail('greens-pork').getByRole('alert')).toHaveTextContent('暫時無法確認是否已加入：梅花肉片');

  // Offline, the refresh is locked. Reconnecting reads the lists, which settles nothing: "雞蛋" now shows as listed,
  // while "梅花肉片" still waits.
  await goOffline(server);
  const refresh = getRole('button', { name: '重新整理採買清單' }, detailElement('greens-pork'));
  expectLocked(refresh);
  fireEvent.click(refresh);
  await goOnline(server);
  expect(detail('tomato-egg').getByText('雞蛋').closest('li')).toHaveTextContent('雞蛋已在採買清單');
  expect(getRole('button', { name: '重新整理採買清單' }, detailElement('greens-pork'))).toBeEnabled();

  // Pressed (and so focused) here, the refresh brings focus back to this recipe's action, not the other one's.
  const pressed = getRole('button', { name: '重新整理採買清單' }, detailElement('greens-pork'));
  pressed.focus();
  fireEvent.click(pressed);
  await settle();
  expect(document.querySelector('.toast')).toHaveTextContent('已把 1 項加入採買清單');
  expect(detail('greens-pork').getByRole('alert')).toHaveTextContent('沒有加入採買清單重新整理後確認一項都沒有加入，請再試一次。');
  expect(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('greens-pork'))).toHaveFocus();
}, 10_000);

test('cached recommendations from an earlier day that still hold say only when they are from', async () => {
  serve().offline = true;
  remember();
  writeCachedRecipes(owner, answer('expiring', [cabbage], '2026-12-29'), Date.parse('2026-12-29T12:15:00Z'));
  await renderToday({ userId: 'u1', startOffline: true });
  expect(within(section()).getByText('這是先前的推薦（12月29日 20:15 更新）。離線中只能瀏覽。')).toBeInTheDocument();
});

test.each([
  ['missing ingredients', [food('a', '雞蛋', null), food('b', '菠菜', null)], '鹽食用油'],
  ['nothing missing', [food('a', '雞蛋', null), food('b', '菠菜', null), food('c', '鹽', null), food('d', '食用油', null)], '無'],
])('phase one keeps its fixed recipe with %s, its offline lock and its failed save', async (_case, foods, shown) => {
  let saves = 0;
  let offline = false;
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    if (offline) throw new TypeError('Failed to fetch');
    if (init?.method === 'PUT') {
      saves++;
      return json({}, 500);
    }
    return json(path === '/api/inventory' ? foods : []);
  });
  vi.stubGlobal('fetch', fetcher);
  function Legacy() {
    return <Shell lists={useLists({ code: 'family' })} householdName="家" unset={null} household={null} />;
  }
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: <Legacy /> }], { initialEntries: ['/today'] })} />);
  await settle();
  expect(getRole('heading', { name: '快手蔬菜烘蛋' })).toBeInTheDocument();
  expect(screen.getByText('缺少材料').nextSibling).toHaveTextContent(shown);
  expect(fetcher.mock.calls.some(([path]) => path.includes('recipes'))).toBe(false);
  if (shown === '無') return;
  offline = true;
  act(() => { window.dispatchEvent(new Event('offline')); });
  fireEvent.click(getRole('button', { name: '加入採買清單' }));
  await settle();
  expect(saves).toBe(0);
  offline = false;
  act(() => { window.dispatchEvent(new Event('online')); });
  await settle();
  fireEvent.click(getRole('button', { name: '加入採買清單' }));
  await settle();
  expect(saves).toBe(1);
  expect(document.querySelector('.toast')).not.toHaveTextContent('已把');
});

test('a matched shopping item renamed since no longer covers the ingredient, while the new read waits or after it fails', async () => {
  const server = serve();
  server.shopping.home = [{ id: 's3', name: '豬肉絲', completed: false, version: 1 }];
  server.recipes.home = answer('expiring', [soup, { ...greens, missing: [missing('pork', '梅花肉片', ['s3'])] }, omelette]);
  await renderToday();
  open('青江菜炒肉絲');
  expect(detail('greens-pork').getByText('梅花肉片').closest('li')).toHaveTextContent('梅花肉片已在採買清單清單上是「豬肉絲」');

  // Renamed to milk by the family: the answer still names s3, but it was worked out while s3 was "豬肉絲".
  server.shopping.home = [{ id: 's3', name: '牛奶', completed: false, version: 2 }];
  server.recipeAnswers = ['hold'];
  await poll();
  expect(section().querySelector('[aria-busy]')).toBeNull();
  expect(getRole('checkbox', { name: '梅花肉片' }, detailElement('greens-pork'))).toBeChecked();
  await act(async () => server.held[0].resolve(json({}, 500)));
  await settle();
  expect(within(section()).getByText('推薦沒有更新到最新。')).toBeInTheDocument();
  expect(getRole('checkbox', { name: '梅花肉片' }, detailElement('greens-pork'))).toBeChecked();

  // Adding it is not held back by the renamed item either.
  fireEvent.click(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('greens-pork')));
  await settle();
  expect(posts(server)).toHaveLength(1);
  expect(server.shopping.home.map((item) => item.name)).toEqual(['牛奶', '梅花肉片']);
});

test('cached recommendations keep the shopping names they were worked out with', async () => {
  const server = serve();
  remember(false);
  server.shopping.home = [{ id: 's3', name: '豬肉絲 ', completed: false, version: 1 }];
  server.recipes.home = answer('expiring', [{ ...greens, missing: [missing('pork', '梅花肉片', ['s3'])] }]);
  await renderToday({ userId: 'u1' });
  expect(readCachedRecipes(owner)?.data).toEqual({ ...server.recipes.home as object, basis: { s3: '豬肉絲' } });
});

test.each([
  ['with the names they were worked out with, a matched item still counts', { s3: '豬肉絲' }, true],
  ['without them (an older copy), only a same-named item counts', undefined, false],
])('opened offline, cached recommendations %s', async (_case, basis, listed) => {
  serve().offline = true;
  remember();
  writeCachedList(owner, 'shopping', [{ id: 's3', name: '豬肉絲', completed: false }], NOW.getTime());
  writeCachedRecipes(owner, { ...answer('expiring', [{ ...greens, missing: [missing('pork', '梅花肉片', ['s3'])] }]), basis }, NOW.getTime());
  await renderToday({ userId: 'u1', startOffline: true });
  open('青江菜炒肉絲');
  const row = detail('greens-pork').getByText('梅花肉片').closest('li')!;
  if (listed) expect(row).toHaveTextContent('梅花肉片已在採買清單清單上是「豬肉絲」');
  else expect(getRole('checkbox', { name: '梅花肉片' }, row)).toBeInTheDocument();
});

test('lists that fail to load for a while keep the cached recommendations; refused, they go', async () => {
  const server = serve();
  remember(false);
  writeCachedRecipes(owner, server.recipes.home, NOW.getTime());
  server.inventoryStatus = 500;
  await renderToday({ userId: 'u1' });
  expect(screen.getByRole('alert')).toHaveTextContent('無法載入清單');
  expect(readCachedRecipes(owner)).toEqual({ data: server.recipes.home, fetchedAt: NOW.getTime() });

  server.inventoryStatus = 403;
  fireEvent.click(getRole('button', { name: '重試' }));
  await settle();
  expect(readCachedRecipes(owner)).toBeNull();
});

test('an addition finishing after focus moved on leaves focus where it is', async () => {
  const server = serve();
  server.posts = ['hold'];
  await renderToday();
  open('青江菜炒肉絲');
  const add = getRole('button', { name: '加入採買清單（1 項）' }, detailElement('greens-pork'));
  add.focus();
  fireEvent.click(add);
  await settle();
  // The keyboard user moved on to another recipe while it was being written.
  toggle('番茄炒蛋').focus();
  await act(async () => server.heldPosts[0]());
  await settle();
  expect(detail('greens-pork').getByText('缺料都在採買清單了')).toBeInTheDocument();
  expect(toggle('番茄炒蛋')).toHaveFocus();
});

test.each([
  ['the inventory page', '庫存'],
  ['the shopping page', '採買'],
])('a list refused while on %s still takes the cached recommendations with it', async (_case, name) => {
  const server = serve();
  remember(false);
  await renderToday({ userId: 'u1' });
  expect(readCachedRecipes(owner)).not.toBeNull();
  tab(name);
  await settle();
  expect(screen.queryByRole('region', { name: '今晚吃什麼' })).not.toBeInTheDocument();
  server.inventoryStatus = 403;
  await poll();
  expect(readCachedRecipes(owner)).toBeNull();
});

test('a list that merely fails to load on another page keeps the cached recommendations', async () => {
  const server = serve();
  remember(false);
  await renderToday({ userId: 'u1' });
  tab('庫存');
  await settle();
  server.inventoryStatus = 500;
  await poll();
  expect(readCachedRecipes(owner)).not.toBeNull();
});

test('a recipe gone from a background refresh takes no focus when nothing in it was focused', async () => {
  const server = serve();
  await renderToday();
  // Opened by pointer: the press does not leave focus on the toggle.
  open('番茄炒蛋');
  expect(document.body).toHaveFocus();
  server.recipes.home = answer('expiring', [soup, greens]);
  server.shopping.home = [{ id: 'f1', name: '豬肉絲', completed: false, version: 1 }];
  await poll();
  expect(screen.queryByRole('button', { name: /^番茄炒蛋/ })).not.toBeInTheDocument();
  expect(document.body).toHaveFocus();

  // Focused once, then left for the page (a press on its background): gone, it takes no focus either.
  toggle('青江菜炒肉絲').focus();
  act(() => toggle('青江菜炒肉絲').blur());
  server.recipes.home = answer('expiring', [soup]);
  server.shopping.home = [...server.shopping.home, { id: 'f2', name: '鹽', completed: false, version: 1 }];
  await poll();
  expect(screen.queryByRole('button', { name: /^青江菜炒肉絲/ })).not.toBeInTheDocument();
  expect(document.body).toHaveFocus();
});

test('focus lost with a control removed inside a recipe is not taken back when the recipe goes later', async () => {
  const server = serve();
  await renderToday();
  open('青江菜炒肉絲');
  getRole('checkbox', { name: '梅花肉片' }, detailElement('greens-pork')).focus();
  // The family listed it: the box goes, and focus with it.
  server.shopping.home = [{ id: 'f1', name: '梅花肉片', completed: false, version: 1 }];
  await poll();
  expect(detail('greens-pork').getByText('梅花肉片').closest('li')).toHaveTextContent('梅花肉片已在採買清單');
  expect(document.body).toHaveFocus();
  server.recipes.home = answer('expiring', [soup, omelette]);
  server.shopping.home = [...server.shopping.home, { id: 'f2', name: '鹽', completed: false, version: 1 }];
  await poll();
  expect(screen.queryByRole('button', { name: /^青江菜炒肉絲/ })).not.toBeInTheDocument();
  expect(document.body).toHaveFocus();
});

test('an action replaced by a background refresh takes no focus when it did not hold it', async () => {
  const server = serve();
  await renderToday();
  open('青江菜炒肉絲');
  open('番茄炒蛋');
  expect(document.body).toHaveFocus();
  server.shopping.home = [{ id: 'f1', name: '梅花肉片', completed: false, version: 1 }];
  await poll();
  expect(detail('greens-pork').getByText('缺料都在採買清單了')).toBeInTheDocument();
  expect(document.body).toHaveFocus();

  // Focused once, then left for the page: replaced, it takes no focus either.
  const add = getRole('button', { name: '加入採買清單（2 項）' }, detailElement('tomato-egg'));
  add.focus();
  act(() => add.blur());
  server.shopping.home = [...server.shopping.home, { id: 'f2', name: '雞蛋', completed: false, version: 1 }, { id: 'f3', name: '青蔥', completed: false, version: 1 }];
  await poll();
  expect(detail('tomato-egg').getByText('缺料都在採買清單了')).toBeInTheDocument();
  expect(document.body).toHaveFocus();

  // Holding focus, the action hands it over when replaced back.
  const done = detail('tomato-egg').getByText('缺料都在採買清單了').closest('p')!;
  done.focus();
  server.shopping.home = server.shopping.home.filter((item) => item.name !== '雞蛋');
  await poll();
  expect(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('tomato-egg'))).toHaveFocus();
});

test('a list write refused just before the network drops still takes the cached recommendations with it', async () => {
  const server = serve();
  remember(false);
  await renderToday({ userId: 'u1' });
  expect(readCachedRecipes(owner)).not.toBeNull();
  server.posts = ['cut'];
  open('青江菜炒肉絲');
  fireEvent.click(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('greens-pork')));
  await settle();
  // The reload after the refusal never reached the server.
  expect(server.calls.at(-1)).toMatch(/^GET .*\/shopping/);
  expect(readCachedRecipes(owner)).toBeNull();
});

test.each([false, true])('a list write refused before the network drops leaves nothing of the recommendations on screen (one in flight: %s)', async (inFlight) => {
  const server = serve();
  remember(false);
  await renderToday({ userId: 'u1' });
  expect(toggle('番茄炒蛋')).toBeInTheDocument();
  if (inFlight) {
    // The family changed the list: the recommendations are being read again when the write is refused.
    server.recipeAnswers = ['hold'];
    server.shopping.home = [{ id: 'f1', name: '豬肉絲', completed: false, version: 1 }];
    await poll();
    expect(server.held).toHaveLength(1);
  }
  server.posts = ['cut'];
  open('青江菜炒肉絲');
  fireEvent.click(getRole('button', { name: '加入採買清單（1 項）' }, detailElement('greens-pork')));
  await settle();
  await goOffline(server);
  expect(screen.queryByRole('button', { name: /^番茄炒蛋/ })).not.toBeInTheDocument();
  expect(within(section()).getByText('離線中，還沒有可以看的推薦')).toBeInTheDocument();
  if (inFlight) {
    // The answer to the request sent before the refusal arrives late: it is neither shown nor cached.
    await act(async () => server.held[0].resolve(json(server.recipes.home)));
    await settle();
    expect(screen.queryByRole('button', { name: /^番茄炒蛋/ })).not.toBeInTheDocument();
  }
  expect(readCachedRecipes(owner)).toBeNull();
});

test('a transfer refused for the household takes the cached recommendations with it', async () => {
  const server = serve();
  remember(false);
  server.shopping.home = [{ id: 'b1', name: '鮮奶', completed: true, version: 1 }];
  await renderToday({ userId: 'u1' });
  expect(readCachedRecipes(owner)).not.toBeNull();
  tab('採買');
  await settle();
  fireEvent.click(getRole('button', { name: /轉入庫存（/ }));
  await settle();
  server.convertStatus = 403;
  fireEvent.click(document.getElementById('transfer-submit')!);
  await settle();
  expect(screen.getByText('你已經不是這個家庭的成員')).toBeInTheDocument();
  expect(readCachedRecipes(owner)).toBeNull();
  // Offline before the lists are read again: nothing of the recommendations is shown.
  fireEvent.click(getRole('button', { name: '關閉' }, screen.getByRole('alert')));
  await settle();
  await goOffline(server);
  tab('今天');
  await settle();
  expect(within(section()).getByText('離線中，還沒有可以看的推薦')).toBeInTheDocument();
});

test('a transfer refused after switching households takes only its own household\'s recommendations', async () => {
  const server = serve();
  remember(false);
  server.shopping.home = [{ id: 'b1', name: '鮮奶', completed: true, version: 1 }];
  await renderToday({ userId: 'u1' });
  tab('採買');
  await settle();
  fireEvent.click(getRole('button', { name: /轉入庫存（/ }));
  await settle();
  server.convertStatus = 'hold';
  fireEvent.click(document.getElementById('transfer-submit')!);
  await settle();
  act(() => switchHousehold('cottage'));
  await settle();
  tab('今天');
  await settle();
  expect(toggle('高麗菜炒豬肉片')).toBeInTheDocument();
  await act(async () => server.heldConverts[0](403));
  await settle();
  expect(readCachedRecipes(owner)).toBeNull();
  // The household open now was not refused: its recommendations stay.
  expect(toggle('高麗菜炒豬肉片')).toBeInTheDocument();
});

test('past midnight, an answer that comes back still dated yesterday with every recipe expired can be tried again', async () => {
  vi.setSystemTime(new Date('2026-12-30T15:59:50Z'));
  const server = serve();
  server.recipes.home = answer('expiring', [soup]);
  await renderToday();
  // The server's clock is still a little behind midnight.
  server.recipeAnswers = [answer('expiring', [soup], TODAY)];
  await tick(10_000);
  await settle();
  expect(recipeReads(server)).toBe(2);
  expect(section().querySelector('[aria-busy]')).toBeNull();
  expect(within(section()).getByRole('alert')).toHaveTextContent('暫時無法取得推薦');
  server.recipes.home = answer('pantry', [cabbage], '2026-12-31');
  fireEvent.click(getRole('button', { name: '重試' }, section()));
  await settle();
  expect(recipeReads(server)).toBe(3);
  expect(within(section()).getByText('用冰箱裡的食材')).toBeInTheDocument();
});
