// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Sheet } from './ui';

/**
 * jsdom has no showModal and its close() fires no event, so the native dialog is modelled as browsers do it:
 * showModal() and close() change `open` at once, and close() queues the `close` event as a task (it is not dispatched
 * synchronously), so it lands after whatever else runs in the same task, such as StrictMode's second mount.
 */
const proto = HTMLDialogElement.prototype as Partial<HTMLDialogElement>;
const queueClose = (dialog: HTMLDialogElement) => setTimeout(() => dialog.dispatchEvent(new Event('close')), 0);
const nextTask = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
let showModal: ReturnType<typeof vi.fn>;
beforeEach(() => {
  showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.showModal = showModal as unknown as HTMLDialogElement['showModal'];
  proto.close = function (this: HTMLDialogElement) {
    if (!this.open) return;
    this.removeAttribute('open');
    queueClose(this);
  };
});
afterEach(() => {
  cleanup();
  delete proto.showModal;
  delete proto.close;
});

const sheet = (onClose: () => void) => <Sheet title="新增食材" className="test-sheet" onClose={onClose}><p>內容</p></Sheet>;

test('under StrictMode, the close queued by the first mount\'s cleanup does not close the remounted panel', async () => {
  const onClose = vi.fn();
  render(<StrictMode>{sheet(onClose)}</StrictMode>);
  const dialog = screen.getByRole('dialog') as HTMLDialogElement;
  // Mount, clean up (close() queues a close event), mount again (showModal).
  expect(showModal).toHaveBeenCalledTimes(2);
  await nextTask();
  expect(onClose).not.toHaveBeenCalled();
  expect(dialog).toHaveAttribute('open');
  expect(showModal).toHaveBeenCalledTimes(2);
});

test('a dialog the browser closes by itself is opened again and asked to close the usual way', async () => {
  const onClose = vi.fn();
  render(<StrictMode>{sheet(onClose)}</StrictMode>);
  const dialog = screen.getByRole('dialog') as HTMLDialogElement;
  await nextTask();
  // Chrome's CloseWatcher on a quick second Esc: the dialog closes without a cancel event, then `close` is delivered.
  dialog.removeAttribute('open');
  queueClose(dialog);
  await nextTask();
  expect(dialog).toHaveAttribute('open');
  expect(showModal).toHaveBeenCalledTimes(3);
  expect(onClose).toHaveBeenCalledOnce();
});

test('the close queued when the panel unmounts reaches no one', async () => {
  const onClose = vi.fn();
  const view = render(sheet(onClose));
  const dialog = screen.getByRole('dialog') as HTMLDialogElement;
  view.unmount();
  expect(dialog).not.toHaveAttribute('open');
  await nextTask();
  expect(onClose).not.toHaveBeenCalled();
  expect(showModal).toHaveBeenCalledOnce();
});
