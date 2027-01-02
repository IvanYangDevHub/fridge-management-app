// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { FoodSheet } from './FoodSheet';
import type { FoodItem } from './inventoryApi';
import type { QueuedFood } from './addQueue';
import styles from './styles.css?raw';
import { getRole } from './test/roles';

const item: FoodItem = { id: 'milk', name: '鮮奶', quantity: 2, unit: '瓶', location: 'fridge', category: 'dairy', expiresAt: null, createdAt: '2026-01-01', status: 'active', version: 1 };
function setup(mode: 'add' | 'edit' = 'add', outcome: string = 'saved', failed: QueuedFood[] = [], current: FoodItem[] = [item], name?: string, editItem: FoodItem = item, strict = false) {
  const close = vi.fn();
  const update = vi.fn(async (change: (items: FoodItem[]) => FoodItem[]) => {
    if (typeof change === 'function') change([item]);
    return outcome;
  });
  const queue = { entries: failed, add: vi.fn(), retry: vi.fn(), remove: vi.fn(), discardFailed: vi.fn(), forgetAdded: vi.fn() };
  const lists = { inventory: { update, current: () => current }, setToast: vi.fn() };
  const moreOpen = { current: false };
  const guard = { current: () => false };
  const request = mode === 'edit' ? { mode, item: editItem, trigger: null } : { mode, name, location: 'fridge' as const, trigger: null };
  const sheet = (entries: QueuedFood[]) => <FoodSheet request={request} lists={lists as never} queue={{ ...queue, entries } as never} moreOpen={moreOpen} guard={guard} close={close} />;
  const { rerender } = render(strict ? <StrictMode>{sheet(failed)}</StrictMode> : sheet(failed));
  /** Renders the panel again as the queue would after it changed. */
  const showQueue = (entries: QueuedFood[]) => rerender(sheet(entries));
  return { close, update, queue, lists, moreOpen, guard, showQueue };
}
const submit = () => fireEvent.submit(document.querySelector('form')!);
let dialogMethods: [PropertyDescriptor | undefined, PropertyDescriptor | undefined] | undefined;
afterEach(() => {
  cleanup();
  if (dialogMethods) {
    const [showModal, close] = dialogMethods;
    if (showModal) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', showModal);
    else delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).showModal;
    if (close) Object.defineProperty(HTMLDialogElement.prototype, 'close', close);
    else delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).close;
  }
  dialogMethods = undefined;
});

test('add form validates name and quantity, suggests known foods, honors user choices, and queues valid entries', () => {
  const { queue, moreOpen } = setup();
  submit();
  expect(screen.getByText('請輸入食材名稱')).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '鮮奶' } });
  expect(screen.getByText(/已依「鮮奶」帶入建議/)).toBeInTheDocument();
  fireEvent.click(getRole('button', { name: /更多欄位/ }));
  expect(moreOpen.current).toBe(true);
  fireEvent.click(screen.getByLabelText('冷凍')); // user location overrides suggestion
  fireEvent.change(screen.getByLabelText('分類'), { target: { value: 'other' } });
  fireEvent.change(screen.getByLabelText('數量'), { target: { value: '0' } });
  submit();
  expect(screen.getByText('數量要大於 0')).toBeInTheDocument();
  fireEvent.click(getRole('button', { name: '增加數量' }));
  fireEvent.click(getRole('button', { name: '1 週' }));
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '  鮮奶  ' } });
  submit();
  expect(queue.add).toHaveBeenCalledWith(expect.objectContaining({ name: '鮮奶', quantity: 1, location: 'freezer', category: 'other', expiresAt: expect.any(String) }));
  expect(screen.getByLabelText('食材名稱')).toHaveValue('');
});

test('failed queued entries can be retried, put back, replaced, kept, or discarded on close', () => {
  const entry: QueuedFood = { key: 'k', item: { ...item, name: '壞掉的牛奶' }, status: 'failed', retried: false };
  const { queue, close, guard } = setup('add', 'saved', [entry]);
  fireEvent.click(getRole('button', { name: '再試一次' }));
  expect(queue.retry).toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '新內容' } });
  fireEvent.click(getRole('button', { name: '放回表單修改' }));
  expect(screen.getByText('目前輸入的內容會被取代')).toBeInTheDocument();
  fireEvent.click(getRole('button', { name: '取消' }));
  expect(screen.getByLabelText('食材名稱')).toHaveValue('新內容');
  fireEvent.click(getRole('button', { name: '放回表單修改' }));
  fireEvent.click(getRole('button', { name: '取代' }));
  expect(queue.remove).toHaveBeenCalledWith('k');
  // #100 A8: "取代" goes with the question; focus goes to the heading, not into the restored name field.
  expect(getRole('heading', { name: '加入食材' })).toHaveFocus();
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '未存內容' } });
  expect(guard.current()).toBe(true);
  fireEvent.click(getRole('button', { name: '關閉' }));
  fireEvent.click(getRole('button', { name: '留下' }));
  // #100 B5: "留下" means "do not close", not "type": focus goes to the heading.
  expect(getRole('heading', { name: '加入食材' })).toHaveFocus();
  fireEvent.click(getRole('button', { name: '關閉' }));
  fireEvent.click(getRole('button', { name: '放棄並關閉' }));
  expect(queue.discardFailed).toHaveBeenCalled();
  expect(close).toHaveBeenCalled();
});

test('editing saves changes, reports a failure, and resolves a family conflict by accepting its version', async () => {
  const latest = { ...item, quantity: 3, version: 2 };
  const { update, close, lists } = setup('edit', 'failed', [], [latest]);
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '新鮮奶' } });
  submit();
  expect(await screen.findByText('沒有儲存成功，請再試一次。')).toBeInTheDocument();
  expect(update).toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  update.mockImplementationOnce(async () => 'conflict');
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '鮮奶改名' } });
  submit();
  expect(await screen.findByRole('alert')).toHaveTextContent('家人剛更新了這筆');
  expect(screen.getByText('3', { selector: 'td' })).toBeInTheDocument();
  fireEvent.click(getRole('button', { name: '改用家人的版本' }));
  expect(screen.queryByText('家人剛更新了這筆')).not.toBeInTheDocument();
  update.mockImplementationOnce(async () => 'saved');
  submit();
  await waitFor(() => expect(lists.setToast).toHaveBeenCalled());
});

test('edit conflicts distinguish deleted items and allow readding the user version', async () => {
  const { update, close, lists } = setup('edit', 'conflict', [], []);
  update.mockImplementation(async () => 'conflict');
  // An empty latest list means the edited row was removed by another family member.
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '我要保留的牛奶' } });
  submit();
  expect(await screen.findByText('這筆已經被家人刪除')).toBeInTheDocument();
  update.mockImplementationOnce(async () => 'saved');
  fireEvent.click(getRole('button', { name: '用我的內容重新加入' }));
  await waitFor(() => expect(lists.setToast).toHaveBeenCalledWith({ message: '庫存已儲存' }));
  expect(close).toHaveBeenCalled();
});

test('custom expiry tolerates a rejected native picker and clearing the date submits null', () => {
  const { queue } = setup();
  const date = document.querySelector('input[type="date"]') as HTMLInputElement;
  Object.defineProperty(date, 'showPicker', { configurable: true, value: () => { throw new Error('picker unavailable'); } });
  fireEvent.click(getRole('button', { name: '自訂' }));
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '不建議日期的食品' } });
  fireEvent.change(date, { target: { value: '2026-12-20' } });
  fireEvent.change(date, { target: { value: '' } });
  submit();
  expect(queue.add).toHaveBeenCalledWith(expect.objectContaining({ name: '不建議日期的食品', expiresAt: null }));
  expect(screen.queryByText(/帶入建議/)).not.toBeInTheDocument();
});

test('edit conflict can be resaved and unknown family location and category remain readable', async () => {
  const latest = { ...item, name: '家人改的名稱', location: 'unknown' as never, category: 'unknown-category', expiresAt: '' };
  const { update, close } = setup('edit', 'conflict', [], [latest]);
  update.mockImplementation(async () => 'conflict');
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '我的名稱' } });
  submit();
  expect(await screen.findByRole('alert')).toHaveTextContent('家人剛更新了這筆');
  expect(screen.getByRole('alert')).toHaveTextContent('unknown');
  update.mockImplementationOnce(async () => 'saved');
  fireEvent.click(getRole('button', { name: '用我的修改再存一次' }));
  await waitFor(() => expect(close).toHaveBeenCalled());
});

test('add form handles blank names, invalid quantities, default location, and dialog close events', () => {
  const { queue, close, moreOpen } = setup();
  fireEvent.click(getRole('button', { name: /更多欄位/ }));
  expect(getRole('radio', { name: '冷藏' })).toBeChecked();
  fireEvent.change(screen.getByLabelText('數量'), { target: { value: '' } });
  submit();
  expect(screen.getByText('請輸入食材名稱')).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '蘋果' } });
  fireEvent.change(screen.getByLabelText('數量'), { target: { value: '-2' } });
  submit();
  expect(screen.getByText('數量要大於 0')).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('數量'), { target: { value: '2' } });
  expect(moreOpen.current).toBe(true);
  fireEvent.click(getRole('button', { name: '關閉' }));
  expect(screen.getByRole('alert')).toHaveTextContent('還沒加入');
  fireEvent.click(getRole('button', { name: '放棄並關閉' }));
  expect(close).toHaveBeenCalled();
  expect(queue.add).not.toHaveBeenCalled();
});

test('successful edit persists normalized fields and closes', async () => {
  const { update, close, lists } = setup('edit');
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '  牛奶  ' } });
  fireEvent.change(screen.getByLabelText('數量'), { target: { value: '4' } });
  submit();
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(update).toHaveBeenCalledWith(expect.any(Function), { wait: true, silent: true, ownConflict: true });
  expect(lists.setToast).toHaveBeenCalledWith({ message: '庫存已儲存' });
});

test('custom date uses native picker when available and retry button can be clicked', () => {
  const entry: QueuedFood = { key: 'retry', item: { ...item, name: '失敗項目' }, status: 'failed', retried: false };
  const { queue } = setup('add', 'saved', [entry]);
  const date = document.querySelector('input[type="date"]') as HTMLInputElement;
  const picker = vi.fn();
  Object.defineProperty(date, 'showPicker', { configurable: true, value: picker });
  fireEvent.click(getRole('button', { name: '自訂' }));
  expect(picker).toHaveBeenCalled();
  fireEvent.click(getRole('button', { name: '再試一次' }));
  expect(queue.retry).toHaveBeenCalled();
});

test('an untouched failed entry returns directly to the form and recent pills count hidden entries', () => {
  const entries: QueuedFood[] = Array.from({ length: 8 }, (_, index) => ({
    key: `k${index}`, item: { ...item, id: `i${index}`, name: `食材${index}` }, status: index === 7 ? 'failed' : 'added', retried: false,
  }));
  const { queue } = setup('add', 'saved', entries);
  expect(screen.getByText('…還有 2 項')).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('已加入 食材6');
  fireEvent.click(getRole('button', { name: '食材7 沒加入' }));
  expect(screen.getByLabelText('食材名稱')).toHaveValue('食材7');
  expect(queue.remove).toHaveBeenCalledWith('k7');
  expect(screen.queryByText('目前輸入的內容會被取代')).not.toBeInTheDocument();
});

test('dialog uses native modal methods and restores body overflow on unmount', () => {
  dialogMethods = [Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal'), Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close')];
  const showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  const close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: showModal });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: close });
  document.body.style.overflow = 'auto';
  const rendered = render(<FoodSheet request={{ mode: 'add', location: 'fridge', trigger: null }} lists={{ inventory: { update: vi.fn(), current: () => [] }, setToast: vi.fn() } as never} queue={{ entries: [], add: vi.fn(), retry: vi.fn(), remove: vi.fn(), discardFailed: vi.fn(), forgetAdded: vi.fn() } as never} moreOpen={{ current: false }} guard={{ current: () => false }} close={vi.fn()} />);
  expect(showModal).toHaveBeenCalledOnce();
  expect(document.body.style.overflow).toBe('hidden');
  expect(document.querySelector('.sheet-backdrop')).not.toBeInTheDocument();
  rendered.unmount();
  expect(close).toHaveBeenCalledOnce();
  expect(document.body.style.overflow).toBe('auto');
});

test('readding a deleted edit reports failure and keeps the editor open for retry', async () => {
  const { update, close } = setup('edit', 'conflict', [], []);
  update.mockImplementation(async () => 'conflict');
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '保留牛奶' } });
  submit();
  expect(await screen.findByText('這筆已經被家人刪除')).toBeInTheDocument();
  update.mockImplementationOnce(async () => 'failed');
  fireEvent.click(getRole('button', { name: '用我的內容重新加入' }));
  expect(await screen.findByText('沒有儲存成功，請再試一次。')).toBeInTheDocument();
  expect(close).not.toHaveBeenCalled();
});

test('multiple failed additions show a bulk retry action and an edit panel keeps its own expansion state', () => {
  const failed = ['A', 'B'].map((name): QueuedFood => ({ key: name, item: { ...item, id: name, name }, status: 'failed', retried: false }));
  const { queue } = setup('add', 'saved', failed);
  expect(screen.getByText('有 2 筆沒有加入')).toBeInTheDocument();
  fireEvent.click(getRole('button', { name: '全部再試一次' }));
  expect(queue.retry).toHaveBeenCalledOnce();
  cleanup();

  const { moreOpen } = setup('edit');
  expect(getRole('button', { name: /更多欄位/ })).toHaveAttribute('aria-expanded', 'true');
  fireEvent.click(getRole('button', { name: /更多欄位/ }));
  expect(getRole('button', { name: /更多欄位/ })).toHaveAttribute('aria-expanded', 'false');
  expect(moreOpen.current).toBe(false);
});

test('an edit finishing after the sheet unmounts does not update the closed panel', async () => {
  let finish!: (outcome: string) => void;
  const { update, close, lists } = setup('edit');
  update.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '改名牛奶' } });
  submit();
  await waitFor(() => expect(update).toHaveBeenCalledOnce());
  cleanup();
  await act(async () => finish('saved'));
  expect(close).not.toHaveBeenCalled();
  expect(lists.setToast).not.toHaveBeenCalled();
});

test('quick add starts with its supplied search name and an empty sheet handles native cancel', () => {
  setup('add', 'saved', [], [item], '搜尋帶入名稱');
  expect(screen.getByLabelText('食材名稱')).toHaveValue('搜尋帶入名稱');
  cleanup();
  const { close } = setup();
  fireEvent(document.querySelector('dialog')!, new Event('cancel', { bubbles: true, cancelable: true }));
  expect(close).toHaveBeenCalledOnce();
});

test('clicking inside the dialog frame does not act like a backdrop click', () => {
  const { close } = setup();
  fireEvent.click(document.querySelector('.sheet-frame')!);
  expect(close).not.toHaveBeenCalled();
});

test('clicking the dialog backdrop closes an untouched sheet', () => {
  const { close } = setup();
  fireEvent.click(document.querySelector('dialog')!);
  expect(close).toHaveBeenCalledOnce();
});

test('a skipped edit leaves the form available without showing a failed-save alert', async () => {
  const { update, close } = setup('edit', 'skipped');
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '暫時略過' } });
  submit();
  await waitFor(() => expect(update).toHaveBeenCalledOnce());
  expect(screen.queryByText('沒有儲存成功，請再試一次。')).not.toBeInTheDocument();
  expect(close).not.toHaveBeenCalled();
});

test('comparison table displays missing fields in the latest family version', async () => {
  const latest = { ...item, location: undefined, category: undefined, expiresAt: undefined } as unknown as FoodItem;
  const { update } = setup('edit', 'conflict', [], [latest]);
  update.mockImplementation(async () => 'conflict');
  submit();
  expect(await screen.findByRole('table')).toHaveTextContent('未設定');
});

test('comparison fallback handles a cleared expiry on both saved versions', async () => {
  const original = { ...item, expiresAt: '2026-12-25' };
  const latest = { ...item, expiresAt: null };
  const { update } = setup('edit', 'conflict', [], [latest], undefined, original);
  update.mockImplementation(async () => 'conflict');
  fireEvent.change(screen.getByLabelText('到期日', { selector: 'input' }), { target: { value: '' } });
  submit();
  const table = await screen.findByRole('table');
  expect(table).toHaveTextContent('到期日');
  expect(table).toHaveTextContent('未設定');
});

test('under StrictMode, whose effects mount, clean up and mount again, saving an edit still finishes and closes the panel', async () => {
  const { close, lists } = setup('edit', 'saved', [], [item], undefined, item, true);
  fireEvent.click(getRole('button', { name: '增加數量' }));
  submit();
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(lists.setToast).toHaveBeenCalledWith({ message: '庫存已儲存' });
  expect(getRole('button', { name: '儲存變更' })).not.toBeDisabled();
});

test('without showModal, Escape closes an untouched panel and asks first when typed content would be lost', () => {
  // jsdom has no showModal, as in older browsers: the panel opens with the open attribute and gets no native cancel event.
  const { close } = setup();
  fireEvent.keyDown(screen.getByLabelText('食材名稱'), { key: 'Escape' });
  expect(close).toHaveBeenCalledOnce();
  cleanup();

  const typed = setup();
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '未送出的牛奶' } });
  fireEvent.keyDown(screen.getByLabelText('食材名稱'), { key: 'Escape' });
  expect(screen.getByText('剛剛輸入的「未送出的牛奶」還沒加入，要放棄嗎？')).toBeInTheDocument();
  expect(typed.close).not.toHaveBeenCalled();
});

test('the date field appears only for "custom"; the other picks keep a one-line date description', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-18T04:00:00Z'));
  try {
    const { queue } = setup();
    const date = screen.getByLabelText('到期日', { selector: 'input' });
    expect(date).not.toBeVisible();
    expect(screen.getByText('未設定到期日')).toBeInTheDocument();

    fireEvent.click(getRole('button', { name: '自訂' }));
    expect(date).toBeVisible();
    expect(date).toHaveFocus();

    fireEvent.click(getRole('button', { name: '1 週' }));
    expect(date).not.toBeVisible();
    expect(screen.getByText('12月25日（五），7 天後')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '白米' } });
    submit();
    expect(queue.add).toHaveBeenCalledWith(expect.objectContaining({ name: '白米', expiresAt: '2026-12-25' }));
  } finally { vi.useRealTimers(); }
});

test('a suggestion that matches no quick pick (eggs, 21 days) counts as "custom" and shows its filled-in date', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-18T04:00:00Z'));
  try {
    setup();
    fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '雞蛋' } });
    expect(getRole('button', { name: '自訂' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('到期日', { selector: 'input' })).toBeVisible();
    expect(screen.getByLabelText('到期日', { selector: 'input' })).toHaveValue('2027-01-08');
  } finally { vi.useRealTimers(); }
});

test('an edit whose date is not a quick pick opens with the date field shown', () => {
  setup('edit', 'saved', [], [item], undefined, { ...item, expiresAt: '2030-05-05' });
  expect(screen.getByLabelText('到期日', { selector: 'input' })).toBeVisible();
  expect(screen.getByLabelText('到期日', { selector: 'input' })).toHaveValue('2030-05-05');
});

test('the unit is chosen under "more fields" while the quantity beside the name shows it, and the summary lists a changed amount', () => {
  setup();
  const more = getRole('button', { name: /更多欄位/ });
  const moreFields = document.getElementById(more.getAttribute('aria-controls')!)!;
  expect(moreFields).toContainElement(screen.getByLabelText('單位'));
  expect(screen.getByLabelText('數量')).toHaveAccessibleDescription('單位：份');
  expect(more).toHaveTextContent(/^更多欄位冷藏 · 其他$/);

  fireEvent.click(more);
  fireEvent.change(screen.getByLabelText('單位'), { target: { value: '瓶' } });
  expect(screen.getByLabelText('數量')).toHaveAccessibleDescription('單位：瓶');
  expect(more).toHaveTextContent(/^更多欄位1 瓶 · 冷藏 · 其他$/);
  fireEvent.click(getRole('button', { name: '增加數量' }));
  expect(more).toHaveTextContent(/^更多欄位2 瓶 · 冷藏 · 其他$/);
});

test('an invalid quantity is reported beside the name without opening "more fields"', () => {
  setup();
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '蘋果' } });
  fireEvent.change(screen.getByLabelText('數量'), { target: { value: '0' } });
  submit();
  expect(screen.getByText('數量要大於 0')).toBeVisible();
  expect(screen.getByLabelText('數量')).toHaveFocus();
  expect(getRole('button', { name: /更多欄位/ })).toHaveAttribute('aria-expanded', 'false');
});

test('the edit panel\'s summary always shows the amount', () => {
  setup('edit');
  expect(getRole('button', { name: /更多欄位/ })).toHaveTextContent(/^更多欄位2 瓶 · 冷藏 · 乳製品$/);
});

/** A phone window (iPhone 17 Pro, 402 × 874) whose visual viewport a test can shrink and move like the iOS keyboard does. */
function phoneViewport(width = 402, height = 874) {
  const viewport = Object.assign(new EventTarget(), { width, height, offsetTop: 0 });
  vi.stubGlobal('visualViewport', viewport);
  vi.stubGlobal('innerWidth', width);
  vi.stubGlobal('innerHeight', height);
  const move = (height: number, offsetTop: number, type = 'resize') => act(() => {
    Object.assign(viewport, { height, offsetTop });
    viewport.dispatchEvent(new Event(type));
  });
  return { move };
}
const openDialog = () => document.querySelector('dialog')!;

test('on a phone the panel sits on top of the keyboard and goes back to the bottom once the keyboard closes', async () => {
  const { move } = phoneViewport();
  try {
    setup();
    expect(openDialog()).not.toHaveClass('keyboard-open');

    // The keyboard takes 336px: the panel's bottom moves to its top edge and the panel fits the visible height.
    move(538, 0);
    await waitFor(() => expect(openDialog()).toHaveClass('keyboard-open'));
    expect(openDialog().style.bottom).toBe('336px');
    expect(openDialog().style.maxHeight).toBe('538px');

    // Safari pans the visible area down to reveal a field; the panel follows it.
    move(538, 170, 'scroll');
    await waitFor(() => expect(openDialog().style.bottom).toBe('166px'));

    // The keyboard closes but iOS 26 can leave offsetTop behind: only the height decides.
    move(874, 170);
    await waitFor(() => expect(openDialog()).not.toHaveClass('keyboard-open'));
    expect(openDialog().style.bottom).toBe('');
    expect(openDialog().style.maxHeight).toBe('');
  } finally { vi.unstubAllGlobals(); }
});

test('a small change in the visible height, like Safari\'s toolbar, is not taken for the keyboard', async () => {
  const { move } = phoneViewport();
  try {
    setup();
    move(874 - 80, 0);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(openDialog()).not.toHaveClass('keyboard-open');
    expect(openDialog().style.bottom).toBe('');
  } finally { vi.unstubAllGlobals(); }
});

test('the desktop side panel ignores the visual viewport', async () => {
  const { move } = phoneViewport(1280);
  try {
    setup();
    move(538, 0);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(openDialog()).not.toHaveClass('keyboard-open');
    expect(openDialog().style.bottom).toBe('');
  } finally { vi.unstubAllGlobals(); }
});

test('with the keyboard open, the focused field is scrolled into the panel\'s view, and so is each field focused next', async () => {
  const { move } = phoneViewport();
  const scrolled = vi.fn();
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrolled });
  try {
    setup();
    // #100: the panel opens on its heading; the person taps the name field, which brings up the keyboard.
    expect(getRole('heading', { name: '加入食材' })).toHaveFocus();
    screen.getByLabelText('食材名稱').focus();
    move(538, 0);
    await waitFor(() => expect(scrolled).toHaveBeenCalled());
    expect(scrolled.mock.contexts.at(-1)).toContainElement(screen.getByLabelText('食材名稱'));
    expect(scrolled).toHaveBeenLastCalledWith({ block: 'nearest' });

    fireEvent.click(getRole('button', { name: '自訂' }));
    expect(scrolled.mock.contexts.at(-1)).toContainElement(screen.getByLabelText('到期日', { selector: 'input' }));

    // A control outside any field block, like the close button, is scrolled into view by itself.
    const closeButton = getRole('button', { name: '關閉' });
    closeButton.focus();
    expect(scrolled.mock.contexts.at(-1)).toBe(closeButton);
  } finally {
    vi.unstubAllGlobals();
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  }
});

test('when the keyboard opens while focus is outside the panel, nothing on the page is scrolled', async () => {
  const { move } = phoneViewport();
  const scrolled = vi.fn();
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrolled });
  try {
    setup();
    (document.activeElement as HTMLElement).blur();
    move(538, 0);
    await waitFor(() => expect(openDialog()).toHaveClass('keyboard-open'));
    expect(scrolled).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  }
});

test('at 320px with the keyboard open, the name field is scrolled back into view once the "added" row pushes it down', async () => {
  // 320 × 568 (iPhone SE 1st gen) with a 300px keyboard: so little is visible that the new row pushes the name field
  // under the "加入清單" bar. Focus stays in the name field, so no focusin can bring it back.
  const { move } = phoneViewport(320, 568);
  const scrolled = vi.fn();
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrolled });
  try {
    const { showQueue } = setup();
    const name = screen.getByLabelText('食材名稱');
    // #100: the person taps the name field; the panel did not put focus there.
    name.focus();
    move(268, 0);
    await waitFor(() => expect(scrolled).toHaveBeenCalled());
    fireEvent.change(name, { target: { value: '鮮奶' } });
    submit();
    // #100 A7: the emptied form focuses the heading; the person taps the name field again for the next food.
    expect(getRole('heading', { name: '加入食材' })).toHaveFocus();
    name.focus();
    expect(name).toHaveFocus();
    scrolled.mockClear();

    // The queue shows the row: first while sending, then again once it is added and its text grows.
    showQueue([{ key: 'a', item: { ...item, name: '鮮奶' }, status: 'sending', retried: false }]);
    await waitFor(() => expect(scrolled).toHaveBeenCalled());
    expect(scrolled.mock.contexts.at(-1)).toContainElement(name);
    expect(scrolled).toHaveBeenLastCalledWith({ block: 'nearest' });
    scrolled.mockClear();
    showQueue([{ key: 'a', item: { ...item, name: '鮮奶' }, status: 'added', retried: false }]);
    await waitFor(() => expect(scrolled).toHaveBeenCalled());
    expect(scrolled.mock.contexts.at(-1)).toContainElement(name);
    expect(name).toHaveFocus();
  } finally {
    vi.unstubAllGlobals();
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  }
});

test('without the keyboard, the panel\'s content changing scrolls nothing', async () => {
  phoneViewport(320, 568);
  const scrolled = vi.fn();
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrolled });
  try {
    const { showQueue } = setup();
    showQueue([{ key: 'a', item: { ...item, name: '鮮奶' }, status: 'added', retried: false }]);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await act(async () => {});
    expect(screen.getByRole('status')).toHaveTextContent('已加入 鮮奶');
    expect(scrolled).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  }
});

test('the "more fields" summary stays on one line and ends in "…" when it does not fit, yet is read out in full', () => {
  const sheet = document.createElement('style');
  sheet.textContent = styles;
  document.head.append(sheet);
  try {
    setup('edit');
    const toggle = getRole('button', { name: /更多欄位/ });
    // At 320px "125 公克 · 冷藏 · 乳製品" broke "品" onto a second line.
    const summary = getComputedStyle(toggle.querySelector('.muted')!);
    expect(summary.whiteSpace).toBe('nowrap');
    expect(summary.overflow).toBe('hidden');
    expect(summary.textOverflow).toBe('ellipsis');
    expect(summary.minWidth).toBe('0px');
    // The title must not shrink to make room; the summary gives way instead.
    expect(getComputedStyle(toggle.querySelector('strong')!).flexShrink).toBe('0');
    expect(toggle).toHaveAccessibleName(/^更多欄位\s*2 瓶 · 冷藏 · 乳製品$/);
  } finally { sheet.remove(); }
});

test('the custom date field is a fixed 11.25rem (180px), not stretched across the panel, in both add and edit', () => {
  const dateRule = /([^{}\n]*input\[type="date"\])\s*\{([^}]*)\}/.exec(styles)!;
  expect(dateRule).not.toBeNull();
  const sheet = document.createElement('style');
  sheet.textContent = styles;
  document.head.append(sheet);
  try {
    for (const mode of ['add', 'edit'] as const) {
      setup(mode);
      fireEvent.click(getRole('button', { name: '自訂' }));
      const date = screen.getByLabelText('到期日', { selector: 'input' });
      expect(date).toBeVisible();
      // `auto`/`fit-content` shrink the native field to 57.6px in WebKit, so the width is a fixed rem that still fits a narrow panel.
      // jsdom drops `min()` declarations, so the rule is read from the stylesheet and its selector checked against the field.
      expect(date.matches(dateRule[1])).toBe(true);
      expect(dateRule[2]).toMatch(/(^|;)\s*width:\s*min\(11\.25rem,\s*100%\)\s*;/);
      expect(getComputedStyle(date).minWidth).toBe('0px');
      expect(getComputedStyle(date).width).not.toBe('auto');
      expect(date).toHaveAccessibleDescription(/天後|未設定到期日/);
      cleanup();
    }
    // Other fields keep stretching across the panel.
    setup();
    expect(getComputedStyle(screen.getByLabelText('食材名稱')).width).toBe('100%');
  } finally { sheet.remove(); }
});

test('under "more fields" unit and category share one row, left and right, above the storage location, in both add and edit', () => {
  const sheet = document.createElement('style');
  sheet.textContent = styles;
  document.head.append(sheet);
  try {
    for (const mode of ['add', 'edit'] as const) {
      setup(mode);
      const toggle = getRole('button', { name: /更多欄位/ });
      if (toggle.getAttribute('aria-expanded') === 'false') fireEvent.click(toggle); // the edit panel opens with it expanded
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      const unit = screen.getByLabelText('單位');
      const category = screen.getByLabelText('分類');
      const location = getRole('group', { name: /保存位置/ });
      const pair = unit.closest('.more-pair')!;
      expect(pair).not.toBeNull();
      expect(category.closest('.more-pair')).toBe(pair);
      expect(pair.parentElement).toHaveClass('more-fields');
      expect(location.contains(pair)).toBe(false);
      // Unit first, then category, then the storage location: the screen order is also the Tab order.
      const fields = [unit, category, ...screen.getAllByRole('radio'), ...screen.getAllByRole('button', { name: /加入清單|儲存變更/ })];
      for (let i = 1; i < fields.length; i++)
        expect(fields[i - 1].compareDocumentPosition(fields[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(pair.nextElementSibling).toBe(location);
      const grid = getComputedStyle(pair);
      expect(grid.display).toBe('grid');
      expect(grid.gridTemplateColumns).toBe('repeat(2, minmax(0, 1fr))');
      expect(grid.alignItems).toBe('start');
      // The category's "suggested" tag makes its label row taller; both label rows share one minimum height so the selects line up.
      for (const head of pair.querySelectorAll('.field-head')) expect(getComputedStyle(head).minHeight).toBe('1.5rem');
      expect(pair.querySelectorAll('.field-head')).toHaveLength(2);
      cleanup();
    }
  } finally { sheet.remove(); }
});

test('拍照／用說的入庫只在有家庭的新增面板顯示', () => {
  const props = {
    lists: { scope: { householdId: 'h' } } as never,
    queue: { entries: [] } as never, moreOpen: { current: false }, guard: { current: Boolean },
    close: vi.fn(), capture: vi.fn(),
  };
  const add = { mode: 'add', location: 'fridge', trigger: null } as const;
  const { rerender } = render(<FoodSheet {...props} request={add} />);
  expect(document.querySelector('.sheet-body > :first-child')).toHaveClass('capture-entry-block');
  rerender(<FoodSheet {...props} key="edit" request={{ mode: 'edit', item, trigger: null }} />);
  expect(screen.queryByText('拍照／用說的入庫')).toBeNull();
  rerender(<FoodSheet {...props} key="paired" lists={{ scope: { code: 'paired' } } as never} request={add} />);
  expect(screen.queryByText('拍照／用說的入庫')).toBeNull();
});

// #100: opening, emptying or restoring the form never puts focus in a field, so no keyboard pops up by itself.
const addHeading = () => getRole('heading', { name: '加入食材' });
const nameInput = () => screen.getByLabelText('食材名稱');
const inNoField = () => {
  expect(document.activeElement).not.toBe(document.body);
  expect(document.activeElement).not.toBeInstanceOf(HTMLInputElement);
  expect(document.activeElement).not.toBeInstanceOf(HTMLTextAreaElement);
};

test('#100 A1, A2, A4: the add and edit panels open on their heading, with or without a name filled in, also under StrictMode', () => {
  setup();
  expect(addHeading()).toHaveFocus();
  expect(addHeading()).toHaveAttribute('tabindex', '-1');
  inNoField();
  cleanup();
  setup('add', 'saved', [], [item], '鮮奶');
  expect(nameInput()).toHaveValue('鮮奶');
  expect(addHeading()).toHaveFocus();
  cleanup();
  setup('edit');
  expect(getRole('heading', { name: '編輯食材' })).toHaveFocus();
  expect(nameInput()).toHaveValue('鮮奶');
  inNoField();
  cleanup();
  setup('add', 'saved', [], [item], undefined, item, true);
  expect(addHeading()).toHaveFocus();
});

test('#100: a field the person taps takes focus and typing, and the heading stays out of the Tab order', async () => {
  const user = userEvent.setup();
  setup();
  await user.click(nameInput());
  expect(nameInput()).toHaveFocus();
  await user.keyboard('蘋果');
  expect(nameInput()).toHaveValue('蘋果');
  // Shift+Tab from the first field never stops on the heading: it only takes focus from the panel itself.
  await user.tab({ shift: true });
  expect(addHeading()).not.toHaveFocus();
});

test('#100 A7: each of three adds empties the form and focuses the heading, also when sent with Enter from the name field', async () => {
  const user = userEvent.setup();
  const { queue } = setup();
  const add = getRole('button', { name: '加入清單' });
  await user.click(nameInput());
  await user.keyboard('鮮奶');
  await user.click(add);
  expect(addHeading()).toHaveFocus();
  expect(add).toBeDisabled();
  await user.click(nameInput());
  await user.keyboard('雞蛋');
  await user.click(add);
  expect(addHeading()).toHaveFocus();
  await user.click(nameInput());
  await user.keyboard('豆腐{Enter}');
  expect(queue.add).toHaveBeenCalledTimes(3);
  expect(nameInput()).toHaveValue('');
  expect(add).toBeDisabled();
  expect(addHeading()).toHaveFocus();
  inNoField();
});

test('#100 A8: a failed item put back with "放回表單修改" or its pill focuses the heading', () => {
  const failed = (key: string, name: string): QueuedFood => ({ key, item: { ...item, name }, status: 'failed', retried: false });
  setup('add', 'saved', [failed('k', '壞掉的牛奶')]);
  fireEvent.click(getRole('button', { name: '放回表單修改' }));
  expect(nameInput()).toHaveValue('壞掉的牛奶');
  expect(addHeading()).toHaveFocus();
  cleanup();
  setup('add', 'saved', [failed('a', '蘋果'), failed('b', '香蕉')]);
  const pill = getRole('button', { name: '香蕉 沒加入' });
  pill.focus();
  fireEvent.click(pill);
  expect(nameInput()).toHaveValue('香蕉');
  expect(addHeading()).toHaveFocus();
});

/**
 * Lays out the add panel's two scrollers: the frame shows 0–500 and holds the body 100px down, the body shows 300px,
 * and the name's label starts 800px into the body with its field ending 70px below; "更多欄位" sits 1100–1140px into the
 * body. `body: false` is the compact layout, where only the frame scrolls. With `failure`, a failed add's notice takes
 * 790–1060px (its reason 790–830, "再試一次" 1010–1050) and pushes the name down by 280px. Returns the scroll positions
 * and whether an element is fully inside both scrollers' views.
 */
function layOut({ frame: frameAt, body: bodyAt, failure = false }: { frame: number; body: number | false; failure?: boolean }) {
  const frame = document.querySelector<HTMLElement>('.sheet-frame')!;
  const body = document.querySelector<HTMLElement>('.sheet-body')!;
  const at = new Map([[frame, frameAt], [body, bodyAt || 0]]);
  const scrollers: [HTMLElement, number, number][] = bodyAt === false ? [[frame, 1400, 500]] : [[frame, 1400, 500], [body, 1300, 300]];
  for (const [element, height, view] of scrollers) {
    element.style.overflowY = 'auto';
    Object.defineProperties(element, {
      scrollHeight: { value: height }, clientHeight: { value: view }, clientTop: { value: 0 },
      scrollTop: { get: () => at.get(element), set: (value: number) => { at.set(element, value); } },
    });
  }
  const bodyTop = () => 100 - at.get(frame)!;
  const inBody = (offset: number) => bodyTop() + offset - at.get(body)!;
  const pushed = () => failure && document.querySelector('.sheet-error') ? 280 : 0;
  const label = () => inBody(800 + pushed());
  /** The top and bottom, inside the body's content, of the parts the tests read. */
  const place = (element: HTMLElement): [number, number] | null => {
    if (failure && element.matches('.sheet-error')) return [790, 1060];
    if (failure && element.matches('.sheet-error strong')) return [790, 830];
    if (failure && element.closest('.sheet-error') && element.textContent === '再試一次') return [1010, 1050];
    if (element.matches('.more-toggle, .more-toggle *') || element.textContent === '更多欄位') return [1100 + pushed(), 1140 + pushed()];
    return null;
  };
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const placed = place(this);
    if (placed) return { top: inBody(placed[0]), bottom: inBody(placed[1]) } as DOMRect;
    const top = this === frame ? 0 : this === body ? bodyTop() : this.matches('.field-block') && this.contains(nameInput()) ? label()
      : this.matches('.name-row') ? label() + 30 : 0;
    return { top, bottom: top + (this === frame ? 500 : this === body ? 300 : 40) } as DOMRect;
  });
  /** Whether `element` is fully inside the frame's view and, when the body scrolls, the body's. */
  const shown = (element: HTMLElement) => {
    const { top, bottom } = element.getBoundingClientRect();
    const [viewTop, viewBottom] = bodyAt === false ? [0, 500] : [Math.max(0, bodyTop()), Math.min(500, bodyTop() + 300)];
    return top >= viewTop && bottom <= viewBottom;
  };
  /** Where `element` is on screen, to compare before and after a render. */
  const screenTop = (element: HTMLElement) => element.getBoundingClientRect().top;
  return { frame: () => at.get(frame), body: () => at.get(body), scroll: (f: number, b: number) => { at.set(frame, f); at.set(body, b); }, shown, top: screenTop, restore: () => rect.mockRestore() };
}

test('#100 A7: the emptied form scrolls the body and the frame around it back to the name, with focus kept on the heading', () => {
  setup();
  const layout = layOut({ frame: 200, body: 1000 });
  try {
    fireEvent.change(nameInput(), { target: { value: '鮮奶' } });
    submit();
    expect(addHeading()).toHaveFocus();
    // The body brings the label to 12px below its top (-88), then the frame brings that to 12px below its own top.
    expect([layout.frame(), layout.body()]).toEqual([100, 788]);
    inNoField();
  } finally { layout.restore(); }
});

test('#100 A7: a compact panel, where only the frame scrolls, scrolls the frame back to the name', () => {
  setup();
  const layout = layOut({ frame: 1000, body: false });
  try {
    fireEvent.change(nameInput(), { target: { value: '鮮奶' } });
    fireEvent.submit(nameInput());
    expect(layout.frame()).toBe(888);
    expect(addHeading()).toHaveFocus();
  } finally { layout.restore(); }
});

test('#100 A8: a failed item put back from "放回表單修改" or its pill scrolls back to the restored name', () => {
  const failed = (key: string, name: string): QueuedFood => ({ key, item: { ...item, name }, status: 'failed', retried: false });
  setup('add', 'saved', [failed('k', '壞掉的牛奶')]);
  let layout = layOut({ frame: 200, body: 1000 });
  try {
    fireEvent.click(getRole('button', { name: '放回表單修改' }));
    expect(nameInput()).toHaveValue('壞掉的牛奶');
    expect([layout.frame(), layout.body()]).toEqual([100, 788]);
    expect(addHeading()).toHaveFocus();
  } finally { layout.restore(); }
  cleanup();
  setup('add', 'saved', [failed('a', '蘋果'), failed('b', '香蕉')]);
  layout = layOut({ frame: 0, body: 1000 });
  try {
    fireEvent.click(getRole('button', { name: '香蕉 沒加入' }));
    expect(nameInput()).toHaveValue('香蕉');
    expect([layout.frame(), layout.body()]).toEqual([0, 788]);
    expect(addHeading()).toHaveFocus();
  } finally { layout.restore(); }
});

const sendingAdd = (key: string, name: string): QueuedFood => ({ key, item: { ...item, name }, status: 'sending', retried: false });
const moreToggle = () => getRole('button', { name: /更多欄位/ });

// UX-S02: focus, the place a person scrolled to and a failure's notice are checked apart (#100 UX-01).
test('#100 A7: as sending adds settle or fail, focus stays where it was: on the heading, or in the field the person tapped', () => {
  const sending = sendingAdd('k', '雞蛋');
  let { showQueue } = setup('add', 'saved', [sending]);
  fireEvent.change(nameInput(), { target: { value: '鮮奶' } });
  submit();
  expect(addHeading()).toHaveFocus();
  showQueue([{ ...sending, status: 'added' }]);
  expect(addHeading()).toHaveFocus();
  cleanup();
  ({ showQueue } = setup('add', 'saved', [sending]));
  fireEvent.change(nameInput(), { target: { value: '鮮奶' } });
  submit();
  showQueue([{ ...sending, status: 'failed' }]);
  expect(addHeading()).toHaveFocus();
  expect(getRole('alert')).toHaveTextContent('「雞蛋」沒有加入');
  cleanup();
  ({ showQueue } = setup('add', 'saved', [sending]));
  fireEvent.change(nameInput(), { target: { value: '鮮奶' } });
  submit();
  nameInput().focus();
  fireEvent.change(nameInput(), { target: { value: '下一筆' } });
  showQueue([{ ...sending, status: 'added' }]);
  showQueue([{ ...sending, key: 'k2' }]);
  expect(nameInput()).toHaveFocus();
  expect(nameInput()).toHaveValue('下一筆');
});

test('#100 A7: the emptied form shows the name once; a person who scrolls on keeps their place as one or several adds settle', () => {
  const first = sendingAdd('a', '雞蛋');
  const second = sendingAdd('b', '豆腐');
  let { showQueue } = setup('add', 'saved', [first]);
  let layout = layOut({ frame: 0, body: 1000 });
  try {
    fireEvent.change(nameInput(), { target: { value: '鮮奶' } });
    submit();
    expect(layout.shown(nameInput().closest('.name-row')!)).toBe(true);
    expect(layout.shown(moreToggle())).toBe(false);
    // The person scrolls down to "更多欄位" while the add is still sending; focus stays on the heading.
    layout.scroll(0, 1000);
    const before = layout.top(moreToggle());
    expect(layout.shown(moreToggle())).toBe(true);
    showQueue([{ ...first, status: 'added' }]);
    expect(layout.shown(moreToggle())).toBe(true);
    expect(layout.top(moreToggle())).toBe(before);
    expect(addHeading()).toHaveFocus();
  } finally { layout.restore(); }
  cleanup();
  ({ showQueue } = setup('add', 'saved', [first, second]));
  layout = layOut({ frame: 0, body: 1000 });
  try {
    fireEvent.change(nameInput(), { target: { value: '鮮奶' } });
    submit();
    layout.scroll(0, 1000);
    const before = layout.top(moreToggle());
    // Each add settling on its own leaves the page where the person put it.
    showQueue([{ ...first, status: 'added' }, second]);
    expect(layout.top(moreToggle())).toBe(before);
    showQueue([{ ...first, status: 'added' }, { ...second, status: 'added' }]);
    expect(layout.top(moreToggle())).toBe(before);
    expect(layout.shown(moreToggle())).toBe(true);
  } finally { layout.restore(); }
});

test('#100 A7: a failed add leaves its reason and "再試一次" in view instead of scrolling to the emptied name', () => {
  const sending = sendingAdd('k', '雞蛋');
  const { showQueue } = setup('add', 'saved', [sending]);
  const layout = layOut({ frame: 0, body: 1000, failure: true });
  try {
    fireEvent.change(nameInput(), { target: { value: '鮮奶' } });
    submit();
    expect(layout.shown(nameInput().closest('.name-row')!)).toBe(true);
    showQueue([{ ...sending, status: 'failed' }]);
    const notice = getRole('alert');
    expect(layout.shown(notice.querySelector('strong')!)).toBe(true);
    expect(layout.shown(getRole('button', { name: '再試一次' }))).toBe(true);
    // Putting it back is the person's own step: the restored name is shown then.
    fireEvent.click(getRole('button', { name: '放回表單修改' }));
    expect(nameInput()).toHaveValue('雞蛋');
    expect(layout.shown(nameInput().closest('.name-row')!)).toBe(true);
    expect(addHeading()).toHaveFocus();
  } finally { layout.restore(); }
});

test('#100 B2, B3: a blank name or a bad quantity on submit still focuses the field to fix', () => {
  setup();
  submit();
  expect(nameInput()).toHaveFocus();
  fireEvent.change(nameInput(), { target: { value: '蘋果' } });
  fireEvent.change(screen.getByLabelText('數量'), { target: { value: '0' } });
  submit();
  expect(screen.getByLabelText('數量')).toHaveFocus();
  cleanup();
  setup('edit');
  fireEvent.change(nameInput(), { target: { value: ' ' } });
  submit();
  expect(nameInput()).toHaveFocus();
});

test('#100: the focused add and edit headings show no outline, as before', () => {
  const sheet = document.createElement('style');
  sheet.textContent = styles;
  document.head.append(sheet);
  // jsdom computes no outline, so the rule is read from the stylesheet and its selector checked against the heading.
  const outlineNone = (element: Element) => [...sheet.sheet!.cssRules].some((rule) => rule instanceof CSSStyleRule
    && rule.selectorText.includes(':focus') && element.matches(rule.selectorText) && rule.style.getPropertyValue('outline') === 'none');
  try {
    setup();
    expect(addHeading()).toHaveFocus();
    expect(outlineNone(addHeading())).toBe(true);
    cleanup();
    setup('edit');
    const heading = getRole('heading', { name: '編輯食材' });
    expect(heading).toHaveFocus();
    expect(outlineNone(heading)).toBe(true);
  } finally { sheet.remove(); }
});
