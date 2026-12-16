// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { UseFoodSheet } from './UseFoodSheet';
import type { FoodItem } from './inventoryApi';

const food: FoodItem = { id: 'x', name: '白米', quantity: 3, unit: '包', location: 'pantry', category: 'staple', expiresAt: null, createdAt: '', status: 'active' };
let dialogShowModal: PropertyDescriptor | undefined;
afterEach(() => {
  cleanup();
  if (dialogShowModal) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', dialogShowModal);
  else delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).showModal;
  dialogShowModal = undefined;
});
test('partial use validates remaining amount, can return to full use, retries failures and closes on save', async () => {
  const submit = vi.fn().mockResolvedValueOnce('failed').mockResolvedValueOnce('saved');
  const close = vi.fn();
  render(<UseFoodSheet item={food} submit={submit} close={close} />);
  expect(screen.getByText(/常溫/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '用掉一部分' }));
  const input = screen.getByLabelText('剩下多少？');
  fireEvent.change(input, { target: { value: '3' } });
  expect(screen.getByRole('alert')).toHaveTextContent(/要比目前的 3 包 少/);
  fireEvent.change(input, { target: { value: '1' } });
  fireEvent.click(screen.getByRole('button', { name: '更新為 1 包' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('沒有儲存成功');
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  fireEvent.click(screen.getByRole('button', { name: '全部用完' }));
  expect(submit).toHaveBeenLastCalledWith(undefined);
  await waitFor(() => expect(close).toHaveBeenCalled());
});

test('zero remaining means fully consumed and the dialog closes on cancel', () => {
  const submit = vi.fn().mockResolvedValue('conflict');
  const close = vi.fn();
  render(<UseFoodSheet item={food} submit={submit} close={close} />);
  fireEvent.click(screen.getByRole('button', { name: '用掉一部分' }));
  fireEvent.change(screen.getByLabelText('剩下多少？'), { target: { value: '0' } });
  fireEvent.click(screen.getByRole('button', { name: '關閉' }));
  expect(close).toHaveBeenCalled();
});

test('partial quantity rejects empty and negative values and reports failed saves', async () => {
  const submit = vi.fn().mockResolvedValue('failed');
  render(<UseFoodSheet item={food} submit={submit} close={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '用掉一部分' }));
  const input = screen.getByLabelText('剩下多少？');
  fireEvent.change(input, { target: { value: '' } });
  expect(screen.getByRole('alert')).toHaveTextContent('要比目前的 3 包 少');
  expect(screen.getByRole('button', { name: /更新為/ })).toBeDisabled();
  fireEvent.change(input, { target: { value: '-1' } });
  expect(screen.getByRole('button', { name: /更新為/ })).toBeDisabled();
  fireEvent.change(input, { target: { value: '2' } });
  fireEvent.click(screen.getByRole('button', { name: '更新為 2 包' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('沒有儲存成功');
  expect(submit).toHaveBeenCalledWith(2);
});

test('an absent showModal falls back to the open attribute and cancel closes', () => {
  dialogShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: undefined });
  const close = vi.fn();
  render(<UseFoodSheet item={food} submit={vi.fn()} close={close} />);
  expect(screen.getByRole('dialog')).toHaveAttribute('open');
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(close).toHaveBeenCalled();
});
