// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import type { QueuedFood } from './addQueue';
import { FoodSheet } from './FoodSheet';
import type { FoodItem } from './inventoryApi';
import { OfflineContext } from './offline';
import { UseFoodSheet } from './UseFoodSheet';
import type { SaveOutcome } from './useListSync';

const milk: FoodItem = { id: 'milk', name: '鮮奶', quantity: 2, unit: '瓶', location: 'fridge', category: 'dairy', expiresAt: null, createdAt: '2026-01-01', status: 'active', version: 1 };
const family: FoodItem = { ...milk, quantity: 1, version: 2 };

let goOffline: (readOnly: boolean) => void;
/** The Shell's lock, here switched by the test: the sheets only read whether writing is locked. */
function Connection({ children }: { children: ReactNode }) {
  const [readOnly, setReadOnly] = useState(false);
  goOffline = setReadOnly;
  return <OfflineContext.Provider value={{ readOnly, block: () => readOnly, describedBy: 'offline-status' }}>{children}</OfflineContext.Provider>;
}
const offline = (readOnly = true) => act(() => goOffline(readOnly));
const note = () => document.getElementById('sheet-offline-note');

function foodSheet(mode: 'add' | 'edit', update = vi.fn(async (): Promise<SaveOutcome> => 'saved'), failed: QueuedFood[] = [], current: FoodItem[] = [family]) {
  const queue = { entries: failed, add: vi.fn(), retry: vi.fn(), remove: vi.fn(), discardFailed: vi.fn(), forgetAdded: vi.fn() };
  const lists = { inventory: { update, current: () => current }, setToast: vi.fn() };
  const request = mode === 'edit' ? { mode, item: milk, trigger: null } : { mode, location: 'fridge' as const, trigger: null };
  render(<Connection><FoodSheet request={request} lists={lists as never} queue={queue as never} moreOpen={{ current: false }}
    guard={{ current: () => false }} close={vi.fn()} /></Connection>);
  return { queue, update };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

test('the add panel keeps everything typed offline, explains above its button, and sends nothing', async () => {
  vi.useFakeTimers();
  const { queue } = foodSheet('add');
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '豆腐' } });
  fireEvent.click(screen.getByRole('button', { name: '增加數量' }));
  fireEvent.click(screen.getByRole('button', { name: /更多欄位/ }));
  fireEvent.click(screen.getByLabelText('冷凍'));
  offline();
  const foot = document.querySelector('.sheet-foot')!;
  expect(foot.firstElementChild).toBe(note());
  expect(note()).toHaveAttribute('role', 'status');
  expect(note()).toHaveTextContent('目前離線，內容已保留，連線後可加入');
  const add = screen.getByRole('button', { name: '加入清單' });
  expect(add).toHaveAttribute('aria-disabled', 'true');
  expect(add).toHaveAttribute('aria-describedby', 'sheet-offline-note');
  expect(add).not.toBeDisabled();
  // Local filling-in stays available.
  fireEvent.click(screen.getByRole('button', { name: '增加數量' }));
  fireEvent.click(add);
  fireEvent.submit(document.querySelector('form')!);
  expect(queue.add).not.toHaveBeenCalled();
  expect(screen.getByLabelText('食材名稱')).toHaveValue('豆腐');
  expect(screen.getByLabelText('數量')).toHaveValue(3);
  expect(screen.getByLabelText('冷凍')).toBeChecked();
  expect(screen.getByRole('button', { name: /更多欄位/ })).toHaveAttribute('aria-expanded', 'true');
  // The reason is announced again: emptied, then written back.
  expect(note()).toBeEmptyDOMElement();
  await act(async () => vi.advanceTimersByTimeAsync(50));
  expect(note()).toHaveTextContent('目前離線，內容已保留，連線後可加入');

  offline(false);
  expect(note()).toBeNull();
  expect(add).not.toHaveAttribute('aria-disabled');
  expect(add).not.toHaveAttribute('aria-describedby');
  fireEvent.click(add);
  expect(queue.add).toHaveBeenCalledWith(expect.objectContaining({ name: '豆腐', quantity: 3, location: 'freezer' }));
});

test('offline, a blank add panel says only why nothing is sent, not that a name is missing', () => {
  foodSheet('add');
  const add = screen.getByRole('button', { name: '加入清單' });
  expect(add).toBeDisabled();
  offline();
  expect(add).not.toBeDisabled();
  fireEvent.click(add);
  expect(screen.queryByText('請輸入食材名稱')).not.toBeInTheDocument();
});

test('failed additions cannot be sent again offline, but can still be put back into the form', () => {
  const failed: QueuedFood[] = [{ key: 'a', item: { ...milk, name: '豆腐' }, status: 'failed', retried: false }];
  const { queue } = foodSheet('add', undefined, failed);
  offline();
  const retry = screen.getByRole('button', { name: '再試一次' });
  expect(retry).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(retry);
  expect(queue.retry).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '放回表單修改' }));
  expect(queue.remove).toHaveBeenCalledWith('a');
  offline(false);
  fireEvent.click(screen.getByRole('button', { name: '再試一次' }));
  expect(queue.retry).toHaveBeenCalled();
});

test('the edit panel keeps its changes offline and saves them once back', async () => {
  const update = vi.fn(async (): Promise<SaveOutcome> => 'saved');
  foodSheet('edit', update);
  fireEvent.change(screen.getByLabelText('食材名稱'), { target: { value: '低脂鮮奶' } });
  offline();
  expect(note()).toHaveTextContent('目前離線，內容已保留，連線後可儲存');
  const save = screen.getByRole('button', { name: '儲存變更' });
  expect(save).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(save);
  expect(update).not.toHaveBeenCalled();
  expect(screen.getByLabelText('食材名稱')).toHaveValue('低脂鮮奶');
  expect(screen.getByRole('button', { name: '取消編輯' })).not.toHaveAttribute('aria-disabled');
  offline(false);
  await act(async () => fireEvent.click(save));
  expect(update).toHaveBeenCalledTimes(1);
});

test('an edit whose answer never came reports that it was not saved', async () => {
  foodSheet('edit', vi.fn(async (): Promise<SaveOutcome> => 'unreachable'));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '儲存變更' })));
  expect(screen.getByText('沒有儲存成功，請再試一次。')).toBeInTheDocument();
});

test('a save running when the network drops keeps its native disabled state until it ends', async () => {
  let finish!: (outcome: SaveOutcome) => void;
  foodSheet('edit', vi.fn(() => new Promise<SaveOutcome>((resolve) => { finish = resolve; })));
  fireEvent.click(screen.getByRole('button', { name: '儲存變更' }));
  offline();
  const save = screen.getByRole('button', { name: '儲存變更' });
  expect(save).toBeDisabled();
  expect(save).not.toHaveAttribute('aria-disabled');
  await act(async () => finish('unreachable'));
  expect(save).not.toBeDisabled();
  expect(save).toHaveAttribute('aria-disabled', 'true');
});

test('the family-conflict choices that write are locked offline; the local one is not', async () => {
  const update = vi.fn().mockResolvedValueOnce('conflict').mockResolvedValue('saved');
  foodSheet('edit', update);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '儲存變更' })));
  offline();
  const resave = screen.getByRole('button', { name: '用我的修改再存一次' });
  expect(resave).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(resave);
  expect(update).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: '改用家人的版本' })).not.toHaveAttribute('aria-disabled');
  offline(false);
  await act(async () => fireEvent.click(resave));
  expect(update).toHaveBeenCalledTimes(2);
});

test('re-adding a food the family deleted is locked offline', async () => {
  const update = vi.fn().mockResolvedValueOnce('conflict').mockResolvedValue('saved');
  foodSheet('edit', update, [], []);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '儲存變更' })));
  offline();
  const readd = screen.getByRole('button', { name: '用我的內容重新加入' });
  expect(readd).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(readd);
  expect(update).toHaveBeenCalledTimes(1);
  offline(false);
  await act(async () => fireEvent.click(readd));
  expect(update).toHaveBeenCalledTimes(2);
});

test('the use panel stays open offline: "用掉一部分" and the amount stay available, saving does not', async () => {
  vi.useFakeTimers();
  const submit = vi.fn(async (): Promise<SaveOutcome> => 'saved');
  render(<Connection><UseFoodSheet item={milk} close={vi.fn()} submit={submit} /></Connection>);
  offline();
  const body = document.querySelector('.sheet-body')!;
  expect(body.firstElementChild).toBe(note());
  expect(note()).toHaveTextContent('目前離線，可以先填寫，連線後可儲存');
  const all = screen.getByRole('button', { name: '全部用完' });
  expect(all).toHaveAttribute('aria-disabled', 'true');
  expect(all).toHaveAttribute('aria-describedby', 'sheet-offline-note');
  fireEvent.click(all);
  expect(submit).not.toHaveBeenCalled();
  expect(note()).toBeEmptyDOMElement();
  await act(async () => vi.advanceTimersByTimeAsync(50));
  fireEvent.click(screen.getByRole('button', { name: '用掉一部分' }));
  fireEvent.click(screen.getByRole('button', { name: '減少剩餘數量' }));
  const save = screen.getByRole('button', { name: '全部用完' });
  expect(save).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(save);
  expect(submit).not.toHaveBeenCalled();
  expect(screen.getByLabelText('剩下多少？')).toHaveValue(0);
  offline(false);
  await act(async () => fireEvent.click(save));
  expect(submit).toHaveBeenCalledWith(undefined);
});

test('the use panel\'s own "用掉" on the first screen works once back online', async () => {
  const submit = vi.fn(async (): Promise<SaveOutcome> => 'unreachable');
  render(<Connection><UseFoodSheet item={milk} close={vi.fn()} submit={submit} /></Connection>);
  offline();
  offline(false);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '全部用完' })));
  expect(submit).toHaveBeenCalledTimes(1);
  expect(screen.getByText('沒有儲存成功，請再試一次。')).toBeInTheDocument();
});
