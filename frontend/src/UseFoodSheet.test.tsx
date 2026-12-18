// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { UseFoodSheet } from './UseFoodSheet';
import type { FoodItem } from './inventoryApi';

const food: FoodItem = { id: 'x', name: '白米', quantity: 3, unit: '包', location: 'pantry', category: 'staple', expiresAt: null, createdAt: '', status: 'active' };
let dialogShowModal: PropertyDescriptor | undefined;
let dialogClose: PropertyDescriptor | undefined;
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (dialogShowModal) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', dialogShowModal);
  else delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).showModal;
  if (dialogClose) Object.defineProperty(HTMLDialogElement.prototype, 'close', dialogClose);
  else delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).close;
  dialogShowModal = undefined;
  dialogClose = undefined;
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
  dialogClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close');
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: undefined });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: undefined });
  const close = vi.fn();
  render(<UseFoodSheet item={food} submit={vi.fn()} close={close} />);
  expect(screen.getByRole('dialog')).toHaveAttribute('open');
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(close).toHaveBeenCalled();
});

test('unmounting an already closed dialog skips native close', () => {
  dialogClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close');
  const close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: close });
  const view = render(<UseFoodSheet item={food} submit={vi.fn()} close={vi.fn()} />);
  const dialog = screen.getByRole('dialog');
  close.call(dialog);
  view.unmount();
  expect(close).toHaveBeenCalledOnce();
});

test('native modal methods are used and closing the mounted dialog restores overflow', () => {
  dialogShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');
  dialogClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close');
  const showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  const close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: showModal });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: close });
  document.body.style.overflow = 'auto';
  const view = render(<UseFoodSheet item={food} submit={vi.fn()} close={vi.fn()} />);
  expect(showModal).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: '全部用完' })).toHaveFocus();
  // The native ::backdrop covers the page; the fallback backdrop is only for the non-modal panel.
  expect(document.querySelector('.sheet-backdrop')).not.toBeInTheDocument();
  view.unmount();
  expect(close).toHaveBeenCalledOnce();
  expect(document.body.style.overflow).toBe('auto');
});

test('remaining quantity step buttons handle finite and empty values, and backdrop closes', () => {
  const close = vi.fn();
  render(<UseFoodSheet item={food} submit={vi.fn()} close={close} />);
  fireEvent.click(screen.getByRole('button', { name: '用掉一部分' }));
  const input = screen.getByLabelText('剩下多少？');
  fireEvent.click(screen.getByRole('button', { name: '增加剩餘數量' }));
  expect(input).toHaveValue(3);
  fireEvent.click(screen.getByRole('button', { name: '減少剩餘數量' }));
  expect(input).toHaveValue(2);
  fireEvent.change(input, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: '增加剩餘數量' }));
  expect(input).toHaveValue(1);
  fireEvent.click(screen.getByRole('dialog', { name: '用掉 白米' }));
  expect(close).toHaveBeenCalledOnce();
});

test('cancel events close the use dialog', () => {
  const close = vi.fn();
  render(<UseFoodSheet item={food} submit={vi.fn()} close={close} />);
  fireEvent(document.querySelector('dialog')!, new Event('cancel', { bubbles: true, cancelable: true }));
  expect(close).toHaveBeenCalledOnce();
});

test('the use panel opens on full use, moves to the quantity for partial use, and back returns to partial use', () => {
  const frames: FrameRequestCallback[] = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => frames.push(callback));
  const nextFrame = () => frames.splice(0).forEach((callback) => callback(0));
  render(<UseFoodSheet item={food} submit={vi.fn()} close={vi.fn()} />);
  expect(screen.getByRole('button', { name: '全部用完' })).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: '用掉一部分' }));
  nextFrame();
  expect(screen.getByLabelText('剩下多少？')).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  nextFrame();
  expect(screen.getByRole('button', { name: '用掉一部分' })).toHaveFocus();
});

test('without showModal, Escape closes the use panel directly', () => {
  // jsdom has no showModal, as in older browsers, so no native cancel event reaches the dialog.
  const close = vi.fn();
  render(<UseFoodSheet item={food} submit={vi.fn()} close={close} />);
  fireEvent.keyDown(screen.getByRole('button', { name: '全部用完' }), { key: 'Escape' });
  expect(close).toHaveBeenCalledOnce();
});
