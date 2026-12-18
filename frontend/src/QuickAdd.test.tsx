// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { Shell, useLists } from './Shell';
import styles from './styles.css?raw';

const inventory = '/api/households/home/inventory';
const shopping = '/api/households/home/shopping';
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const rice = { id: 'rice', name: '白米', quantity: 1, unit: '包', location: 'pantry', category: 'staple',
  expiresAt: null, status: 'active', version: 1, createdAt: '2026-12-01T00:00:00.000Z' };

function HouseholdLists() {
  const lists = useLists({ householdId: 'home', code: '' });
  return <Shell lists={lists} householdName="台中家" unset={null} household={null} />;
}
function renderAt(path: string) {
  const router = createMemoryRouter([{ path: '*', element: <HouseholdLists /> }], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}
const fab = () => document.querySelector<HTMLButtonElement>('.fab')!;
const panel = () => screen.getByRole('dialog', { name: '加入食材' });
const nameField = () => screen.getByLabelText('食材名稱');
const posts = (fetcher: ReturnType<typeof vi.fn>) =>
  fetcher.mock.calls.filter(([path, options]) => path === inventory && (options as RequestInit | undefined)?.method === 'POST');

/** A household whose inventory server keeps what is posted; `respond` can delay or fail a POST. */
function household(records: object[] = [rice], respond?: (item: Record<string, unknown>, count: number) => Promise<Response | undefined> | Response | undefined) {
  let count = 0;
  const fetcher = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === inventory && options?.method === 'POST') {
      const item = JSON.parse(options.body as string);
      const custom = await respond?.(item, ++count);
      if (custom) return custom;
      const saved = { ...item, id: `server-${count}`, version: 1 };
      records = [saved, ...records];
      return json(saved, 201);
    }
    if (path === inventory) return json(records);
    if (path === shopping) return json([]);
    throw new Error(path);
  });
  vi.stubGlobal('fetch', fetcher);
  return { fetcher, store: (item: object) => { records = [item, ...records]; } };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('the "+" opens the add panel on the current page and closing it returns focus to the "+"', async () => {
  household();
  const user = userEvent.setup();
  const router = renderAt('/today');
  await screen.findByText('今天沒有快到期的食材。');

  await user.click(fab());
  expect(router.state.location.pathname).toBe('/today');
  expect(router.state.location.state).toEqual({ sheet: 'add' });
  expect(panel()).toBeInTheDocument();
  expect(nameField()).toHaveFocus();
  expect(screen.getByRole('button', { name: '加入清單' })).toBeDisabled();
  expect(fab()).toHaveAttribute('hidden');

  await user.click(within(panel()).getByRole('button', { name: '關閉' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(router.state.location.state).toBeNull();
  expect(fab()).toHaveFocus();
});

test('a matching name fills suggestions and a manually picked date survives later name changes', async () => {
  household();
  const user = userEvent.setup();
  renderAt('/today');
  await screen.findByText('今天沒有快到期的食材。');
  await user.click(fab());
  await user.type(nameField(), '鮮奶');
  await user.click(screen.getByRole('button', { name: /更多欄位/ }));
  expect(screen.getByRole('radio', { name: '冷藏' })).toBeChecked();
  expect(screen.getByLabelText('分類')).toHaveValue('dairy');
  const date = screen.getByLabelText('到期日', { selector: 'input' });
  const manualDate = '2027-01-03';
  await user.clear(date);
  fireEvent.change(date, { target: { value: manualDate } });
  await user.clear(nameField());
  await user.type(nameField(), '雞蛋');
  expect(date).toHaveValue(manualDate);
});

test('quick date chips calculate Taiwan calendar dates, including one month after January 31', async () => {
  vi.setSystemTime(new Date('2027-01-30T16:00:00.000Z'));
  household();
  const user = userEvent.setup();
  renderAt('/today');
  await screen.findByText('今天沒有快到期的食材。');
  await user.click(fab());
  const date = screen.getByLabelText('到期日', { selector: 'input' });
  await user.click(screen.getByRole('button', { name: '3 天' }));
  expect(date).toHaveValue('2027-02-03');
  await user.click(screen.getByRole('button', { name: '1 個月' }));
  expect(date).toHaveValue('2027-02-28');
  await user.click(screen.getByRole('button', { name: '不設定' }));
  expect(date).toHaveValue('');
});

test('quantity stepper changes by one and disables decrement at one', async () => {
  household();
  const user = userEvent.setup();
  renderAt('/today');
  await screen.findByText('今天沒有快到期的食材。');
  await user.click(fab());
  const quantity = screen.getByLabelText('數量');
  const decrement = screen.getByRole('button', { name: '減少數量' });
  expect(quantity).toHaveValue(1);
  expect(decrement).toBeDisabled();
  await user.click(screen.getByRole('button', { name: '增加數量' }));
  expect(quantity).toHaveValue(2);
  await user.click(decrement);
  expect(quantity).toHaveValue(1);
});

test('consecutive additions are posted one at a time in entry order', async () => {
  let release!: () => void;
  let started!: () => void;
  const didStart = new Promise<void>((resolve) => { started = resolve; });
  const delay = new Promise<void>((resolve) => { release = resolve; });
  const { fetcher } = household([rice], async (_item, count) => {
    if (count === 1) { started(); await delay; }
    return undefined;
  });
  const user = userEvent.setup();
  renderAt('/today');
  await screen.findByText('今天沒有快到期的食材。');
  await user.click(fab());
  await user.type(nameField(), '第一筆');
  await user.click(screen.getByRole('button', { name: '加入清單' }));
  await didStart;
  await user.type(nameField(), '第二筆');
  await user.click(screen.getByRole('button', { name: '加入清單' }));
  expect(posts(fetcher)).toHaveLength(1);
  release();
  await waitFor(() => expect(posts(fetcher)).toHaveLength(2));
  expect(posts(fetcher).map(([, options]) => JSON.parse((options as RequestInit).body as string).name)).toEqual(['第一筆', '第二筆']);
});

test('a failed addition keeps its values and can be retried', async () => {
  let attempts = 0;
  household([rice], () => ++attempts === 1 ? json({ message: 'offline' }, 500) : undefined);
  const user = userEvent.setup();
  renderAt('/today');
  await screen.findByText('今天沒有快到期的食材。');
  await user.click(fab());
  await user.type(nameField(), '青江菜');
  await user.click(screen.getByRole('button', { name: '加入清單' }));
  expect(await screen.findByText('「青江菜」沒有加入')).toBeInTheDocument();
  expect(nameField()).toHaveValue('');
  await user.click(screen.getByRole('button', { name: '再試一次' }));
  await waitFor(() => expect(within(panel()).getByText('青江菜')).toBeInTheDocument());
  expect(attempts).toBe(2);
});

test('retry reloads inventory and does not post again when the first response was lost', async () => {
  let storeFood!: (item: object) => void;
  let attempts = 0;
  const server = household([rice], (item) => {
    attempts++;
    storeFood({ ...item, id: 'committed-by-server', version: 1 });
    return json({ message: 'response lost after commit' }, 500);
  });
  storeFood = server.store;
  const { fetcher } = server;
  const user = userEvent.setup();
  renderAt('/today');
  await screen.findByText('今天沒有快到期的食材。');
  const add = async () => {
    await user.click(fab());
    await user.type(nameField(), '青江菜');
    await user.click(screen.getByRole('button', { name: '加入清單' }));
  };
  await add();
  expect(await screen.findByText('「青江菜」沒有加入')).toBeInTheDocument();
  // Retry uses the refreshed list and keeps the already committed row instead of duplicating it.
  await user.click(screen.getByRole('button', { name: '再試一次' }));
  await waitFor(() => expect(attempts).toBe(1));
  expect(posts(fetcher)).toHaveLength(1);
});

test('each browser back press while unsent content is present asks before closing', async () => {
  household();
  const router = renderAt('/today');
  await screen.findByText('今天沒有快到期的食材。');
  await userEvent.setup().click(fab());
  await userEvent.setup().type(nameField(), '未送出的牛奶');

  const firstBack = router.navigate(-1);
  const secondBack = router.navigate(-1);
  await Promise.all([firstBack, secondBack]);

  expect(await screen.findByText('剛剛輸入的「未送出的牛奶」還沒加入，要放棄嗎？')).toBeInTheDocument();
  expect(panel()).toBeInTheDocument();
});

test('moving forward onto a closed panel\'s history entry clears its marker instead of reopening the panel', async () => {
  household();
  const router = renderAt('/today');
  await screen.findByText('今天沒有快到期的食材。');
  await userEvent.setup().click(fab());
  expect(router.state.location.state).toEqual({ sheet: 'add' });
  fireEvent.click(screen.getByRole('button', { name: '關閉' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '加入食材' })).not.toBeInTheDocument());

  await router.navigate(1);

  await waitFor(() => expect(router.state.location.state).toBeNull());
  expect(router.state.historyAction).toBe('REPLACE');
  expect(router.state.location.pathname).toBe('/today');
  expect(screen.queryByRole('dialog', { name: '加入食材' })).not.toBeInTheDocument();
});

test('choosing custom expiry and clearing its date submits no expiry', async () => {
  const { fetcher } = household();
  const user = userEvent.setup();
  renderAt('/today');
  await screen.findByText('今天沒有快到期的食材。');
  await user.click(fab());
  await user.type(nameField(), '鮮奶');
  const date = screen.getByLabelText('到期日', { selector: 'input' });
  expect(date).not.toHaveValue('');
  await user.click(screen.getByRole('button', { name: '自訂' }));
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(date, '');
  await user.click(screen.getByRole('button', { name: '加入清單' }));
  await waitFor(() => expect(posts(fetcher)).toHaveLength(1));
  expect(JSON.parse((posts(fetcher)[0][1] as RequestInit).body as string).expiresAt).toBeNull();
});

test('after discarding typed content, the back button still closes a use panel opened later', async () => {
  household();
  const user = userEvent.setup();
  const router = renderAt('/inventory');
  await screen.findByText('白米', { selector: 'strong' });
  await user.click(fab());
  await user.type(nameField(), '未送出的牛奶');
  await user.click(screen.getByRole('button', { name: '關閉' }));
  await user.click(screen.getByRole('button', { name: '放棄並關閉' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '加入食材' })).not.toBeInTheDocument());

  await user.click(screen.getByRole('button', { name: '用掉 白米' }));
  expect(router.state.location.state).toEqual({ sheet: 'use' });
  await router.navigate(-1);

  await waitFor(() => expect(screen.queryByRole('dialog', { name: '用掉 白米' })).not.toBeInTheDocument());
  expect(router.state.location.state).toBeNull();
});

test('with unsent content in the non-modal add panel, use asks instead of opening, and back still asks and keeps the add panel', async () => {
  household();
  const user = userEvent.setup();
  const router = renderAt('/inventory');
  await screen.findByText('白米', { selector: 'strong' });
  // jsdom has no showModal, so the list stays usable behind the add panel, as in older browsers.
  await user.click(fab());
  await user.type(nameField(), '未送出的牛奶');
  await user.click(screen.getByRole('button', { name: '用掉 白米' }));
  expect(screen.getByText('剛剛輸入的「未送出的牛奶」還沒加入，要放棄嗎？')).toBeInTheDocument();
  expect(screen.queryByRole('dialog', { name: '用掉 白米' })).not.toBeInTheDocument();
  expect(router.state.location.state).toEqual({ sheet: 'add' });

  await router.navigate(-1);

  expect(await screen.findByText('剛剛輸入的「未送出的牛奶」還沒加入，要放棄嗎？')).toBeInTheDocument();
  expect(panel()).toBeInTheDocument();
  expect(nameField()).toHaveValue('未送出的牛奶');
  await waitFor(() => expect(router.state.location.state).toEqual({ sheet: 'add' }));
});

test('after the empty non-modal add panel switches to editing, back closes the edit panel and leaves no add panel behind', async () => {
  household();
  const user = userEvent.setup();
  const router = renderAt('/inventory');
  await screen.findByText('白米', { selector: 'strong' });
  await user.click(fab());
  await user.click(screen.getByRole('button', { name: '更多操作：白米' }));
  await user.click(screen.getByRole('menuitem', { name: '編輯 白米' }));
  expect(screen.getByRole('dialog', { name: '編輯食材' })).toBeInTheDocument();

  await router.navigate(-1);

  await waitFor(() => expect(screen.queryByRole('dialog', { name: '編輯食材' })).not.toBeInTheDocument());
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(router.state.location.state).toBeNull();
});

test('without showModal, a panel sits above the tab bar but below toasts, over a backdrop that closes it like the modal one', async () => {
  household();
  const sheet = document.createElement('style');
  sheet.textContent = styles;
  document.head.append(sheet);
  try {
    const user = userEvent.setup();
    renderAt('/inventory');
    await screen.findByText('白米', { selector: 'strong' });
    // jsdom has no showModal, as in older browsers: the panel opens with the open attribute and no ::backdrop.
    await user.click(fab());
    const backdrop = document.querySelector<HTMLElement>('.sheet-backdrop')!;
    expect(backdrop).toBeInTheDocument();
    expect(backdrop.nextElementSibling).toBe(panel());
    const z = (element: Element) => Number(getComputedStyle(element).zIndex);
    expect(z(panel())).toBe(26);
    expect(z(backdrop)).toBe(26);
    expect(z(panel())).toBeGreaterThan(z(document.querySelector('.tabbar')!));
    expect(z(panel())).toBeLessThan(z(document.querySelector('.toast')!));
    expect(getComputedStyle(backdrop).backgroundColor).toBe('rgba(32, 52, 42, 0.4)');

    // With unsent content, the backdrop asks first, like the modal backdrop.
    await user.type(nameField(), '未送出的牛奶');
    await user.click(backdrop);
    expect(screen.getByText('剛剛輸入的「未送出的牛奶」還沒加入，要放棄嗎？')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '放棄並關閉' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(document.querySelector('.sheet-backdrop')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '用掉 白米' }));
    expect(screen.getByRole('dialog', { name: '用掉 白米' })).toBeInTheDocument();
    await user.click(document.querySelector<HTMLElement>('.sheet-backdrop')!);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(document.querySelector('.sheet-backdrop')).not.toBeInTheDocument();
  } finally { sheet.remove(); }
});
