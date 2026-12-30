// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { addDays } from './expiryDates';
import { localDate } from './food';
import type { FoodItem } from './inventoryApi';
import { Shell, useLists } from './Shell';
import type { ShoppingItem } from './shoppingApi';
import styles from './styles.css?raw';

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const today = localDate();
const bought = (id: string, name: string, version: number | undefined = 1): ShoppingItem => ({ id, name, completed: true, version });
type Handler = (body: { names?: string[]; items?: ConvertBody[] }, signal?: AbortSignal | null) => Response | Promise<Response>;
type ConvertBody = { shoppingItemId: string; shoppingItemVersion: number; name: string; location: string; category: string; expiresAt: string | null; quantity: number; unit: string };

/** What #58 answers for the names used here. */
const table: Record<string, { location: string; category: string; days: number | null; source: string }> = {
  鮮奶: { location: 'fridge', category: 'dairy', days: 7, source: 'history' },
  土雞蛋: { location: 'fridge', category: 'protein', days: null, source: 'history' },
  冷凍水餃: { location: 'freezer', category: 'staple', days: 60, source: 'preset' },
};
const suggestionFor = (name: string) => {
  const hit = table[name];
  return hit ? { name, location: hit.location, category: hit.category, shelfLifeDays: hit.days, expiresAt: hit.days === null ? null : addDays(today, hit.days), source: hit.source }
    : { name, location: 'fridge', category: 'other', shelfLifeDays: null, expiresAt: null, source: 'none' };
};

/** A fake #58 server for two households; each list is read as it is at that moment. */
function serve(shopping: ShoppingItem[], inventory: FoodItem[] = []) {
  const server = {
    shopping, inventory, other: [bought('o1', '王家的米')] as ShoppingItem[],
    suggest: null as Handler | null, convert: null as Handler | null, shoppingGet: null as (() => Response | Promise<Response>) | null,
    suggestCalls: [] as { names: string[]; baseDate: string }[], convertCalls: [] as ConvertBody[][],
  };
  /** What #58 does: every version must still match a bought item, then all move at once. */
  function commit(items: ConvertBody[]) {
    const stale = items.filter((item) => !server.shopping.some((entry) => entry.id === item.shoppingItemId && entry.completed && entry.version === item.shoppingItemVersion));
    if (stale.length) return json({ shoppingItemIds: stale.map((item) => item.shoppingItemId) }, 409);
    const created = items.map((item, index) => ({ id: `food-${server.inventory.length + index}`, name: item.name, quantity: item.quantity, unit: item.unit,
      location: item.location, category: item.category, status: 'active', createdAt: 'now', version: 1, ...(item.expiresAt ? { expiresAt: item.expiresAt } : {}) }));
    server.inventory = [...server.inventory, ...created as FoodItem[]];
    server.shopping = server.shopping.filter((entry) => !items.some((item) => item.shoppingItemId === entry.id));
    return json({ createdInventoryItems: created, deletedShoppingItemIds: items.map((item) => item.shoppingItemId) });
  }
  const fetcher = vi.fn(async (path: string, options: RequestInit = {}) => {
    const method = options.method ?? 'GET';
    const body = options.body ? JSON.parse(options.body as string) : undefined;
    const [, household, rest] = /^\/api\/households\/([^/]+)\/(.*)$/.exec(path)!;
    if (rest === 'inventory' && method === 'GET') return json(household === 'home' ? server.inventory : []);
    if (rest === 'shopping' && method === 'GET') {
      if (household !== 'home') return json(server.other);
      return server.shoppingGet ? server.shoppingGet() : json(server.shopping);
    }
    if (rest === 'inventory/suggestions') {
      server.suggestCalls.push(body);
      return server.suggest ? server.suggest(body, options.signal) : json(body.names.map(suggestionFor));
    }
    if (rest === 'shopping/convert-to-inventory') {
      server.convertCalls.push(body.items);
      return server.convert ? server.convert(body, options.signal) : commit(body.items);
    }
    if (rest.startsWith('shopping/item') && method === 'PUT') {
      const id = new URL(path, 'http://x').searchParams.get('id');
      const entry = server.shopping.find((item) => item.id === id)!;
      const saved = { ...entry, ...body, version: entry.version! + 1 };
      server.shopping = server.shopping.map((item) => item.id === id ? saved : item);
      return json(saved);
    }
    throw new Error(`${method} ${path}`);
  });
  vi.stubGlobal('fetch', fetcher);
  return { server, fetcher, commit };
}

let switchHousehold: (id: string) => void;
function Lists() {
  const [id, setId] = useState('home');
  switchHousehold = setId;
  const lists = useLists({ householdId: id, code: '' });
  return <Shell lists={lists} householdName={id === 'home' ? '林家的冰箱' : '王家'} unset={null} household={null} />;
}
function open(path = '/shopping') {
  const router = createMemoryRouter([{ path: '*', element: <Lists /> }], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}
const dock = () => screen.findByRole('button', { name: /轉入庫存（|轉入前 50 件/ });
const sheet = () => screen.getByRole('dialog', { name: '確認轉入庫存' });
const submitButton = () => document.getElementById('transfer-submit') as HTMLButtonElement;
/**
 * Opens the panel and waits until its suggestions are in. It starts nearly every test while the page is still loading,
 * so it waits on the entry's text rather than on `dock()`, whose role query would run (see `checkboxes`) after each of
 * those renders.
 */
async function openTransfer() {
  fireEvent.click((await screen.findByText(/^(將已買項目轉入庫存（|轉入前 50 件)/)).closest('button')!);
  await waitFor(() => expect(document.getElementById('transfer-body')).toHaveAttribute('aria-busy', 'false'));
  return document.getElementById('transfer-body')!.closest('dialog')!;
}
/**
 * Every DOM change drops jsdom's computed styles, and a role query with a name needs them again for each candidate and
 * everything inside it: 0.1–0.25 s per query once this panel holds four cards (33 buttons), several times that on a
 * loaded CI machine. Cards, and controls a long scenario only presses or inspects, are therefore found by their label or text;
 * what a test claims about roles is still asserted with role queries.
 */
const checkboxes = (name: string) => [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
  .filter((input) => input.getAttribute('aria-label') === `轉入 ${name}`);
const checkbox = (name: string) => {
  const found = checkboxes(name);
  expect(found).toHaveLength(1);
  return found[0];
};
const card = (name: string) => checkbox(name).closest('li')!;
const button = (text: string, container: HTMLElement = document.body) => within(container).getByText(text, { selector: 'button' });
const settle = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

test('checking items off never opens anything; the entry counts the bought items and prefills a card for each', async () => {
  const { server } = serve([{ id: 'todo', name: '蔥', completed: false, version: 1 }, bought('milk', '鮮奶'), bought('eggs', '土雞蛋'), bought('dump', '冷凍水餃'), bought('odd', '神秘果')]);
  open();
  expect(await dock()).toHaveAccessibleName('將已買項目轉入庫存（4 件）');
  expect(screen.getByText('會先帶入放哪裡、何時到期，確認後才入庫。')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('checkbox', { name: '蔥' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '將已買項目轉入庫存（5 件）' })).not.toBeDisabled());
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('checkbox', { name: '蔥' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '將已買項目轉入庫存（4 件）' })).not.toBeDisabled());

  server.suggest = async (body) => { await new Promise((resolve) => setTimeout(resolve, 20)); return json(body.names!.map(suggestionFor)); };
  fireEvent.click(await dock());
  const dialog = sheet();
  // The names are there at once; only the suggested fields wait.
  expect(document.getElementById('transfer-body')).toHaveAttribute('aria-busy', 'true');
  expect(within(dialog).getByRole('heading', { name: '確認轉入庫存' })).toHaveFocus();
  expect(dialog).toHaveAccessibleDescription('林家的冰箱 · 共 4 件已買');
  expect(screen.getByRole('checkbox', { name: '轉入 鮮奶' })).toBeDisabled();
  expect(screen.getByText('正在準備建議，品名已可先看…')).toBeInTheDocument();
  expect(submitButton()).toBeDisabled();
  await waitFor(() => expect(document.getElementById('transfer-body')).toHaveAttribute('aria-busy', 'false'));
  expect(server.suggestCalls).toEqual([{ names: ['鮮奶', '土雞蛋', '冷凍水餃', '神秘果'], baseDate: today }]);

  expect(within(card('鮮奶')).getByText('依上次紀錄')).toBeInTheDocument();
  expect(within(card('鮮奶')).getByRole('button', { name: '+7天' })).toHaveAttribute('aria-pressed', 'true');
  // History without a date: no date, and no warning frame.
  expect(card('土雞蛋')).not.toHaveClass('is-unknown');
  expect(within(card('土雞蛋')).getByText('還沒設定到期日')).toBeInTheDocument();
  expect(within(card('冷凍水餃')).getByText('系統建議')).toBeInTheDocument();
  expect(within(card('冷凍水餃')).getByRole('radio', { name: '冷凍' })).toBeChecked();
  for (const chip of within(card('冷凍水餃')).getAllByRole('button', { name: /天|不設效期/ })) expect(chip).toHaveAttribute('aria-pressed', 'false');
  expect(card('神秘果')).toHaveClass('is-unknown');
  expect(within(card('神秘果')).getByText('無法判斷，請補填或略過')).toBeInTheDocument();
  expect(within(card('神秘果')).getByRole('group', { name: /到期日/ })).toHaveAccessibleDescription(/點一個大概的天數/);
  expect(document.getElementById('transfer-count')).toHaveTextContent('已選 4／4 件');
  expect(document.getElementById('transfer-foot-msg')).toHaveTextContent('2 件還沒設到期日，也可以直接入庫，之後再補。');
  expect(submitButton()).toHaveTextContent('確認入庫（4 件）');
});

test('chips and the date field follow each other; an unknown card is handled once a date is chosen', async () => {
  serve([bought('odd', '神秘果')]);
  open();
  await openTransfer();
  const item = card('神秘果');
  const date = within(item).getByLabelText(/^到期日/, { selector: 'input' });
  fireEvent.click(within(item).getByRole('button', { name: '+3天' }));
  expect(date).toHaveValue(addDays(today, 3));
  expect(item).not.toHaveClass('is-unknown');
  expect(within(item).getByText('無法判斷，請補填或略過')).toBeInTheDocument();
  expect(within(item).queryByText(/點一個大概的天數/)).not.toBeInTheDocument();
  fireEvent.click(within(item).getByRole('button', { name: '+14天' }));
  expect(within(item).getByRole('button', { name: '+14天' })).toHaveAttribute('aria-pressed', 'true');
  expect(within(item).getByRole('button', { name: '+3天' })).toHaveAttribute('aria-pressed', 'false');
  fireEvent.change(date, { target: { value: addDays(today, 7) } });
  expect(within(item).getByRole('button', { name: '+7天' })).toHaveAttribute('aria-pressed', 'true');
  expect(within(item).getByText(/7 天後$/)).toBeInTheDocument();
  fireEvent.change(date, { target: { value: addDays(today, 5) } });
  for (const chip of within(item).getAllByRole('button', { name: /天|不設效期/ })) expect(chip).toHaveAttribute('aria-pressed', 'false');
  fireEvent.click(within(item).getByRole('button', { name: '不設效期' }));
  expect(date).toHaveValue('');
  expect(within(item).getByText('不設到期日')).toBeInTheDocument();
  expect(document.getElementById('transfer-foot-msg')).toHaveTextContent('');
  // Enter in the name field never sends the batch.
  const name = within(item).getByLabelText('品名');
  expect(fireEvent.keyDown(name, { key: 'Enter' })).toBe(false);
  // While an input method composes, Enter picks the candidate.
  expect(fireEvent.keyDown(name, { key: 'Enter', isComposing: true })).toBe(true);
  expect(fireEvent.keyDown(name, { key: 'Enter', keyCode: 229 })).toBe(true);
  expect(fireEvent.keyDown(name, { key: 'a' })).toBe(true);
});

test('unchecking every item folds the cards and explains why nothing can be sent', async () => {
  serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋')]);
  open();
  await openTransfer();
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 鮮奶' }));
  expect(document.getElementById('transfer-count')).toHaveTextContent('已選 1／2 件，1 件留在採買清單');
  expect(card('鮮奶')).toHaveClass('is-off');
  expect(within(card('鮮奶')).getByText('不轉入，留在採買清單')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '全選' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '全選' }));
  fireEvent.click(screen.getByRole('button', { name: '全部取消勾選' }));
  expect(submitButton()).toBeDisabled();
  expect(submitButton()).toHaveTextContent('確認入庫（0 件）');
  expect(screen.getByText('至少勾選 1 件才能入庫。沒勾選的會留在採買清單。')).toBeInTheDocument();
});

test('invalid rows are marked and focused instead of sending; fixes clear the marks as they are made', async () => {
  const { server } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋')]);
  open();
  await openTransfer();
  fireEvent.change(within(card('鮮奶')).getByLabelText('品名'), { target: { value: '  ' } });
  const eggs = card('土雞蛋');
  fireEvent.click(within(eggs).getByRole('button', { name: /數量與分類/ }));
  fireEvent.change(within(eggs).getByLabelText(/^數量與單位/), { target: { value: '0' } });
  fireEvent.click(within(eggs).getByRole('button', { name: /數量與分類/ }));
  fireEvent.click(submitButton());
  expect(server.convertCalls).toHaveLength(0);
  const nameField = screen.getByRole('checkbox', { name: '轉入 鮮奶' }).closest('li')!.querySelector('input.field')!;
  expect(nameField).toHaveFocus();
  expect(nameField).toHaveAccessibleDescription('請輸入品名');
  expect(screen.getByRole('alert')).toHaveTextContent('有 2 件需要修正，已標在清單上。');
  // The quantity error opens "數量與分類" by itself.
  expect(within(eggs).getByRole('button', { name: /數量與分類/ })).toHaveAttribute('aria-expanded', 'true');
  expect(within(eggs).getByText('數量要大於 0')).toBeInTheDocument();
  expect(eggs).toHaveClass('is-invalid');
  fireEvent.click(within(eggs).getByRole('button', { name: '增加 土雞蛋 的數量' }));
  expect(within(eggs).queryByText('數量要大於 0')).not.toBeInTheDocument();
  fireEvent.change(nameField, { target: { value: '全脂鮮奶' } });
  expect(screen.queryByText(/需要修正/)).not.toBeInTheDocument();
});

test('one press sends once; the panel freezes, then the batch moves, a toast tells and focus goes back to the entry', async () => {
  const { server } = serve([bought('milk', '鮮奶', 4), bought('eggs', '土雞蛋'), bought('left', '蔥')], [{ id: 'old', name: '舊的', quantity: 1, unit: '份', location: 'fridge', category: 'other', expiresAt: null, createdAt: '', status: 'active', version: 1 }]);
  let answer!: () => void;
  server.convert = (body) => new Promise((resolve) => { answer = () => resolve(commitNow(body.items!)); });
  const commitNow = (items: ConvertBody[]) => {
    server.convert = null;
    const created = items.map((item, index) => ({ id: `food-${index}`, name: item.name, quantity: item.quantity, unit: item.unit, location: item.location,
      category: item.category, status: 'active', createdAt: 'now', version: 1, expiresAt: item.expiresAt }));
    server.inventory = [...server.inventory, ...created as FoodItem[]];
    server.shopping = server.shopping.filter((entry) => !items.some((item) => item.shoppingItemId === entry.id));
    return json({ createdInventoryItems: created, deletedShoppingItemIds: items.map((item) => item.shoppingItemId) });
  };
  open();
  await openTransfer();
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 蔥' }));
  const milk = card('鮮奶');
  fireEvent.click(within(milk).getByRole('button', { name: /數量與分類/ }));
  fireEvent.click(within(milk).getByRole('button', { name: '增加 鮮奶 的數量' }));
  fireEvent.click(within(milk).getByRole('button', { name: '減少 鮮奶 的數量' }));
  fireEvent.click(within(milk).getByRole('button', { name: '增加 鮮奶 的數量' }));
  fireEvent.change(within(milk).getByLabelText(/^單位/), { target: { value: '瓶' } });
  fireEvent.change(within(milk).getByLabelText(/^分類/), { target: { value: 'other' } });
  fireEvent.click(within(milk).getByRole('radio', { name: '常溫' }));
  expect(within(milk).getByRole('button', { name: /數量與分類/ })).toHaveTextContent('2 瓶 · 其他');
  const button = submitButton();
  button.focus();
  fireEvent.click(button);
  fireEvent.click(button);
  fireEvent.click(button);
  await settle();
  expect(server.convertCalls).toHaveLength(1);
  expect(server.convertCalls[0]).toEqual([
    // Put somewhere the suggestion did not say: its date (never chosen here) goes with it.
    { shoppingItemId: 'milk', shoppingItemVersion: 4, name: '鮮奶', location: 'pantry', category: 'other', expiresAt: null, quantity: 2, unit: '瓶' },
    { shoppingItemId: 'eggs', shoppingItemVersion: 1, name: '土雞蛋', location: 'fridge', category: 'protein', expiresAt: null, quantity: 1, unit: '份' },
  ]);
  // Frozen: what is on screen is what was sent.
  expect(submitButton()).toBeDisabled();
  expect(submitButton()).toHaveTextContent('入庫中…');
  expect(screen.getByRole('checkbox', { name: '轉入 鮮奶' })).toBeDisabled();
  expect(document.querySelector('fieldset.transfer-lock')).toBeDisabled();
  expect(screen.getByRole('button', { name: '取消' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '全選' })).toBeDisabled();
  expect(screen.getByRole('heading', { name: '確認轉入庫存' })).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: '全選' }));
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(sheet()).toBeInTheDocument();
  expect(screen.getByText('正在加入庫存，請稍候…')).toBeInTheDocument();

  await act(async () => { answer(); });
  expect(await screen.findByText('已將 2 件食材加入庫存，還有 1 件已買項目留在採買清單')).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  const entry = screen.getByRole('button', { name: '將已買項目轉入庫存（1 件）' });
  await waitFor(() => expect(entry).toHaveFocus());
  expect(screen.queryByRole('checkbox', { name: '鮮奶' })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '查看庫存' }));
  await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: '庫存' })).toHaveFocus());
  expect(screen.getByText('土雞蛋')).toBeInTheDocument();
  expect(screen.getAllByText('舊的')).toHaveLength(1);
});

test('moving the last bought items sends focus to the page heading', async () => {
  serve([bought('milk', '鮮奶')]);
  open();
  await openTransfer();
  fireEvent.click(submitButton());
  expect(await screen.findByText('已將 1 件食材加入庫存')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: '採買清單' })).toHaveFocus());
  expect(screen.queryByRole('button', { name: /轉入庫存/ })).not.toBeInTheDocument();
});

test('409 keeps every change; refreshing merges the newest list, and the batch is sent again only when asked', async () => {
  const { server } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋'), bought('tofu', '豆腐'), { id: 'new', name: '新的', completed: true }]);
  open();
  await openTransfer();
  fireEvent.click(checkbox('新的'));
  fireEvent.click(button('+14天', card('鮮奶')));
  // The family renames one item, deletes another and the server says both conflict.
  server.shopping = [{ ...bought('milk', '全脂鮮奶'), version: 2 }, bought('eggs', '土雞蛋'), { id: 'new', name: '新的', completed: true }, bought('late', '後來買的')];
  fireEvent.click(submitButton());
  const notice = await screen.findByRole('alert');
  expect(notice).toHaveTextContent('有 2 件剛被家人改過，這次沒有入庫');
  expect(within(notice).getByText('鮮奶')).toBeInTheDocument();
  expect(within(notice).getByText('豆腐')).toBeInTheDocument();
  expect(notice).toHaveFocus();
  expect(within(card('鮮奶')).getByText('家人剛改過這筆')).toBeInTheDocument();
  expect(button('+14天', card('鮮奶'))).toHaveAttribute('aria-pressed', 'true');
  expect(submitButton()).toBeDisabled();
  expect(screen.getByText('請先重新整理採買清單，或取消勾選標示的項目。')).toBeInTheDocument();
  expect(server.convertCalls).toHaveLength(1);

  // A failed refresh changes nothing.
  server.shoppingGet = () => new Response(null, { status: 500 });
  fireEvent.click(button('重新整理採買清單'));
  expect(await screen.findByText('沒有更新成功，請檢查網路後再試一次。')).toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent('剛被家人改過');

  server.shoppingGet = null;
  fireEvent.click(button('重新整理採買清單'));
  expect(await screen.findByText('採買清單已更新，你的修改都保留了')).toBeInTheDocument();
  expect(document.getElementById('transfer-notice')).toHaveFocus();
  expect(screen.getByText('「豆腐」已被家人移除或改回待買，這次不會轉入。')).toBeInTheDocument();
  expect(screen.getByLabelText('品名', { selector: `#${CSS.escape(card('全脂鮮奶').querySelector('input.field')!.id)}` })).toHaveValue('全脂鮮奶');
  expect(button('+14天', card('全脂鮮奶'))).toHaveAttribute('aria-pressed', 'true');
  expect(card('全脂鮮奶')).toHaveClass('is-flash');
  expect(checkboxes('後來買的')).toHaveLength(0);
  // The unchecked item without a version cannot be sent; it can be refreshed again.
  expect(screen.getByText('「新的」缺少版本資訊，暫時不能轉入，請取消勾選或稍後再重新整理。')).toBeInTheDocument();
  expect(screen.queryByText(/略過這/, { selector: 'button' })).not.toBeInTheDocument();
  fireEvent.click(checkbox('新的'));
  fireEvent.click(button('略過這 1 件，繼續確認'));
  fireEvent.click(submitButton());
  await waitFor(() => expect(server.convertCalls).toHaveLength(2));
  expect(server.convertCalls[1].map((item) => [item.shoppingItemId, item.shoppingItemVersion, item.name])).toEqual([['milk', 2, '全脂鮮奶'], ['eggs', 1, '土雞蛋']]);
  expect(await screen.findByText('已將 2 件食材加入庫存，還有 2 件已買項目留在採買清單')).toBeInTheDocument();
});

test('a 409 without a body marks every sent row; a refresh where everything is gone offers to close', async () => {
  const { server } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋')]);
  server.convert = () => new Response(null, { status: 409 });
  open();
  await openTransfer();
  fireEvent.click(submitButton());
  expect(await screen.findByRole('alert')).toHaveTextContent('有 2 件剛被家人改過');
  server.shopping = [];
  fireEvent.click(screen.getByRole('button', { name: '重新整理採買清單' }));
  expect(await screen.findByText('這些項目都已經不在採買清單了。')).toBeInTheDocument();
  expect(document.getElementById('transfer-submit')).toBeNull();
  fireEvent.click(screen.getByText('關閉', { selector: 'button.ghost' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});

test('no answer means unknown: sending stays locked until both lists are read again, which only describes what is there', async () => {
  const { server, commit } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋'), bought('tofu', '豆腐')]);
  server.convert = () => new Response(null, { status: 502 });
  open();
  await openTransfer();
  fireEvent.click(checkbox('豆腐'));
  fireEvent.click(submitButton());
  const error = await screen.findByRole('alert');
  expect(error).toHaveTextContent('無法確認是否已入庫');
  expect(error).toHaveTextContent('伺服器沒有正常回應。你的修改都還在。');
  expect(error).not.toHaveTextContent('沒有入庫');
  expect(error).toHaveFocus();
  expect(within(card('鮮奶')).getByText('上次送出的結果未確認')).toBeInTheDocument();
  expect(submitButton()).toBeDisabled();
  expect(screen.getByText('請先重新確認目前的清單，避免重複加入。')).toBeInTheDocument();

  // Reading fails: still locked.
  server.shoppingGet = () => new Response(null, { status: 500 });
  fireEvent.click(button('重新確認'));
  expect(await screen.findByText('沒有讀取成功，請檢查網路後再試一次。')).toBeInTheDocument();
  server.shoppingGet = null;
  // Everything is still there: maybe still being written.
  fireEvent.click(button('重新確認'));
  expect(await screen.findByText('項目目前仍在採買清單')).toBeInTheDocument();
  expect(screen.getByText('上次入庫可能尚在處理，請先到「庫存」確認沒有新增，再按一次「確認入庫」。')).toBeInTheDocument();
  expect(submitButton()).not.toBeDisabled();

  // Sent again, again no answer: two batches are tracked.
  fireEvent.click(submitButton());
  expect(await screen.findByRole('alert')).toHaveTextContent('無法確認是否已入庫');
  // Meanwhile the first batch was written after all: one item gone.
  server.shopping = server.shopping.filter((item) => item.id !== 'eggs');
  fireEvent.click(button('重新確認'));
  expect(await screen.findByText('部分項目已不在已買清單')).toBeInTheDocument();
  expect(screen.getByText('「土雞蛋」已不在已買清單，這次不會轉入。')).toBeInTheDocument();
  expect(screen.getByText('已更新可轉入的項目，請確認後再試。')).toBeInTheDocument();
  expect(checkboxes('土雞蛋')).toHaveLength(0);

  // The last one is written later; sending again meets a 409 that may be our own batch.
  server.convert = null;
  server.shopping = server.shopping.map((item) => item.id === 'milk' ? { ...item, version: 9 } : item);
  fireEvent.click(submitButton());
  expect(await screen.findByText('有 1 件已有變動，這次沒有入庫')).toBeInTheDocument();
  expect(screen.getByText('可能是家人改過，或上次的入庫剛完成。重新整理後會說明，你的修改都還在。')).toBeInTheDocument();
  server.shopping = server.shopping.filter((item) => item.id !== 'milk');
  fireEvent.click(button('重新整理採買清單'));
  expect(await screen.findByText('「鮮奶」可能已在上次轉入，請到「庫存」確認，避免重複加入。')).toBeInTheDocument();
  // "查看庫存" asks first: the unchecked item is a change that would be thrown away.
  fireEvent.click(button('查看庫存'));
  expect(screen.getByText('還有未入庫的修改。前往庫存後，這些修改會放棄。')).toBeInTheDocument();
  fireEvent.click(button('留下'));
  // "確認入庫" is disabled with nothing checked, so focus goes to "全選".
  expect(button('全選')).toHaveFocus();
  fireEvent.click(button('查看庫存'));
  fireEvent.click(button('放棄修改並查看庫存'));
  await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: '庫存' })).toHaveFocus());
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(commit).toBeTruthy();
});

test('retrying only part of an unanswered batch: the item that just moved is not counted as unsure', async () => {
  const { server } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋'), bought('tofu', '豆腐')]);
  server.convert = () => { throw new TypeError('offline'); };
  open();
  await openTransfer();
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 豆腐' }));
  fireEvent.click(submitButton());
  expect(await screen.findByText(/連線中斷了。/)).toBeInTheDocument();
  await act(async () => { window.dispatchEvent(new Event('online')); });
  fireEvent.click(await screen.findByRole('button', { name: '重新確認' }));
  expect(await screen.findByText('項目目前仍在採買清單')).toBeInTheDocument();
  // Only 鮮奶 is sent again; 土雞蛋 of the same unanswered batch stays on the list, so the batch is still tracked.
  server.convert = null;
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 土雞蛋' }));
  fireEvent.click(submitButton());
  expect(await screen.findByText('已將 1 件食材加入庫存，還有 1 件已買項目留在採買清單。另有 1 件上次送出的結果還無法確認，請到「庫存」查看')).toBeInTheDocument();
  expect(server.shopping.map((item) => item.id)).toEqual(['eggs', 'tofu']);
  expect(screen.getByText('有 1 件上次轉入的結果還無法確認，轉入前請先到「庫存」查看是否已加入。')).toBeInTheDocument();
});

test('reopening after an unknown result keeps the lock; a success elsewhere does not count the unsure items as left', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { server } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋'), bought('tofu', '豆腐')]);
  server.convert = () => { throw new TypeError('offline'); };
  open();
  await openTransfer();
  // Controls are found by label or text (see `checkboxes`): six role queries by name over this panel took 3.5–5 s of the
  // 5 s budget on a loaded machine.
  fireEvent.click(checkbox('土雞蛋'));
  fireEvent.click(checkbox('豆腐'));
  fireEvent.click(submitButton());
  expect(await screen.findByText(/連線中斷了。/)).toBeInTheDocument();
  // Closing asks first and says the last batch is still unsure.
  fireEvent.click(button('取消'));
  expect(screen.getByText('關閉後將放棄目前的修改。上次送出的結果仍無法確認，請到「庫存」查看。')).toBeInTheDocument();
  fireEvent.click(button('放棄並關閉'));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  // The network is back (the failed request made the app go offline).
  await act(async () => { window.dispatchEvent(new Event('online')); });
  expect(await screen.findByText('有 1 件上次轉入的結果還無法確認，轉入前請先到「庫存」查看是否已加入。')).toBeInTheDocument();

  await openTransfer();
  expect(screen.getByRole('alert')).toHaveTextContent('上次送出的結果還無法確認。請先重新讀取採買清單與庫存');
  expect(within(card('鮮奶')).getByText('上次送出的結果未確認')).toBeInTheDocument();
  expect(submitButton()).toBeDisabled();
  fireEvent.click(button('重新確認'));
  expect(await screen.findByText('項目目前仍在採買清單')).toBeInTheDocument();
  // Send the others only; they succeed while the first stays unsure, which is not counted as left.
  server.convert = null;
  fireEvent.click(checkbox('鮮奶'));
  fireEvent.click(submitButton());
  expect(await screen.findByText('已將 2 件食材加入庫存。另有 1 件上次送出的結果還無法確認，請到「庫存」查看')).toBeInTheDocument();
  expect(screen.getByText(/有 1 件上次轉入的結果還無法確認/)).toBeInTheDocument();
  // The background reads after that success show the unsure item gone: the warning goes.
  server.shopping = [bought('onion', '蔥')];
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(await screen.findByText('將已買項目轉入庫存（1 件）')).toBeInTheDocument();
  expect(document.getElementById('transfer-open')).toHaveAccessibleName('將已買項目轉入庫存（1 件）');
  expect(screen.getByText('會先帶入放哪裡、何時到期，確認後才入庫。')).toBeInTheDocument();
});

test('"停止等待" appears after 15 s and gives up waiting without claiming either result', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { server } = serve([bought('milk', '鮮奶')]);
  let signal: AbortSignal | null | undefined;
  server.convert = (_body, given) => new Promise((_resolve, reject) => { signal = given; given!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))); });
  open();
  await openTransfer();
  fireEvent.click(submitButton());
  await act(async () => { await vi.advanceTimersByTimeAsync(14_900); });
  expect(screen.queryByRole('button', { name: '停止等待' })).not.toBeInTheDocument();
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(screen.getByText('還在等待伺服器回應。可以按「停止等待」，修改都會保留。')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '停止等待' }));
  expect(await screen.findByText('無法確認是否已入庫')).toBeInTheDocument();
  expect(signal!.aborted).toBe(true);
  expect(screen.getByRole('checkbox', { name: '轉入 鮮奶' })).not.toBeDisabled();
});

test('400 and 403 are clear refusals; 401 closes the panel', async () => {
  const { server } = serve([bought('milk', '鮮奶')]);
  server.convert = () => new Response(null, { status: 400 });
  open();
  await openTransfer();
  fireEvent.change(within(card('鮮奶')).getByLabelText('品名'), { target: { value: '鮮奶２' } });
  fireEvent.click(submitButton());
  expect(await screen.findByRole('alert')).toHaveTextContent('有資料沒有被接受請檢查品名、數量與日期後再試一次。');
  expect(within(card('鮮奶２')).getByLabelText('品名')).toHaveValue('鮮奶２');
  expect(submitButton()).not.toBeDisabled();
  server.convert = () => new Response(null, { status: 403 });
  fireEvent.click(submitButton());
  expect(await screen.findByText('你已經不是這個家庭的成員')).toBeInTheDocument();
  expect(submitButton()).toBeDisabled();
  fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: '關閉' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

  server.convert = () => new Response(null, { status: 401 });
  await openTransfer();
  fireEvent.click(submitButton());
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});

test('without suggestions everything starts in the fridge with no date; asking again fills only what was not changed', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { server } = serve([bought('milk', '鮮奶'), bought('dump', '冷凍水餃')]);
  // The first answer never comes: after 8 s the panel goes on without it.
  server.suggest = (_body, signal) => new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  open();
  fireEvent.click(await dock());
  await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
  expect(await screen.findByText('暫時拿不到建議')).toBeInTheDocument();
  expect(screen.getByText('已先帶入「冷藏、不設到期日」，可以直接修改後入庫。')).toBeInTheDocument();
  expect(within(card('冷凍水餃')).getByRole('radio', { name: '冷藏' })).toBeChecked();
  expect(within(card('冷凍水餃')).queryByText('系統建議')).not.toBeInTheDocument();
  expect(submitButton()).not.toBeDisabled();
  fireEvent.click(within(card('冷凍水餃')).getByRole('radio', { name: '常溫' }));
  // Asking again fails: nothing changes.
  server.suggest = () => new Response(null, { status: 500 });
  fireEvent.click(screen.getByRole('button', { name: '重新取得建議' }));
  await settle();
  expect(screen.getByText('暫時拿不到建議')).toBeInTheDocument();
  server.suggest = null;
  // A real press focuses the button; it is about to go, so focus moves on to "全選".
  screen.getByRole('button', { name: '重新取得建議' }).focus();
  fireEvent.click(screen.getByRole('button', { name: '重新取得建議' }));
  await waitFor(() => expect(screen.queryByText('暫時拿不到建議')).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: '全部取消勾選' })).toHaveFocus();
  expect(within(card('冷凍水餃')).getByText('系統建議')).toBeInTheDocument();
  expect(within(card('冷凍水餃')).getByRole('radio', { name: '常溫' })).toBeChecked();
  // The suggested date is for the freezer; the food stays in the pantry, so it gets no date until one is chosen.
  expect(within(card('冷凍水餃')).getByLabelText(/^到期日/, { selector: 'input' })).toHaveValue('');
  expect(within(card('冷凍水餃')).getByText('還沒設定到期日')).toBeInTheDocument();
  // Back in the freezer, the suggested date comes back.
  fireEvent.click(within(card('冷凍水餃')).getByRole('radio', { name: '冷凍' }));
  expect(within(card('冷凍水餃')).getByLabelText(/^到期日/, { selector: 'input' })).toHaveValue(addDays(today, 60));
});

test('asking again for suggestions after every item left the list sends focus to the title, not the page', async () => {
  const { server } = serve([bought('milk', '鮮奶')]);
  server.suggest = () => new Response(null, { status: 500 });
  open();
  await openTransfer();
  expect(screen.getByText('暫時拿不到建議')).toBeInTheDocument();
  // The family moved the only item meanwhile: the batch is refused and refreshing leaves nothing to move.
  server.shopping = [];
  fireEvent.click(submitButton());
  expect(await screen.findByRole('alert')).toHaveTextContent('剛被家人改過');
  fireEvent.click(screen.getByRole('button', { name: '重新整理採買清單' }));
  expect(await screen.findByText('採買清單已更新，你的修改都保留了')).toBeInTheDocument();
  expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  server.suggest = null;
  // The retry button is about to go and there is no "全選" to move on to: the title takes focus.
  screen.getByRole('button', { name: '重新取得建議' }).focus();
  fireEvent.click(screen.getByRole('button', { name: '重新取得建議' }));
  await waitFor(() => expect(screen.queryByText('暫時拿不到建議')).not.toBeInTheDocument());
  expect(screen.getByRole('heading', { name: '確認轉入庫存' })).toHaveFocus();
});

test('a row moved away from its suggestion drops the suggested date, gets it back when moved back, and keeps a date chosen by hand', async () => {
  serve([bought('milk', '鮮奶'), bought('dump', '冷凍水餃'), bought('odd', '神秘果')]);
  open();
  await openTransfer();
  const dump = card('冷凍水餃');
  const date = () => within(dump).getByLabelText(/^到期日/, { selector: 'input' });
  expect(date()).toHaveValue(addDays(today, 60));
  fireEvent.click(within(dump).getByRole('radio', { name: '冷藏' }));
  expect(date()).toHaveValue('');
  expect(within(dump).getByText('還沒設定到期日')).toBeInTheDocument();
  expect(within(dump).queryAllByRole('button', { pressed: true })).toHaveLength(0);
  // The source tag stays.
  expect(within(dump).getByText('系統建議')).toBeInTheDocument();
  fireEvent.click(within(dump).getByRole('radio', { name: '常溫' }));
  expect(date()).toHaveValue('');
  fireEvent.click(within(dump).getByRole('radio', { name: '冷凍' }));
  expect(date()).toHaveValue(addDays(today, 60));
  // A chip moved elsewhere, then back: the chosen date stays both times.
  fireEvent.click(within(dump).getByRole('button', { name: '+3天' }));
  fireEvent.click(within(dump).getByRole('radio', { name: '冷藏' }));
  expect(date()).toHaveValue(addDays(today, 3));
  expect(within(dump).getByRole('button', { name: '+3天' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(within(dump).getByRole('radio', { name: '冷凍' }));
  expect(date()).toHaveValue(addDays(today, 3));
  // A date typed by hand, even cleared, is never filled back in.
  const milk = card('鮮奶');
  const milkDate = within(milk).getByLabelText(/^到期日/, { selector: 'input' });
  fireEvent.change(milkDate, { target: { value: '' } });
  fireEvent.click(within(milk).getByRole('radio', { name: '冷凍' }));
  fireEvent.click(within(milk).getByRole('radio', { name: '冷藏' }));
  expect(milkDate).toHaveValue('');
  // Without a suggested date there is nothing to drop or bring back.
  const odd = card('神秘果');
  fireEvent.click(within(odd).getByRole('radio', { name: '冷凍' }));
  expect(within(odd).getByLabelText(/^到期日/, { selector: 'input' })).toHaveValue('');
});

test('offline inside the panel: everything can still be changed, sending says why it cannot, and it unlocks by itself', async () => {
  const { server } = serve([bought('milk', '鮮奶')]);
  open();
  await openTransfer();
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  const note = await screen.findByText('目前離線，內容已保留，連線後可轉入庫存。');
  expect(note).toHaveAttribute('role', 'status');
  expect(submitButton()).toHaveAttribute('aria-disabled', 'true');
  expect(submitButton()).not.toBeDisabled();
  expect(submitButton()).toHaveAccessibleDescription(/目前離線/);
  fireEvent.change(within(card('鮮奶')).getByLabelText('品名'), { target: { value: '' } });
  fireEvent.click(submitButton());
  expect(server.convertCalls).toHaveLength(0);
  // Offline wins over the validation: nothing is marked.
  expect(screen.queryByText('請輸入品名')).not.toBeInTheDocument();
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await waitFor(() => expect(submitButton()).not.toHaveAttribute('aria-disabled'));
});

test('closing asks only after changes; while asking, Esc, ✕, the backdrop and back keep the draft', async () => {
  serve([bought('milk', '鮮奶')]);
  const router = open();
  // Nothing changed: closes at once and focus goes back to the entry.
  await openTransfer();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  await waitFor(() => expect(screen.getByRole('button', { name: /轉入庫存/ })).toHaveFocus());

  await openTransfer();
  fireEvent.click(within(card('鮮奶')).getByRole('button', { name: '+3天' }));
  fireEvent.keyDown(document, { key: 'Escape' });
  const confirm = screen.getByText('剛剛的修改還沒入庫，關閉就會放棄（採買清單不會變）。');
  expect(screen.getByRole('button', { name: '留下' })).toHaveFocus();
  expect(document.getElementById('transfer-foot-msg')).not.toBeVisible();
  screen.getByRole('button', { name: '全部取消勾選' }).focus();
  fireEvent.click(screen.getAllByRole('button', { name: '關閉' })[0]);
  expect(screen.getByRole('button', { name: '留下' })).toHaveFocus();
  fireEvent.click(document.querySelector('.sheet-backdrop')!);
  // The phone's back button: the panel puts its history entry back and keeps asking.
  await act(async () => { await router.navigate(-1); });
  await act(async () => { await router.navigate(-1); });
  expect(router.state.location.state).toEqual({ sheet: 'transfer' });
  expect(confirm).toBeInTheDocument();
  expect(within(card('鮮奶')).getByRole('button', { name: '+3天' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('button', { name: '留下' }));
  expect(submitButton()).toHaveFocus();
  // Back while editing asks too.
  await act(async () => { await router.navigate(-1); });
  expect(screen.getByRole('button', { name: '放棄並關閉' })).toBeInTheDocument();
  // A second close in the same moment does not go back twice.
  const discard = screen.getByRole('button', { name: '放棄並關閉' });
  const closeButton = screen.getAllByRole('button', { name: '關閉' })[0];
  act(() => { discard.click(); closeButton.click(); });
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(router.state.location.pathname).toBe('/shopping');
  expect(router.state.location.state).toBeNull();
});

test('a dialog the browser closes by itself is opened again and asks first; a very short window scrolls as one', async () => {
  const proto = HTMLDialogElement.prototype as Partial<HTMLDialogElement>;
  proto.showModal = function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
  proto.close = function (this: HTMLDialogElement) { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
  const observed: Element[] = [];
  let resize!: () => void;
  vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { resize = callback; } observe(element: Element) { observed.push(element); } disconnect() {} });
  try {
    serve([bought('milk', '鮮奶')]);
    open();
    const dialog = await openTransfer();
    act(() => resize());
    expect(dialog).toHaveClass('is-compact');
    expect(observed).toContain(dialog);
    fireEvent.click(within(card('鮮奶')).getByRole('button', { name: '+3天' }));
    act(() => (dialog as HTMLDialogElement).close());
    expect(dialog).toHaveAttribute('open');
    expect(screen.getByRole('button', { name: '放棄並關閉' })).toBeInTheDocument();
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    fireEvent.click(dialog);
    expect(screen.getByRole('button', { name: '留下' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: '放棄並關閉' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  } finally {
    delete proto.showModal;
    delete proto.close;
  }
});

test('another household closes the panel and never takes this draft along', async () => {
  serve([bought('milk', '鮮奶')]);
  open();
  await openTransfer();
  act(() => switchHousehold('other'));
  expect(await screen.findByText('已切換家庭，剛才的轉入清單沒有送出')).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(await screen.findByRole('checkbox', { name: '王家的米' })).toBeInTheDocument();
});

test('switching while a batch is out never says it was not sent; its result is told for the household it went to', async () => {
  const { server, commit } = serve([bought('milk', '鮮奶')]);
  let answer!: (response: Response) => void;
  server.convert = () => new Promise((resolve) => { answer = resolve; });
  open();
  await openTransfer();
  fireEvent.click(submitButton());
  await settle();
  act(() => switchHousehold('other'));
  expect(await screen.findByText('「林家的冰箱」的轉入正在送出，完成後會通知你')).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  await act(async () => { answer(commit(server.convertCalls[0])); });
  expect(await screen.findByText('已將 1 件食材加入「林家的冰箱」的庫存')).toBeInTheDocument();
  // The other household's list is untouched.
  expect(screen.getByRole('checkbox', { name: '王家的米' })).toBeInTheDocument();

  for (const [response, message] of [[new Response(null, { status: 409 }), '「林家的冰箱」剛才的轉入沒有完成，回到該家庭後可以再試一次'],
    [new Response(null, { status: 502 }), '無法確認「林家的冰箱」剛才的轉入是否完成，請回到該家庭查看庫存']] as const) {
    server.shopping = [bought('milk', '鮮奶')];
    act(() => switchHousehold('home'));
    await openTransfer();
    fireEvent.click(submitButton());
    await settle();
    act(() => switchHousehold('other'));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await act(async () => { answer(response); });
    expect(await screen.findByText(message)).toBeInTheDocument();
  }
});

test('switching after an unknown result says it cannot tell, in the panel or after it closed', async () => {
  const { server } = serve([bought('milk', '鮮奶')]);
  server.convert = () => new Response(null, { status: 500 });
  open();
  await openTransfer();
  fireEvent.click(submitButton());
  expect(await screen.findByText('無法確認是否已入庫')).toBeInTheDocument();
  act(() => switchHousehold('other'));
  expect(await screen.findByText('無法確認「林家的冰箱」剛才的轉入是否完成，請回到該家庭查看庫存')).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

  act(() => switchHousehold('home'));
  await openTransfer();
  fireEvent.click(submitButton());
  expect(await screen.findByText('無法確認是否已入庫')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  act(() => { switchHousehold('other'); });
  await waitFor(() => expect(screen.getByRole('status', { name: '' })).toBeTruthy());
  expect(screen.getByText('無法確認「林家的冰箱」剛才的轉入是否完成，請回到該家庭查看庫存')).toBeInTheDocument();
});

test('a batch written while a save is stuck: the panel can close at once, nothing can be sent twice, and the lists catch up', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const tea: FoodItem = { id: 'tea', name: '綠茶', quantity: 1, unit: '瓶', location: 'fridge', category: 'other', expiresAt: null, createdAt: '', status: 'active', version: 1 };
  const { server, fetcher } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋')], [tea]);
  // An inventory save ("用掉") hangs.
  let release!: () => void;
  const realFetch = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (path: string, options: RequestInit = {}) => {
    if (path.includes('/inventory/item') && options.method === 'PUT') {
      await new Promise<void>((resolve) => { release = resolve; });
      const consumed = { ...tea, status: 'consumed', version: 2 } as FoodItem;
      server.inventory = server.inventory.map((item) => item.id === tea.id ? consumed : item);
      return json(consumed);
    }
    return realFetch(path, options);
  });
  open('/inventory');
  fireEvent.click(await screen.findByRole('button', { name: '用掉 綠茶' }));
  fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
  await settle();
  fireEvent.click(screen.getByRole('link', { name: '採買' }));
  await openTransfer();
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 土雞蛋' }));
  fireEvent.click(submitButton());
  await waitFor(() => expect(document.getElementById('transfer-done')).toHaveFocus());
  expect(screen.getByText('已成功加入庫存，正在更新清單…')).toBeInTheDocument();
  // The moved item is gone from the page behind already.
  expect(screen.queryByRole('checkbox', { name: '鮮奶' })).not.toBeInTheDocument();
  await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
  expect(screen.getByText('已成功加入 1 件到庫存')).toBeInTheDocument();
  expect(screen.getByText('已成功加入庫存，清單仍在同步中。可以先關閉，不需要再送一次。')).toBeInTheDocument();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(await screen.findByText('已將 1 件食材加入庫存，還有 1 件已買項目留在採買清單。清單同步完成後會自動更新')).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(server.convertCalls).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '查看庫存' }));
  expect(await screen.findByText('剛轉入的 1 件還在同步')).toBeInTheDocument();
  await act(async () => { release(); });
  await waitFor(() => expect(screen.queryByText('剛轉入的 1 件還在同步')).not.toBeInTheDocument());
  // (The "用掉" panel's own late close steps back a page; that is older behaviour, outside this flow.)
  fireEvent.click(screen.getByRole('link', { name: '庫存' }));
  expect(await screen.findByText('鮮奶')).toBeInTheDocument();
  expect(screen.queryByText('綠茶')).not.toBeInTheDocument();
});

test('a stuck save that ends before closing lets the panel close itself', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { fetcher } = serve([bought('milk', '鮮奶'), { id: 'todo', name: '蔥', completed: false, version: 1 }]);
  open();
  await openTransfer();
  let release!: () => void;
  const realFetch = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (path: string, options: RequestInit = {}) => {
    if (path.includes('/shopping/item') && options.method === 'PUT') await new Promise<void>((resolve) => { release = resolve; });
    return realFetch(path, options);
  });
  fireEvent.click(screen.getByRole('checkbox', { name: '蔥' }));
  await settle();
  fireEvent.click(submitButton());
  await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
  expect(screen.getByText('已成功加入 1 件到庫存')).toBeInTheDocument();
  await act(async () => { release(); });
  expect(await screen.findByText(/^已將 1 件食材加入庫存，還有 1 件已買項目留在採買清單$/)).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});

test('back from the back-forward cache reads the shopping list again and says so only when it changed', async () => {
  const { server } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋')]);
  open();
  await openTransfer();
  const show = (persisted: boolean) => act(async () => {
    const event = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(event, 'persisted', { value: persisted });
    window.dispatchEvent(event);
  });
  await show(false);
  await show(true);
  await settle();
  expect(screen.queryByText(/重新確認，你的修改都保留了/)).not.toBeInTheDocument();
  server.shopping = [bought('milk', '鮮奶')];
  await show(true);
  expect(await screen.findByText('採買清單已重新確認，你的修改都保留了')).toBeInTheDocument();
  expect(screen.getByText('「土雞蛋」已被家人移除或改回待買，這次不會轉入。')).toBeInTheDocument();
  // Reading fails: the draft stays as it is, silently.
  server.shoppingGet = () => new Response(null, { status: 500 });
  await show(true);
  await settle();
  expect(screen.getByRole('checkbox', { name: '轉入 鮮奶' })).toBeInTheDocument();
});

test('back from the cache while suggestions load asks for them again', async () => {
  const { server } = serve([bought('milk', '鮮奶')]);
  const answers: (() => void)[] = [];
  server.suggest = (body) => new Promise((resolve) => answers.push(() => resolve(json(body.names!.map(suggestionFor)))));
  open();
  fireEvent.click(await dock());
  await settle();
  const event = new Event('pageshow') as PageTransitionEvent;
  Object.defineProperty(event, 'persisted', { value: true });
  await act(async () => { window.dispatchEvent(event); });
  expect(server.suggestCalls).toHaveLength(2);
  // The first, replaced answer is dropped.
  await act(async () => { answers[0](); });
  expect(document.getElementById('transfer-body')).toHaveAttribute('aria-busy', 'true');
  await act(async () => { answers[1](); });
  await waitFor(() => expect(document.getElementById('transfer-body')).toHaveAttribute('aria-busy', 'false'));
});

test('the entry: over 50 moves the first 50, offline explains itself, a running save disables it, and pairing codes have none', async () => {
  const many = Array.from({ length: 63 }, (_, index) => bought(`b${index}`, `品項${index}`));
  const { server, fetcher } = serve(many);
  open();
  // 63 rows: a role query by name walks every one of them (see `checkboxes`), and `findByRole` repeats it on each render
  // while the page loads. The entry and the row are found by text and label; the entry's role and name are asserted once.
  const entry = (await screen.findByText('轉入前 50 件已買項目')).closest('button')!;
  expect(entry).toHaveAccessibleName('轉入前 50 件已買項目');
  expect(screen.getByText('已買 63 件，一次最多轉 50 件。先轉前 50 件，剩下 13 件下一批再轉。')).toBeInTheDocument();
  fireEvent.click(entry);
  await waitFor(() => expect(server.suggestCalls).toHaveLength(1));
  expect(server.suggestCalls[0].names).toHaveLength(50);
  expect(screen.getByText('林家的冰箱 · 共 50 件已買')).toBeInTheDocument();
  fireEvent.click(screen.getByText('取消', { selector: 'button' }));
  await waitFor(() => expect(document.querySelector('dialog')).toBeNull());

  await act(async () => { window.dispatchEvent(new Event('offline')); });
  expect(entry).toHaveAttribute('aria-disabled', 'true');
  expect(screen.getByText('目前離線，連線後才能轉入庫存。勾選的已買項目都會留著。')).toBeInTheDocument();
  expect(entry).toHaveAccessibleDescription(/目前離線，連線後才能轉入庫存/);
  fireEvent.click(entry);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await waitFor(() => expect(entry).not.toHaveAttribute('aria-disabled'));

  let release!: () => void;
  const realFetch = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (path: string, options: RequestInit = {}) => {
    if (options.method === 'PUT') await new Promise<void>((resolve) => { release = resolve; });
    return realFetch(path, options);
  });
  fireEvent.click(screen.getByLabelText('品項0', { selector: 'input[type="checkbox"]' }));
  await waitFor(() => expect(entry).toBeDisabled());
  await act(async () => { release(); });
});

test('pairing-code households never see the entry', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => json([bought('milk', '鮮奶')])));
  function Legacy() {
    const lists = useLists({ code: 'abc' });
    return <Shell lists={lists} householdName="家庭冰箱" unset={null} household={null} />;
  }
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: <Legacy /> }], { initialEntries: ['/shopping'] })} />);
  expect(await screen.findByRole('checkbox', { name: '鮮奶' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /轉入庫存/ })).not.toBeInTheDocument();
});

test('opening another panel over this one asks first when there are changes; a close already on its way wins', async () => {
  const { server } = serve([bought('milk', '鮮奶')]);
  open();
  await openTransfer();
  const entry = screen.getByRole('button', { name: /轉入庫存/ });
  fireEvent.click(within(card('鮮奶')).getByRole('button', { name: '+3天' }));
  // (Without showModal the page behind stays usable, as in older browsers.)
  fireEvent.click(entry);
  expect(screen.getByRole('button', { name: '留下' })).toHaveFocus();
  expect(within(card('鮮奶')).getByRole('button', { name: '+3天' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('button', { name: '留下' }));
  // Nothing else was opened.
  await settle();
  expect(server.suggestCalls).toHaveLength(1);

  // Without changes the new panel simply replaces the old one.
  cleanup();
  serve([bought('milk', '鮮奶')]);
  open();
  await openTransfer();
  fireEvent.click(screen.getByRole('button', { name: /轉入庫存/ }));
  await waitFor(() => expect(document.getElementById('transfer-body')).toHaveAttribute('aria-busy', 'false'));
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  // Closing and opening in the same moment: the close wins.
  const closeX = screen.getAllByRole('button', { name: '關閉' })[0];
  const again = screen.getByRole('button', { name: /轉入庫存/ });
  act(() => { closeX.click(); again.click(); });
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});

test('a close button pressed twice in a row steps back once', async () => {
  const { server } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋')]);
  server.convert = () => new Response(null, { status: 403 });
  const router = open();
  await openTransfer();
  fireEvent.click(submitButton());
  const close = within(await screen.findByRole('alert')).getByRole('button', { name: '關閉' });
  act(() => { close.click(); close.click(); });
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(router.state.location.pathname).toBe('/shopping');
  expect(router.state.historyAction).toBe('POP');
  expect(await screen.findByRole('button', { name: /轉入庫存/ })).toBeInTheDocument();
});

test('with the panel closed, a read that shows one unsure batch gone settles that batch only', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { server } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋')]);
  server.convert = () => new Response(null, { status: 503 });
  open();
  await openTransfer();
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 土雞蛋' }));
  fireEvent.click(submitButton());
  await screen.findByText('無法確認是否已入庫');
  fireEvent.click(screen.getByRole('button', { name: '重新確認' }));
  await screen.findByText('項目目前仍在採買清單');
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 鮮奶' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 土雞蛋' }));
  fireEvent.click(submitButton());
  await screen.findByText('無法確認是否已入庫');
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('button', { name: '放棄並關閉' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(screen.getByText('有 2 件上次轉入的結果還無法確認，轉入前請先到「庫存」查看是否已加入。')).toBeInTheDocument();
  // The family's next poll shows the eggs gone: that batch is settled, the milk one is not.
  server.shopping = [bought('milk', '鮮奶'), bought('onion', '蔥')];
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(await screen.findByText('有 1 件上次轉入的結果還無法確認，轉入前請先到「庫存」查看是否已加入。')).toBeInTheDocument();
});

test('reopened while suggestions load, "重新確認" and "重新整理" are off until they can do something', async () => {
  const { server } = serve([bought('milk', '鮮奶'), { id: 'nov', name: '無版本', completed: true }]);
  server.convert = () => new Response(null, { status: 500 });
  open();
  await openTransfer();
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 無版本' }));
  fireEvent.click(submitButton());
  await screen.findByText('無法確認是否已入庫');
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('button', { name: '放棄並關閉' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

  let answer!: () => void;
  server.suggest = (body) => new Promise((resolve) => { answer = () => resolve(json(body.names!.map(suggestionFor))); });
  fireEvent.click(await dock());
  await waitFor(() => expect(server.suggestCalls).toHaveLength(2));
  expect(document.getElementById('transfer-body')).toHaveAttribute('aria-busy', 'true');
  const recheck = screen.getByRole('button', { name: '重新確認' });
  const refresh = screen.getByRole('button', { name: '重新整理採買清單' });
  expect(recheck).toBeDisabled();
  expect(refresh).toBeDisabled();
  await act(async () => { answer(); });
  await waitFor(() => expect(document.getElementById('transfer-body')).toHaveAttribute('aria-busy', 'false'));
  expect(recheck).toBeEnabled();
  expect(refresh).toBeEnabled();
  fireEvent.click(recheck);
  expect(await screen.findByText('項目目前仍在採買清單')).toBeInTheDocument();
});

test('checking again when every unsure item is gone says they may already be in the inventory', async () => {
  const { server } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋')]);
  server.convert = () => new Response(null, { status: 500 });
  open();
  await openTransfer();
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 土雞蛋' }));
  fireEvent.click(submitButton());
  await screen.findByText('無法確認是否已入庫');
  server.shopping = [bought('eggs', '土雞蛋')];
  fireEvent.click(screen.getByRole('button', { name: '重新確認' }));
  expect(await screen.findByText('這些項目可能已在上次轉入')).toBeInTheDocument();
  expect(screen.getByText('「鮮奶」已不在採買清單，請到「庫存」確認，避免重複加入。')).toBeInTheDocument();
  expect(screen.queryByRole('checkbox', { name: '轉入 鮮奶' })).not.toBeInTheDocument();
  expect(screen.queryByText(/上次送出的結果未確認/)).not.toBeInTheDocument();
});

test('offline, "重新整理" and "重新確認" only say why; another household while reading drops the answer', async () => {
  const { server } = serve([bought('milk', '鮮奶'), { id: 'nov', name: '無版本', completed: true }]);
  server.convert = () => new Response(null, { status: 500 });
  open();
  await openTransfer();
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 無版本' }));
  fireEvent.click(submitButton());
  await screen.findByText('無法確認是否已入庫');
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  const recheck = screen.getByRole('button', { name: '重新確認' });
  const refresh = screen.getByRole('button', { name: '重新整理採買清單' });
  expect(recheck).toHaveAttribute('aria-disabled', 'true');
  const reads = server.convertCalls.length;
  fireEvent.click(recheck);
  fireEvent.click(refresh);
  await settle();
  expect(screen.queryByText('正在重新讀取採買清單與庫存…')).not.toBeInTheDocument();
  expect(server.convertCalls).toHaveLength(reads);
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await waitFor(() => expect(recheck).not.toHaveAttribute('aria-disabled'));

  // A read that answers after switching households changes nothing there.
  let answer!: () => void;
  server.shoppingGet = () => new Promise((resolve) => { answer = () => resolve(json(server.shopping)); });
  fireEvent.click(recheck);
  await settle();
  act(() => switchHousehold('other'));
  await act(async () => { answer(); });
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  server.shoppingGet = null;
  act(() => switchHousehold('home'));
  await openTransfer();
  server.shoppingGet = () => new Promise((resolve) => { answer = () => resolve(json(server.shopping)); });
  fireEvent.click(screen.getByRole('button', { name: '重新整理採買清單' }));
  await settle();
  act(() => switchHousehold('other'));
  await act(async () => { answer(); });
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});

test('no answer next to a row without a version: refreshing reads both lists and ends the lock and the unknown result', async () => {
  const { server, fetcher } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋'), { id: 'nov', name: '無版本', completed: true }]);
  server.convert = () => new Response(null, { status: 502 });
  open();
  await openTransfer();
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 無版本' }));
  fireEvent.click(submitButton());
  expect(await screen.findByRole('alert')).toHaveTextContent('無法確認是否已入庫');
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 無版本' }));
  expect(submitButton()).toBeDisabled();
  // The family gives the row a version; refreshing reads the inventory too, as "重新確認" would.
  server.convert = null;
  server.shopping = server.shopping.map((item) => item.id === 'nov' ? bought('nov', '無版本', 3) : item);
  const inventoryBefore = inventoryReads(fetcher);
  fireEvent.click(screen.getByRole('button', { name: '重新整理採買清單' }));
  expect(await screen.findByText('採買清單已更新，你的修改都保留了')).toBeInTheDocument();
  expect(inventoryReads(fetcher)).toBeGreaterThan(inventoryBefore);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.queryByText('請先重新確認目前的清單，避免重複加入。')).not.toBeInTheDocument();
  expect(screen.queryByText(/沒有入庫/)).not.toBeInTheDocument();
  expect(submitButton()).not.toBeDisabled();
  // The batch is still tracked (its items are still bought), so its items stay marked as unsure.
  expect(within(card('鮮奶')).getByText('上次送出的結果未確認')).toBeInTheDocument();
});

test('an item a retry confirmed moved is not reported missing when a later batch is checked again', async () => {
  const { server } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋'), bought('tofu', '豆腐')]);
  server.convert = () => new Response(null, { status: 502 });
  open();
  await openTransfer();
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 豆腐' }));
  fireEvent.click(submitButton());
  expect(await screen.findByRole('alert')).toHaveTextContent('無法確認是否已入庫');
  fireEvent.click(screen.getByRole('button', { name: '重新確認' }));
  expect(await screen.findByText('項目目前仍在採買清單')).toBeInTheDocument();
  // 鮮奶 alone is sent again and moves; the first batch stays tracked for 土雞蛋.
  server.convert = null;
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 土雞蛋' }));
  fireEvent.click(submitButton());
  expect(await screen.findByText(/已將 1 件食材加入庫存/)).toBeInTheDocument();
  expect(server.shopping.map((item) => item.id)).toEqual(['eggs', 'tofu']);
  // Another batch gets no answer and is checked again: 鮮奶 is not described as gone.
  await openTransfer();
  server.convert = () => new Response(null, { status: 502 });
  fireEvent.click(submitButton());
  expect(await screen.findByRole('alert')).toHaveTextContent('無法確認是否已入庫');
  fireEvent.click(screen.getByRole('button', { name: '重新確認' }));
  expect(await screen.findByText('項目目前仍在採買清單')).toBeInTheDocument();
  expect(screen.queryByText(/鮮奶/)).not.toBeInTheDocument();
});

test('rows without a version: a failed refresh says so and keeps them out', async () => {
  const { server } = serve([bought('milk', '鮮奶'), { id: 'nov', name: '無版本', completed: true }]);
  open();
  await openTransfer();
  expect(screen.getByText('有項目暫時不能轉入')).toBeInTheDocument();
  expect(screen.getByText('「無版本」缺少版本資訊，暫時不能轉入，請取消勾選或稍後再重新整理。')).toBeInTheDocument();
  server.shoppingGet = () => new Response(null, { status: 503 });
  fireEvent.click(screen.getByRole('button', { name: '重新整理採買清單' }));
  expect(await screen.findByText('沒有更新成功，請檢查網路後再試一次。')).toBeInTheDocument();
  expect(submitButton()).toBeDisabled();
  server.shoppingGet = null;
  server.shopping = [bought('milk', '鮮奶'), bought('nov', '無版本', 3)];
  fireEvent.click(screen.getByRole('button', { name: '重新整理採買清單' }));
  expect(await screen.findByText('採買清單已更新，你的修改都保留了')).toBeInTheDocument();
  expect(screen.getByText('確認無誤後，再按一次「確認入庫」。')).toBeInTheDocument();
  expect(submitButton()).not.toBeDisabled();
  // The form never submits by itself.
  expect(fireEvent.submit(document.querySelector('.transfer-sheet form')!)).toBe(false);
});

test('a row without a version and failing suggestions: both notices show, and asking again still works', async () => {
  const { server } = serve([bought('dump', '冷凍水餃'), { id: 'nov', name: '無版本', completed: true }]);
  server.suggest = () => new Response(null, { status: 500 });
  open();
  await openTransfer();
  expect(screen.getByText('有項目暫時不能轉入')).toBeInTheDocument();
  expect(screen.getByText('暫時拿不到建議')).toBeInTheDocument();
  // Two separate status notices, neither borrowing the other's id.
  const notices = screen.getAllByRole('status').filter((node) => node.classList.contains('transfer-notice'));
  expect(notices).toHaveLength(2);
  expect(document.querySelectorAll('#transfer-notice')).toHaveLength(1);
  expect(within(card('冷凍水餃')).getByRole('radio', { name: '冷藏' })).toBeChecked();
  server.suggest = null;
  fireEvent.click(screen.getByRole('button', { name: '重新取得建議' }));
  await waitFor(() => expect(screen.queryByText('暫時拿不到建議')).not.toBeInTheDocument());
  expect(within(card('冷凍水餃')).getByRole('radio', { name: '冷凍' })).toBeChecked();
  // The reconciliation notice is still there.
  expect(screen.getByText('有項目暫時不能轉入')).toBeInTheDocument();
});

test('back while sending keeps the panel; once written, back and "✓ 關閉" close without asking', async () => {
  const { server, commit } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋'), bought('tofu', '豆腐')]);
  let answer!: () => void;
  server.convert = (body) => new Promise((resolve) => { answer = () => resolve(commit(body.items!)); });
  const router = open();
  await openTransfer();
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 豆腐' }));
  fireEvent.click(within(card('鮮奶')).getByRole('button', { name: '+3天' }));
  fireEvent.click(submitButton());
  await settle();
  await act(async () => { await router.navigate(-1); });
  expect(router.state.location.state).toEqual({ sheet: 'transfer' });
  expect(sheet()).toBeInTheDocument();
  // Changes during sending are ignored, as is a return from the cache.
  fireEvent.click(within(card('鮮奶')).getByRole('button', { name: '+7天' }));
  expect(within(card('鮮奶')).getByRole('button', { name: '+3天' })).toHaveAttribute('aria-pressed', 'true');
  const event = new Event('pageshow') as PageTransitionEvent;
  Object.defineProperty(event, 'persisted', { value: true });
  await act(async () => { window.dispatchEvent(event); });
  await act(async () => { answer(); });
  expect(await screen.findByText('已將 2 件食材加入庫存，還有 1 件已買項目留在採買清單')).toBeInTheDocument();
  await openTransfer();
  await act(async () => { await router.navigate(-1); });
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});

test('"✓ 關閉" right after the batch is written closes it, and the toast still tells', async () => {
  const { fetcher } = serve([bought('milk', '鮮奶'), { id: 'todo', name: '蔥', completed: false, version: 1 }]);
  open();
  await openTransfer();
  let release!: () => void;
  const realFetch = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (path: string, options: RequestInit = {}) => {
    if (options.method === 'PUT') await new Promise<void>((resolve) => { release = resolve; });
    return realFetch(path, options);
  });
  fireEvent.click(screen.getByRole('checkbox', { name: '蔥' }));
  await settle();
  fireEvent.click(submitButton());
  await waitFor(() => expect(document.getElementById('transfer-done')).toHaveFocus());
  fireEvent.click(document.getElementById('transfer-done')!);
  await settle();
  expect(await screen.findByText('已將 1 件食材加入庫存。清單同步完成後會自動更新')).toBeInTheDocument();
  await act(async () => { release(); });
});

test('closing within the 8 s still lets the late lists catch up; another household before that leaves them alone', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { fetcher, server } = serve([bought('milk', '鮮奶'), { id: 'todo', name: '蔥', completed: false, version: 1 }]);
  open();
  await openTransfer();
  let release!: () => void;
  const realFetch = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (path: string, options: RequestInit = {}) => {
    if (options.method === 'PUT') await new Promise<void>((resolve, reject) => {
      release = resolve;
      options.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
    return realFetch(path, options);
  });
  fireEvent.click(screen.getByRole('checkbox', { name: '蔥' }));
  await settle();
  fireEvent.click(submitButton());
  await waitFor(() => expect(document.getElementById('transfer-done')).toHaveFocus());
  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
  await act(async () => { release(); });
  await waitFor(() => expect(screen.queryByRole('checkbox', { name: '鮮奶' })).not.toBeInTheDocument());

  // Written, then another household while the save is stuck: told once, and nothing lands there.
  server.shopping = [bought('milk2', '鮮奶'), { id: 'todo2', name: '蔥', completed: false, version: 1 }];
  act(() => switchHousehold('other'));
  act(() => switchHousehold('home'));
  await openTransfer();
  fireEvent.click(await screen.findByRole('checkbox', { name: '蔥' }));
  await settle();
  fireEvent.click(submitButton());
  await waitFor(() => expect(document.getElementById('transfer-done')).toHaveFocus());
  act(() => switchHousehold('other'));
  expect(await screen.findByText('已將 1 件食材加入「林家的冰箱」的庫存')).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(screen.getByRole('checkbox', { name: '王家的米' })).toBeInTheDocument();
});

test('a date the browser cannot read is marked when sending', async () => {
  const { server } = serve([bought('milk', '鮮奶')]);
  open();
  await openTransfer();
  const date = within(card('鮮奶')).getByLabelText(/^到期日/, { selector: 'input' });
  Object.defineProperty(date, 'validity', { configurable: true, value: { badInput: true } });
  fireEvent.change(date, { target: { value: '' } });
  fireEvent.click(submitButton());
  expect(date).toHaveFocus();
  expect(date).toHaveAccessibleDescription(/日期無效，請重新選擇或按「不設效期」/);
  expect(server.convertCalls).toHaveLength(0);
  fireEvent.click(within(card('鮮奶')).getByRole('button', { name: '不設效期' }));
  expect(date).not.toHaveAttribute('aria-invalid');
});

test('a half-typed date in an empty input blocks sending even without a change event', async () => {
  const { server } = serve([bought('left', '蔥')]);
  open();
  await openTransfer();
  const date = within(card('蔥')).getByLabelText(/^到期日/, { selector: 'input' }) as HTMLInputElement;
  expect(date.value).toBe('');
  // The browser holds a partial date, so the value stays '' and React never reports a change.
  Object.defineProperty(date, 'validity', { configurable: true, value: { badInput: true } });
  fireEvent.click(submitButton());
  expect(date).toHaveFocus();
  expect(date).toHaveAttribute('aria-invalid', 'true');
  expect(date).toHaveAccessibleDescription(/日期無效，請重新選擇或按「不設效期」/);
  expect(server.convertCalls).toHaveLength(0);
});

test('a half-typed date cleared by hand, without a change event, no longer blocks sending', async () => {
  const { server } = serve([bought('left', '蔥')]);
  open();
  await openTransfer();
  const date = within(card('蔥')).getByLabelText(/^到期日/, { selector: 'input' }) as HTMLInputElement;
  let partial = true;
  Object.defineProperty(date, 'validity', { configurable: true, get: () => ({ badInput: partial }) });
  fireEvent.click(submitButton());
  expect(date).toHaveAttribute('aria-invalid', 'true');
  expect(server.convertCalls).toHaveLength(0);
  // The user deletes the partial entry: the value was '' and stays '', so React reports nothing.
  partial = false;
  fireEvent.click(submitButton());
  await waitFor(() => expect(server.convertCalls).toHaveLength(1));
});

test('clearing a half-typed date by hand clears its error at once, on input or on blur, and typing again marks it again', async () => {
  const { server } = serve([bought('left', '蔥'), bought('milk', '鮮奶')]);
  open();
  await openTransfer();
  await settle();
  const date = within(card('蔥')).getByLabelText(/^到期日/, { selector: 'input' }) as HTMLInputElement;
  let partial = true;
  Object.defineProperty(date, 'validity', { configurable: true, get: () => ({ badInput: partial }) });
  fireEvent.click(submitButton());
  expect(date).toHaveAttribute('aria-invalid', 'true');
  expect(within(card('蔥')).getByText('日期無效，請重新選擇或按「不設效期」')).toBeInTheDocument();
  expect(screen.getByText('有 1 件需要修正，已標在清單上。')).toBeInTheDocument();
  // The partial entry is deleted: the value was '' and stays '', so no change event, only input.
  partial = false;
  fireEvent.input(date);
  expect(date).not.toHaveAttribute('aria-invalid');
  expect(within(card('蔥')).queryByText('日期無效，請重新選擇或按「不設效期」')).not.toBeInTheDocument();
  expect(screen.queryByText('有 1 件需要修正，已標在清單上。')).not.toBeInTheDocument();
  expect(card('蔥')).not.toHaveClass('is-invalid');
  // Typing half a date again marks it again; leaving the field after clearing it clears it.
  partial = true;
  fireEvent.input(date);
  expect(date).toHaveAttribute('aria-invalid', 'true');
  expect(screen.getByText('有 1 件需要修正，已標在清單上。')).toBeInTheDocument();
  partial = false;
  fireEvent.blur(date);
  expect(date).not.toHaveAttribute('aria-invalid');
  expect(screen.queryByText('有 1 件需要修正，已標在清單上。')).not.toBeInTheDocument();
  // Nothing changed: leaving the field again keeps everything as it is.
  fireEvent.blur(date);
  expect(date).not.toHaveAttribute('aria-invalid');
  expect(server.convertCalls).toHaveLength(0);
});

test.each([
  ['400', () => new Response(null, { status: 400 })],
  ['409', () => json({ shoppingItemIds: ['left'] }, 409)],
] as const)('a half-typed date cleared without any event is sent as no date, and a %s does not bring its error back', async (_status, refuse) => {
  const { server } = serve([bought('left', '蔥')]);
  open();
  await openTransfer();
  await settle();
  const date = within(card('蔥')).getByLabelText(/^到期日/, { selector: 'input' }) as HTMLInputElement;
  let partial = true;
  Object.defineProperty(date, 'validity', { configurable: true, get: () => ({ badInput: partial }) });
  fireEvent.click(submitButton());
  expect(date).toHaveAttribute('aria-invalid', 'true');
  // Cleared with no event at all: sending asks the browser, sends no date, and keeps what it found.
  partial = false;
  server.convert = refuse;
  fireEvent.click(submitButton());
  await screen.findByRole('alert');
  expect(server.convertCalls).toHaveLength(1);
  expect(server.convertCalls[0][0]).toMatchObject({ shoppingItemId: 'left', expiresAt: null });
  expect(date).not.toHaveAttribute('aria-invalid');
  expect(within(card('蔥')).queryByText('日期無效，請重新選擇或按「不設效期」')).not.toBeInTheDocument();
  expect(screen.queryByText(/件需要修正/)).not.toBeInTheDocument();
});

test('"不設效期" clears a half-typed date the browser still holds, so sending goes ahead', async () => {
  const { server } = serve([bought('left', '蔥')]);
  open();
  await openTransfer();
  const date = within(card('蔥')).getByLabelText(/^到期日/, { selector: 'input' }) as HTMLInputElement;
  // Like a browser: a partial entry shows as '' with badInput, and writing the value discards the entry.
  let partial = true;
  const { set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!;
  Object.defineProperty(date, 'validity', { configurable: true, get: () => ({ badInput: partial }) });
  Object.defineProperty(date, 'value', { configurable: true, get: () => '', set(value: string) { partial = false; set!.call(this, value); } });
  fireEvent.click(submitButton());
  expect(date).toHaveAttribute('aria-invalid', 'true');
  expect(server.convertCalls).toHaveLength(0);
  fireEvent.click(within(card('蔥')).getByRole('button', { name: '不設效期' }));
  expect(partial).toBe(false);
  fireEvent.click(submitButton());
  await waitFor(() => expect(server.convertCalls).toHaveLength(1));
});

test('a half-typed date entered while suggestions are retried is kept and still blocks sending', async () => {
  const { server } = serve([bought('milk', '鮮奶'), bought('dump', '冷凍水餃')]);
  server.suggest = () => new Response(null, { status: 500 });
  open();
  await openTransfer();
  expect(screen.getByText('暫時拿不到建議')).toBeInTheDocument();
  let answer!: () => void;
  server.suggest = (body) => new Promise((resolve) => { answer = () => resolve(json(body.names!.map(suggestionFor))); });
  fireEvent.click(screen.getByRole('button', { name: '重新取得建議' }));
  await waitFor(() => expect(server.suggestCalls).toHaveLength(2));
  // While the retry is on its way the family starts typing a date: the value stays '' and no change event fires.
  const date = within(card('鮮奶')).getByLabelText(/^到期日/, { selector: 'input' }) as HTMLInputElement;
  Object.defineProperty(date, 'validity', { configurable: true, get: () => ({ badInput: true }) });
  await act(async () => { answer(); });
  await settle();
  // The other row takes its suggestion; the half-typed one is not replaced by the suggested date.
  expect(within(card('冷凍水餃')).getByRole('radio', { name: '冷凍' })).toBeChecked();
  expect(within(card('冷凍水餃')).getByLabelText(/^到期日/, { selector: 'input' })).toHaveValue(addDays(today, 60));
  expect(within(card('鮮奶')).getByText('依上次紀錄')).toBeInTheDocument();
  expect(date).toHaveValue('');
  fireEvent.click(submitButton());
  expect(date).toHaveFocus();
  expect(date).toHaveAttribute('aria-invalid', 'true');
  expect(date).toHaveAccessibleDescription(/日期無效，請重新選擇或按「不設效期」/);
  expect(server.convertCalls).toHaveLength(0);
});

test('a half-typed date survives moving the food away and back, and still blocks sending', async () => {
  const { server } = serve([bought('milk', '鮮奶')]);
  open();
  await openTransfer();
  await settle();
  const row = card('鮮奶');
  const date = within(row).getByLabelText(/^到期日/, { selector: 'input' }) as HTMLInputElement;
  expect(date).toHaveValue(addDays(today, 7));
  fireEvent.click(within(row).getByRole('radio', { name: '冷凍' }));
  expect(date).toHaveValue('');
  // The family starts typing a date of their own: the value stays '' and no change event fires.
  Object.defineProperty(date, 'validity', { configurable: true, get: () => ({ badInput: true }) });
  fireEvent.click(within(row).getByRole('radio', { name: '冷藏' }));
  expect(within(row).getByRole('radio', { name: '冷藏' })).toBeChecked();
  // The suggested date does not come back over the entry.
  expect(date).toHaveValue('');
  fireEvent.click(submitButton());
  expect(date).toHaveFocus();
  expect(date).toHaveAttribute('aria-invalid', 'true');
  expect(date).toHaveAccessibleDescription(/日期無效，請重新選擇或按「不設效期」/);
  expect(server.convertCalls).toHaveLength(0);
});

test('a half-typed date survives unchecking and rechecking its row, and still blocks sending until a date is set', async () => {
  const { server } = serve([bought('milk', '鮮奶'), bought('left', '蔥')]);
  open();
  await openTransfer();
  await settle();
  const check = within(card('鮮奶')).getByRole('checkbox', { name: /轉入/ });
  const typed = within(card('鮮奶')).getByLabelText(/^到期日/, { selector: 'input' }) as HTMLInputElement;
  // The family starts typing a date: the value stays '' and no change event fires; then they uncheck the row.
  let partial = true;
  Object.defineProperty(typed, 'validity', { configurable: true, get: () => ({ badInput: partial }) });
  fireEvent.click(check);
  // Unchecked, the fields collapse but stay mounted (hidden): only the checkbox, the name and the note show.
  expect(typed).toBeInTheDocument();
  expect(typed).not.toBeVisible();
  expect(within(card('鮮奶')).queryByRole('textbox', { name: '品名' })).not.toBeInTheDocument();
  expect(within(card('鮮奶')).getByText('不轉入，留在採買清單')).toBeVisible();
  expect(within(card('鮮奶')).queryByRole('group', { name: /到期日/ })).not.toBeInTheDocument();
  fireEvent.click(check);
  // The same input comes back, still holding the family's half-typed entry, still invalid.
  const date = within(card('鮮奶')).getByLabelText(/^到期日/, { selector: 'input' }) as HTMLInputElement;
  expect(date).toBe(typed);
  expect(date).toBeVisible();
  expect(date.validity.badInput).toBe(true);
  fireEvent.click(submitButton());
  expect(date).toHaveFocus();
  expect(date).toHaveAttribute('aria-invalid', 'true');
  expect(date).toHaveAccessibleDescription(/日期無效，請重新選擇或按「不設效期」/);
  expect(server.convertCalls).toHaveLength(0);
  // Finishing the date clears it.
  partial = false;
  fireEvent.change(date, { target: { value: addDays(today, 5) } });
  expect(date).not.toHaveAttribute('aria-invalid');
  fireEvent.click(submitButton());
  await waitFor(() => expect(server.convertCalls).toHaveLength(1));
});

test('a half-typed date survives 全部取消勾選 then 全選, and still blocks sending and asks before closing', async () => {
  const { server } = serve([bought('milk', '鮮奶'), bought('left', '蔥')]);
  open();
  await openTransfer();
  await settle();
  const typed = within(card('蔥')).getByLabelText(/^到期日/, { selector: 'input' }) as HTMLInputElement;
  Object.defineProperty(typed, 'validity', { configurable: true, get: () => ({ badInput: true }) });
  fireEvent.click(screen.getByRole('button', { name: '全部取消勾選' }));
  expect(typed).not.toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '全選' }));
  const date = within(card('蔥')).getByLabelText(/^到期日/, { selector: 'input' }) as HTMLInputElement;
  expect(date).toBe(typed);
  expect(date).toBeVisible();
  expect(within(card('鮮奶')).getByLabelText(/^到期日/, { selector: 'input' })).not.toHaveAttribute('aria-invalid');
  fireEvent.click(submitButton());
  expect(date).toHaveFocus();
  expect(date).toHaveAttribute('aria-invalid', 'true');
  expect(server.convertCalls).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(screen.getByText('剛剛的修改還沒入庫，關閉就會放棄（採買清單不會變）。')).toBeInTheDocument();
});

test('a half-typed date survives 略過衝突列 and rechecking; unchecked again it is neither checked nor sent', async () => {
  const { server } = serve([bought('milk', '鮮奶'), { id: 'new', name: '新的', completed: true }]);
  open();
  await openTransfer();
  await settle();
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 新的' }));
  server.convert = () => new Response(null, { status: 409 });
  fireEvent.click(submitButton());
  await screen.findByText(/剛被家人改過/);
  fireEvent.click(screen.getByRole('button', { name: '重新整理採買清單' }));
  await screen.findByText('採買清單已更新，你的修改都保留了');
  // The item without a version can be checked, but only skipped to send the rest.
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 新的' }));
  const typed = within(card('新的')).getByLabelText(/^到期日/, { selector: 'input' }) as HTMLInputElement;
  Object.defineProperty(typed, 'validity', { configurable: true, get: () => ({ badInput: true }) });
  fireEvent.click(screen.getByRole('button', { name: '略過這 1 件，繼續確認' }));
  const check = within(card('新的')).getByRole('checkbox', { name: /轉入/ });
  expect(check).not.toBeChecked();
  expect(typed).toBeInTheDocument();
  expect(typed).not.toBeVisible();
  fireEvent.click(check);
  // The same input comes back, still holding the half-typed entry.
  expect(within(card('新的')).getByLabelText(/^到期日/, { selector: 'input' })).toBe(typed);
  expect(typed).toBeVisible();
  expect(typed.validity.badInput).toBe(true);
  // Unchecked again, it is neither checked nor sent: the rest goes ahead.
  fireEvent.click(check);
  server.convert = null;
  fireEvent.click(submitButton());
  await waitFor(() => expect(server.convertCalls).toHaveLength(2));
  expect(server.convertCalls[1].map((item) => item.shoppingItemId)).toEqual(['milk']);
});

test('a half-typed date as the only change still asks before closing, by button or by back', async () => {
  serve([bought('left', '蔥')]);
  const router = open();
  await openTransfer();
  await settle();
  const date = within(card('蔥')).getByLabelText(/^到期日/, { selector: 'input' }) as HTMLInputElement;
  Object.defineProperty(date, 'validity', { configurable: true, get: () => ({ badInput: true }) });
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(screen.getByText('剛剛的修改還沒入庫，關閉就會放棄（採買清單不會變）。')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '留下' })).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: '留下' }));
  expect(screen.queryByRole('button', { name: '放棄並關閉' })).not.toBeInTheDocument();
  // The phone's back button asks too, and the panel stays.
  await act(async () => { await router.navigate(-1); });
  expect(screen.getByRole('button', { name: '放棄並關閉' })).toBeInTheDocument();
  expect(router.state.location.state).toEqual({ sheet: 'transfer' });
  expect(screen.getByRole('dialog')).toBeInTheDocument();
});

test('"留下" while the list is being read again goes to the title; "查看庫存" without changes leaves at once', async () => {
  const { server } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋')]);
  server.convert = () => new Response(null, { status: 409 });
  open();
  await openTransfer();
  fireEvent.click(within(card('鮮奶')).getByRole('button', { name: '+3天' }));
  fireEvent.click(submitButton());
  await screen.findByText(/剛被家人改過/);
  fireEvent.keyDown(document, { key: 'Escape' });
  let answer!: () => void;
  server.shoppingGet = () => new Promise((resolve) => { answer = () => resolve(json(server.shopping)); });
  fireEvent.click(screen.getByRole('button', { name: '重新整理採買清單' }));
  await settle();
  fireEvent.click(screen.getByRole('button', { name: '留下' }));
  expect(screen.getByRole('heading', { name: '確認轉入庫存' })).toHaveFocus();
  server.shoppingGet = null;
  server.shopping = [bought('eggs', '土雞蛋')];
  await act(async () => { answer(); });
  // Pending from an earlier... none: so no inventory link yet. Close cleanly and try "查看庫存" without changes.
  cleanup();
  const second = serve([bought('milk', '鮮奶')]);
  second.server.convert = () => new Response(null, { status: 500 });
  open();
  await openTransfer();
  fireEvent.click(submitButton());
  await screen.findByText('無法確認是否已入庫');
  fireEvent.click(screen.getByRole('button', { name: '重新確認' }));
  fireEvent.click(await screen.findByRole('button', { name: '查看庫存' }));
  await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: '庫存' })).toHaveFocus());
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

test('once written but still waiting on the lists, back closes without asking; another household then leaves them alone', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { fetcher } = serve([bought('milk', '鮮奶'), { id: 'todo', name: '蔥', completed: false, version: 1 }]);
  const router = open();
  await openTransfer();
  const realFetch = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (path: string, options: RequestInit = {}) => {
    if (options.method === 'PUT') await new Promise<void>((_resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
    return realFetch(path, options);
  });
  fireEvent.click(screen.getByRole('checkbox', { name: '蔥' }));
  await settle();
  fireEvent.click(submitButton());
  await waitFor(() => expect(document.getElementById('transfer-done')).toHaveFocus());
  await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
  await act(async () => { await router.navigate(-1); });
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  act(() => switchHousehold('other'));
  expect(await screen.findByRole('checkbox', { name: '王家的米' })).toBeInTheDocument();
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(screen.queryByRole('checkbox', { name: '鮮奶' })).not.toBeInTheDocument();
});

test('the same item sent twice without an answer still counts once as unsure', async () => {
  const { server } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋')]);
  server.convert = () => new Response(null, { status: 503 });
  open();
  await openTransfer();
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 土雞蛋' }));
  fireEvent.click(submitButton());
  await screen.findByText('無法確認是否已入庫');
  fireEvent.click(screen.getByRole('button', { name: '重新確認' }));
  await screen.findByText('項目目前仍在採買清單');
  // The same milk again, and again no answer: two attempts, one item.
  fireEvent.click(submitButton());
  await screen.findByText('無法確認是否已入庫');
  expect(server.convertCalls.map((items) => items.map((item) => item.shoppingItemId))).toEqual([['milk'], ['milk']]);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('button', { name: '放棄並關閉' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(screen.getByText('有 1 件上次轉入的結果還無法確認，轉入前請先到「庫存」查看是否已加入。')).toBeInTheDocument();
});

test('asking for suggestions again never unlocks the panel once sending or reading again has started', async () => {
  const { server } = serve([bought('milk', '鮮奶'), bought('dump', '冷凍水餃')]);
  server.suggest = () => new Response(null, { status: 500 });
  open();
  await openTransfer();
  expect(screen.getByText('暫時拿不到建議')).toBeInTheDocument();
  const unchanged = () => {
    expect(within(card('冷凍水餃')).getByRole('radio', { name: '冷藏' })).toBeChecked();
    expect(within(card('冷凍水餃')).queryByText('系統建議')).not.toBeInTheDocument();
  };

  // A retry is on its way when "確認入庫" is pressed: it is cancelled and its late answer is ignored.
  let answer!: () => void;
  let retrySignal: AbortSignal | null | undefined;
  server.suggest = (body, signal) => { retrySignal = signal; return new Promise((resolve) => { answer = () => resolve(json(body.names!.map(suggestionFor))); }); };
  fireEvent.click(screen.getByRole('button', { name: '重新取得建議' }));
  await waitFor(() => expect(server.suggestCalls).toHaveLength(2));
  let fail!: () => void;
  server.convert = () => new Promise((_resolve, reject) => { fail = () => reject(new TypeError('offline')); });
  fireEvent.click(submitButton());
  await waitFor(() => expect(server.convertCalls).toHaveLength(1));
  expect(retrySignal!.aborted).toBe(true);
  await act(async () => { answer(); });
  await settle();
  expect(screen.getByText('正在加入庫存，請稍候…')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '重新取得建議' })).toBeDisabled();
  unchanged();
  expect(server.convertCalls[0].find((item) => item.shoppingItemId === 'dump')).toMatchObject({ location: 'fridge', expiresAt: null });

  await act(async () => { fail(); });
  expect(await screen.findByText(/連線中斷了。/)).toBeInTheDocument();
  await act(async () => { window.dispatchEvent(new Event('online')); });
  unchanged();

  // A retry answering while the lists are read again leaves the panel reading.
  server.suggest = (body) => new Promise((resolve) => { answer = () => resolve(json(body.names!.map(suggestionFor))); });
  fireEvent.click(screen.getByRole('button', { name: '重新取得建議' }));
  await waitFor(() => expect(server.suggestCalls).toHaveLength(3));
  let read!: () => void;
  server.shoppingGet = () => new Promise((resolve) => { read = () => resolve(json(server.shopping)); });
  await waitFor(() => expect(screen.getByRole('button', { name: '重新確認' })).not.toHaveAttribute('aria-disabled'));
  fireEvent.click(screen.getByRole('button', { name: '重新確認' }));
  await waitFor(() => expect(read).toBeTypeOf('function'));
  await act(async () => { answer(); });
  await settle();
  expect(screen.getByText('正在重新讀取採買清單與庫存…')).toBeInTheDocument();
  unchanged();
  server.shoppingGet = null;
  await act(async () => { read(); });
  expect(await screen.findByText('項目目前仍在採買清單')).toBeInTheDocument();
  unchanged();
});

test('a suggestion retry on its way when the list is read again never lands on the item that is left', async () => {
  const { server } = serve([bought('dump', '冷凍水餃'), bought('tofu', '豆腐')]);
  server.suggest = () => new Response(null, { status: 500 });
  server.convert = () => new Response(null, { status: 502 });
  open();
  await openTransfer();
  fireEvent.click(submitButton());
  expect(await screen.findByRole('alert')).toHaveTextContent('無法確認是否已入庫');
  const untouched = () => {
    expect(within(card('豆腐')).getByRole('radio', { name: '冷藏' })).toBeChecked();
    expect(within(card('豆腐')).queryByText('系統建議')).not.toBeInTheDocument();
    expect(within(card('豆腐')).getByLabelText(/^到期日/, { selector: 'input' })).toHaveValue('');
  };

  // A retry asks for both items; before it answers, reading again finds the first one gone.
  let answer!: () => void;
  let retrySignal: AbortSignal | null | undefined;
  server.suggest = (body, signal) => { retrySignal = signal; return new Promise((resolve) => { answer = () => resolve(json(body.names!.map(suggestionFor))); }); };
  fireEvent.click(screen.getByRole('button', { name: '重新取得建議' }));
  await waitFor(() => expect(server.suggestCalls.at(-1)!.names).toEqual(['冷凍水餃', '豆腐']));
  server.shopping = server.shopping.filter((item) => item.id !== 'dump');
  fireEvent.click(screen.getByRole('button', { name: '重新確認' }));
  expect(retrySignal!.aborted).toBe(true);
  expect(await screen.findByText('部分項目已不在已買清單')).toBeInTheDocument();
  expect(screen.queryByRole('checkbox', { name: '轉入 冷凍水餃' })).not.toBeInTheDocument();
  // The late answer for the removed item (the freezer, 60 days) is ignored.
  await act(async () => { answer(); });
  await settle();
  untouched();
});

test('a suggestion answer for a list that changed meanwhile is matched by item, not by position', async () => {
  const { server } = serve([bought('dump', '冷凍水餃'), bought('tofu', '豆腐')]);
  server.suggest = () => new Response(null, { status: 500 });
  open();
  await openTransfer();
  // A retry asks for both items; meanwhile a quiet read (back from the cache) drops the first one.
  let answer!: () => void;
  server.suggest = (body) => new Promise((resolve) => { answer = () => resolve(json(body.names!.map(suggestionFor))); });
  fireEvent.click(screen.getByRole('button', { name: '重新取得建議' }));
  await waitFor(() => expect(server.suggestCalls).toHaveLength(2));
  server.shopping = server.shopping.filter((item) => item.id !== 'dump');
  await act(async () => { window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })); });
  expect(await screen.findByText('採買清單已重新確認，你的修改都保留了')).toBeInTheDocument();
  expect(screen.queryByRole('checkbox', { name: '轉入 冷凍水餃' })).not.toBeInTheDocument();
  await act(async () => { answer(); });
  await waitFor(() => expect(screen.queryByText('暫時拿不到建議')).not.toBeInTheDocument());
  // 豆腐 gets its own answer (none), never 冷凍水餃's freezer and 60 days.
  expect(within(card('豆腐')).getByRole('radio', { name: '冷藏' })).toBeChecked();
  expect(within(card('豆腐')).getByLabelText(/^到期日/, { selector: 'input' })).toHaveValue('');
});

test('rechecking after no answer reports items the family set back to "to buy" as no longer bought, never as still there', async () => {
  const { server } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋')]);
  server.convert = () => new Response(null, { status: 502 });
  open();
  await openTransfer();
  fireEvent.click(submitButton());
  expect(await screen.findByRole('alert')).toHaveTextContent('無法確認是否已入庫');
  // Another member moves every sent item back to the to-buy list.
  server.shopping = server.shopping.map((item) => ({ ...item, completed: false, version: item.version! + 1 }));
  fireEvent.click(screen.getByRole('button', { name: '重新確認' }));
  expect(await screen.findByText('部分項目已不在已買清單')).toBeInTheDocument();
  expect(screen.getByText('「鮮奶」「土雞蛋」已不在已買清單，這次不會轉入。')).toBeInTheDocument();
  expect(screen.getByText('這些項目都已經不在已買清單了。')).toBeInTheDocument();
  expect(screen.queryByText('項目目前仍在採買清單')).not.toBeInTheDocument();
  expect(screen.queryByText(/再按一次「確認入庫」/)).not.toBeInTheDocument();
  expect(screen.queryByText(/失敗|沒有入庫/)).not.toBeInTheDocument();
  expect(screen.queryByRole('checkbox', { name: '轉入 鮮奶' })).not.toBeInTheDocument();
  expect(document.getElementById('transfer-submit')).toBeNull();
});

test('the shopping list shows its empty state while the last transferred items wait for a running save', async () => {
  const { fetcher } = serve([bought('milk', '鮮奶')]);
  open();
  await openTransfer();
  let release!: () => void;
  const realFetch = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (path: string, options: RequestInit = {}) => {
    if (options.method === 'POST' && path.endsWith('/shopping')) {
      await new Promise<void>((resolve) => { release = resolve; });
      return json({ ...JSON.parse(options.body as string), id: 'new', version: 1 });
    }
    return realFetch(path, options);
  });
  // Adding an item starts a save that holds the list back until it answers.
  fireEvent.change(screen.getByRole('textbox', { name: '新增採買項目' }), { target: { value: '蔥' } });
  fireEvent.submit(screen.getByRole('textbox', { name: '新增採買項目' }).closest('form')!);
  await settle();
  fireEvent.click(submitButton());
  await waitFor(() => expect(document.getElementById('transfer-done')).toHaveFocus());
  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(screen.queryByRole('checkbox', { name: '鮮奶' })).not.toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '採買清單是空的' })).toBeInTheDocument();
  await act(async () => { release(); });
  await settle();
});

const inventoryReads = (fetcher: ReturnType<typeof serve>['fetcher']) =>
  fetcher.mock.calls.filter(([path, options]) => path === '/api/households/home/inventory' && ((options as RequestInit | undefined)?.method ?? 'GET') === 'GET').length;

test('DR-01: food the response lists without a comparable version keeps the listed row, and the inventory is read again', async () => {
  const tea: FoodItem = { id: 'tea', name: '綠茶', quantity: 1, unit: '瓶', location: 'fridge', category: 'other', expiresAt: null, createdAt: '', status: 'active' };
  const { server, fetcher } = serve([bought('milk', '鮮奶')], [tea]);
  // The batch answers with a row for an ID the inventory already lists without a version.
  server.convert = () => json({ createdInventoryItems: [{ ...tea, name: '舊綠茶', quantity: 9, version: 1 }], deletedShoppingItemIds: ['milk'] });
  open('/inventory');
  expect(await screen.findByText('綠茶')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('link', { name: '採買' }));
  await openTransfer();
  const before = inventoryReads(fetcher);
  fireEvent.click(submitButton());
  expect(await screen.findByText('已將 1 件食材加入庫存')).toBeInTheDocument();
  await settle();
  // The applied change's own reread plus the corrective one for the versions that could not be compared.
  await waitFor(() => expect(inventoryReads(fetcher)).toBeGreaterThanOrEqual(before + 2));
  fireEvent.click(screen.getByRole('link', { name: '庫存' }));
  expect(await screen.findByText('綠茶')).toBeInTheDocument();
  expect(screen.queryByText('舊綠茶')).not.toBeInTheDocument();
  expect(document.querySelectorAll('[data-food-id="tea"]')).toHaveLength(1);
});

test('DR-02: a success while an older batch is unresolved schedules the 5/15/30 s rereads at once, even while a save is stuck', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { server, fetcher } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋'), { id: 'todo', name: '蔥', completed: false, version: 1 }]);
  server.convert = () => { throw new TypeError('offline'); };
  open();
  await openTransfer();
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 土雞蛋' }));
  fireEvent.click(submitButton());
  expect(await screen.findByText(/連線中斷了。/)).toBeInTheDocument();
  await act(async () => { window.dispatchEvent(new Event('online')); });
  fireEvent.click(await screen.findByRole('button', { name: '重新確認' }));
  expect(await screen.findByText('項目目前仍在採買清單')).toBeInTheDocument();
  // A shopping save hangs from now on: the batch's shopping change has to wait for it.
  let release!: () => void;
  const realFetch = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (path: string, options: RequestInit = {}) => {
    if (path.includes('/shopping/item') && options.method === 'PUT') await new Promise<void>((resolve) => { release = resolve; });
    return realFetch(path, options);
  });
  fireEvent.click(screen.getByRole('checkbox', { name: '蔥' }));
  await settle();
  server.convert = null;
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 鮮奶' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 土雞蛋' }));
  const timers = vi.spyOn(globalThis, 'setTimeout');
  fireEvent.click(submitButton());
  await waitFor(() => expect(document.getElementById('transfer-done')).toHaveFocus());
  // Scheduled right at the 200, not after the stuck save.
  const delays = timers.mock.calls.map(([, delay]) => delay);
  expect(delays).toEqual(expect.arrayContaining([5000, 15_000, 30_000]));
  timers.mockRestore();
  const before = inventoryReads(fetcher);
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(inventoryReads(fetcher)).toBeGreaterThan(before);
  // Another household cancels the rest: nothing more is read for this one.
  const cleared = vi.spyOn(globalThis, 'clearTimeout');
  act(() => switchHousehold('other'));
  expect(cleared.mock.calls.length).toBeGreaterThanOrEqual(3);
  cleared.mockRestore();
  const afterSwitch = inventoryReads(fetcher);
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(inventoryReads(fetcher)).toBe(afterSwitch);
  await act(async () => { release(); });
});

test('DR-03: two batches waiting at once each keep their own count; the inventory merge ending clears them', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const tea: FoodItem = { id: 'tea', name: '綠茶', quantity: 1, unit: '瓶', location: 'fridge', category: 'other', expiresAt: null, createdAt: '', status: 'active', version: 1 };
  const { server, fetcher } = serve([bought('milk', '鮮奶'), bought('eggs', '土雞蛋'), bought('tofu', '豆腐'), { id: 'todo', name: '蔥', completed: false, version: 1 }], [tea]);
  let releaseInventory!: () => void;
  let releaseShopping!: () => void;
  const realFetch = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (path: string, options: RequestInit = {}) => {
    if (path.includes('/inventory/item') && options.method === 'PUT') {
      await new Promise<void>((resolve) => { releaseInventory = resolve; });
      const consumed = { ...tea, status: 'consumed', version: 2 } as FoodItem;
      server.inventory = server.inventory.map((item) => item.id === tea.id ? consumed : item);
      return json(consumed);
    }
    if (path.includes('/shopping/item') && options.method === 'PUT') await new Promise<void>((resolve) => { releaseShopping = resolve; });
    return realFetch(path, options);
  });
  // An inventory save hangs.
  open('/inventory');
  fireEvent.click(await screen.findByRole('button', { name: '用掉 綠茶' }));
  fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
  await settle();
  fireEvent.click(screen.getByRole('link', { name: '採買' }));
  // First batch: 鮮奶 only, waiting for the inventory save.
  await openTransfer();
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 土雞蛋' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '轉入 豆腐' }));
  fireEvent.click(submitButton());
  await waitFor(() => expect(document.getElementById('transfer-done')).toHaveFocus());
  await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  // Second batch: 2 items, waiting for the inventory save and for a shopping save that hangs too.
  await openTransfer();
  fireEvent.click(screen.getByRole('checkbox', { name: '蔥' }));
  await settle();
  fireEvent.click(submitButton());
  await waitFor(() => expect(document.getElementById('transfer-done')).toHaveFocus());
  await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  fireEvent.click(screen.getAllByRole('button', { name: '查看庫存' })[0]);
  // Both batches count: the second does not replace the first.
  expect(await screen.findByText('剛轉入的 3 件還在同步')).toBeInTheDocument();
  // The inventory save ends: both batches' food is in the inventory now, so neither is still syncing there, even though
  // the second batch's shopping save still hangs (§3.10 point 6).
  await act(async () => { releaseInventory(); });
  await settle();
  // (The "用掉" panel's own late close steps back a page, as in the test above.)
  fireEvent.click(screen.getByRole('link', { name: '庫存' }));
  await screen.findByText('土雞蛋');
  expect(document.getElementById('inv-syncing')).not.toBeInTheDocument();
  await act(async () => { releaseShopping(); });
  await settle();
  expect(document.getElementById('inv-syncing')).not.toBeInTheDocument();
});

test('P2: the inventory stops saying it is syncing once its own merge settles, while the shopping save still hangs', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const tea: FoodItem = { id: 'tea', name: '綠茶', quantity: 1, unit: '瓶', location: 'fridge', category: 'other', expiresAt: null, createdAt: '', status: 'active', version: 1 };
  const { server, fetcher } = serve([bought('milk', '鮮奶'), { id: 'todo', name: '蔥', completed: false, version: 1 }], [tea]);
  let releaseInventory!: () => void;
  const realFetch = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (path: string, options: RequestInit = {}) => {
    if (path.includes('/inventory/item') && options.method === 'PUT') {
      await new Promise<void>((resolve) => { releaseInventory = resolve; });
      const consumed = { ...tea, status: 'consumed', version: 2 } as FoodItem;
      server.inventory = server.inventory.map((item) => item.id === tea.id ? consumed : item);
      return json(consumed);
    }
    // The shopping save never ends.
    if (path.includes('/shopping/item') && options.method === 'PUT') await new Promise<void>(() => undefined);
    return realFetch(path, options);
  });
  open('/inventory');
  fireEvent.click(await screen.findByRole('button', { name: '用掉 綠茶' }));
  fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
  await settle();
  fireEvent.click(screen.getByRole('link', { name: '採買' }));
  await openTransfer();
  fireEvent.click(screen.getByRole('checkbox', { name: '蔥' }));
  await settle();
  fireEvent.click(submitButton());
  await waitFor(() => expect(document.getElementById('transfer-done')).toHaveFocus());
  // Both saves outlast the deadline: both changes are deferred.
  await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  fireEvent.click(screen.getAllByRole('button', { name: '查看庫存' })[0]);
  expect(await screen.findByText('剛轉入的 1 件還在同步')).toBeInTheDocument();
  // Only the inventory save ends: its deferred merge settles and shows the food.
  await act(async () => { releaseInventory(); });
  await settle();
  fireEvent.click(screen.getByRole('link', { name: '庫存' }));
  expect(await screen.findByText('鮮奶')).toBeInTheDocument();
  expect(document.getElementById('inv-syncing')).not.toBeInTheDocument();
});

test('DR-03: switching households clears every batch still syncing', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const tea: FoodItem = { id: 'tea', name: '綠茶', quantity: 1, unit: '瓶', location: 'fridge', category: 'other', expiresAt: null, createdAt: '', status: 'active', version: 1 };
  const { fetcher } = serve([bought('milk', '鮮奶')], [tea]);
  const realFetch = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (path: string, options: RequestInit = {}) => {
    if (path.includes('/inventory/item') && options.method === 'PUT') await new Promise<void>(() => undefined);
    return realFetch(path, options);
  });
  open('/inventory');
  fireEvent.click(await screen.findByRole('button', { name: '用掉 綠茶' }));
  fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
  await settle();
  fireEvent.click(screen.getByRole('link', { name: '採買' }));
  await openTransfer();
  fireEvent.click(submitButton());
  await waitFor(() => expect(document.getElementById('transfer-done')).toHaveFocus());
  await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  fireEvent.click(screen.getAllByRole('button', { name: '查看庫存' })[0]);
  expect(await screen.findByText('剛轉入的 1 件還在同步')).toBeInTheDocument();
  act(() => switchHousehold('other'));
  act(() => switchHousehold('home'));
  await settle();
  expect(document.getElementById('inv-syncing')).not.toBeInTheDocument();
});

test('DR-05: offline, "重新取得建議" keeps its focus, says why, sends nothing, and unlocks when back online', async () => {
  const { server } = serve([bought('dump', '冷凍水餃')]);
  server.suggest = () => new Response(null, { status: 500 });
  open();
  await openTransfer();
  const retry = screen.getByRole('button', { name: '重新取得建議' });
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  expect(retry).toHaveAttribute('aria-disabled', 'true');
  expect(retry).not.toBeDisabled();
  expect(retry).toHaveAccessibleDescription(/目前離線/);
  server.suggest = null;
  const asked = server.suggestCalls.length;
  retry.focus();
  fireEvent.click(retry);
  await settle();
  expect(server.suggestCalls).toHaveLength(asked);
  expect(retry).toHaveFocus();
  expect(await screen.findByText('目前離線，內容已保留，連線後可轉入庫存。')).toBeInTheDocument();
  expect(screen.getByText('暫時拿不到建議')).toBeInTheDocument();
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await waitFor(() => expect(retry).not.toHaveAttribute('aria-disabled'));
  fireEvent.click(retry);
  await waitFor(() => expect(screen.queryByText('暫時拿不到建議')).not.toBeInTheDocument());
  expect(server.suggestCalls).toHaveLength(asked + 1);
});

test('DR-07: once the suggestions fill the draft, a polite region says so once, also when every item has a date', async () => {
  const { server } = serve([bought('milk', '鮮奶'), bought('dump', '冷凍水餃')]);
  open();
  fireEvent.click(await dock());
  const region = document.getElementById('transfer-ready-live')!;
  expect(region).toHaveAttribute('aria-live', 'polite');
  expect(region).toHaveClass('sr-only');
  expect(region).toHaveTextContent(/^$/);
  await waitFor(() => expect(document.getElementById('transfer-body')).toHaveAttribute('aria-busy', 'false'));
  expect(region).toHaveTextContent('已帶入 2 件的建議，0 件還沒設到期日');
  expect(document.getElementById('transfer-foot-msg')).toHaveTextContent(/^$/);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

  // With items without a date: the footer still shows its summary, left out of its live region until the draft changes.
  server.shopping = [bought('milk', '鮮奶'), bought('eggs', '土雞蛋')];
  act(() => switchHousehold('other'));
  act(() => switchHousehold('home'));
  await openTransfer();
  const note = document.getElementById('transfer-ready-live')!;
  expect(note).toHaveTextContent('已帶入 2 件的建議，1 件還沒設到期日');
  const foot = document.getElementById('transfer-foot-msg')!;
  expect(foot).toHaveTextContent('1 件還沒設到期日，也可以直接入庫，之後再補。');
  expect(foot.querySelector('[aria-hidden="true"]')).toHaveTextContent('1 件還沒設到期日');
  fireEvent.click(within(card('鮮奶')).getByRole('button', { name: '不設效期' }));
  expect(foot).toHaveTextContent('1 件還沒設到期日，也可以直接入庫，之後再補。');
  expect(foot.querySelector('[aria-hidden="true"]')).toBeNull();
  // Said once: later changes leave the note as it was.
  fireEvent.click(within(card('土雞蛋')).getByRole('button', { name: '+3天' }));
  expect(note).toHaveTextContent('已帶入 2 件的建議，1 件還沒設到期日');
  expect(document.querySelectorAll('#transfer-ready-live')).toHaveLength(1);
});

test('DR-07: suggestions that failed and then come back on asking again are not announced as the first fill', async () => {
  const { server } = serve([bought('eggs', '土雞蛋')]);
  server.suggest = () => new Response(null, { status: 500 });
  open();
  await openTransfer();
  expect(document.getElementById('transfer-ready-live')).toHaveTextContent(/^$/);
  server.suggest = null;
  fireEvent.click(screen.getByRole('button', { name: '重新取得建議' }));
  await waitFor(() => expect(screen.queryByText('暫時拿不到建議')).not.toBeInTheDocument());
  expect(document.getElementById('transfer-ready-live')).toHaveTextContent(/^$/);
  expect(document.getElementById('transfer-foot-msg')!.querySelector('[aria-hidden="true"]')).toBeNull();
});

test('DR-09: a suggestion retry answering while closing asks never takes focus from the confirmation', async () => {
  const { server } = serve([bought('milk', '鮮奶'), bought('dump', '冷凍水餃')]);
  server.suggest = () => new Response(null, { status: 500 });
  open();
  await openTransfer();
  fireEvent.click(within(card('鮮奶')).getByRole('button', { name: '+3天' }));
  let answer!: () => void;
  server.suggest = (body) => new Promise((resolve) => { answer = () => resolve(json(body.names!.map(suggestionFor))); });
  const retry = screen.getByRole('button', { name: '重新取得建議' });
  retry.focus();
  fireEvent.click(retry);
  await settle();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(screen.getByRole('button', { name: '留下' })).toHaveFocus();
  await act(async () => { answer(); });
  await waitFor(() => expect(screen.queryByText('暫時拿不到建議')).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: '留下' })).toHaveFocus();
  expect(screen.getByRole('button', { name: '全部取消勾選' })).not.toHaveFocus();
  expect(within(card('冷凍水餃')).getByRole('radio', { name: '冷凍' })).toBeChecked();
});

test('DR-09: the retry button holding focus while closing asks hands it to "留下" when it goes', async () => {
  const { server } = serve([bought('milk', '鮮奶')]);
  server.suggest = () => new Response(null, { status: 500 });
  open();
  await openTransfer();
  fireEvent.click(within(card('鮮奶')).getByRole('button', { name: '+3天' }));
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(screen.getByRole('button', { name: '留下' })).toHaveFocus();
  let answer!: () => void;
  server.suggest = (body) => new Promise((resolve) => { answer = () => resolve(json(body.names!.map(suggestionFor))); });
  const retry = screen.getByRole('button', { name: '重新取得建議' });
  retry.focus();
  fireEvent.click(retry);
  await settle();
  await act(async () => { answer(); });
  await waitFor(() => expect(screen.queryByText('暫時拿不到建議')).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: '留下' })).toHaveFocus();
});

test('DR-08: on desktop the sticky entry keeps 24px and rises above the toast and the update prompt', () => {
  const desktop = [...styles.matchAll(/@media \(min-width: 960px\) \{([\s\S]*?)\n\}/g)].map((match) => match[1]).join('\n');
  const rule = (selector: string) => new RegExp(`(^|\\n)\\s*${selector.replace(/\./g, '\\.')} \\{ bottom: ([^;]+);`).exec(desktop)?.[2];
  const base = rule('.transfer-dock');
  expect(base).toBeDefined();
  for (const part of ['var(--s5)', 'var(--toast-h)', 'var(--update-h)', 'var(--float-gap)']) expect(base).toContain(part);
  const withUpdate = rule('.shell.update-visible .transfer-dock');
  for (const part of ['var(--s5)', 'var(--toast-h)', 'var(--update-h)', 'var(--s3)']) expect(withUpdate).toContain(part);
  // Nothing else on desktop puts it back at a bare 24px.
  expect(styles).not.toMatch(/\.transfer-dock \{ bottom: var\(--s5\); \}/);
});
