// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import HouseholdApp from './HouseholdApp';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const renderHousehold = () => render(<RouterProvider router={createMemoryRouter(
  [{ path: '*', element: <HouseholdApp preferredHouseholdId="home" /> }], { initialEntries: ['/household'] })} />);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

test('members generate a private LINE command for the household they select and can retry a failure', async () => {
  let finishHome!: (response: Response) => void;
  const pendingHome = new Promise<Response>((resolve) => { finishHome = resolve; });
  let cottageAttempts = 0;
  const fetcher = vi.fn(async (path: string) => {
    switch (path) {
      case '/api/households': return json([
        { id: 'home', name: '台中家', role: 'member' },
        { id: 'cottage', name: '台北家', role: 'member' },
      ]);
      case '/api/households/home/line-binding': return pendingHome;
      case '/api/households/cottage/line-binding':
        return cottageAttempts++ === 0 ? json({}, 503) : json({ command: '綁定 cottage-code' });
      default: return json([]);
    }
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  renderHousehold();

  const selection = await screen.findByLabelText('目前家庭');
  const generate = () => screen.getByRole('button', { name: '產生 LINE 綁定指令' });
  expect(screen.getByText('將 LINE 綁定到「台中家」後，到期查詢與提醒都會使用這個家庭。')).toBeInTheDocument();
  await user.click(generate());
  expect(generate()).toBeDisabled();
  expect(fetcher).toHaveBeenCalledWith('/api/households/home/line-binding', { method: 'POST' });

  // A blocking write (§互斥): its POST is not aborted, so switching households waits until it is answered.
  expect(selection).toBeDisabled();
  fireEvent.change(selection, { target: { value: 'cottage' } });
  expect(screen.getByText('將 LINE 綁定到「台中家」後，到期查詢與提醒都會使用這個家庭。')).toBeInTheDocument();
  await act(async () => finishHome(json({ command: '綁定 private-home-code' })));
  expect(screen.getByLabelText('LINE 綁定指令')).toHaveValue('綁定 private-home-code');
  expect(selection).toBeEnabled();

  // Switching afterwards never shows the previous household's command.
  await user.selectOptions(selection, 'cottage');
  expect(screen.queryByLabelText('LINE 綁定指令')).not.toBeInTheDocument();
  expect(screen.getByText('將 LINE 綁定到「台北家」後，到期查詢與提醒都會使用這個家庭。')).toBeInTheDocument();
  await user.click(generate());
  expect(await screen.findByRole('alert')).toHaveTextContent('無法產生 LINE 綁定指令，請再試一次。');
  await user.click(generate());
  expect(await screen.findByLabelText('LINE 綁定指令')).toHaveValue('綁定 cottage-code');
  expect(screen.getByText('請在 10 分鐘內將這段指令私訊給鮮日子 LINE 官方帳號。')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(fetcher).toHaveBeenCalledWith('/api/households/cottage/line-binding', { method: 'POST' });
});

describe('copying the LINE command', () => {
  let commands: string[];
  const command = '綁定 0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF';

  beforeEach(() => {
    commands = [command, '綁定 FEDCBA9876543210FEDCBA9876543210FEDCBA9876543210'];
    vi.stubGlobal('fetch', vi.fn(async (path: string) => path === '/api/households'
      ? json([{ id: 'home', name: '台中家', role: 'member' }])
      : path === '/api/households/home/line-binding' ? json({ command: commands.shift() }) : json([])));
  });

  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(document, 'execCommand');
  });

  const setClipboard = (clipboard: unknown) =>
    Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
  const setExecCommand = (execCommand: unknown) =>
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
  const copyButton = () => screen.getByRole('button', { name: '複製 LINE 綁定指令' });
  const shownLabel = () => copyButton().querySelector('.copy-label')!.textContent;
  // The LINE section's own region: the household page also keeps one for saved names and labels.
  const liveRegion = () => screen.getByRole('heading', { name: 'LINE 到期提醒' }).closest('section')!.querySelector('[aria-live="polite"]')!;

  async function generateCommand() {
    const user = userEvent.setup();
    const view = renderHousehold();
    expect(await screen.findByRole('button', { name: '產生 LINE 綁定指令' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '複製 LINE 綁定指令' })).toBeNull();
    await user.click(screen.getByRole('button', { name: '產生 LINE 綁定指令' }));
    expect(await screen.findByLabelText('LINE 綁定指令')).toHaveValue(command);
    // Fake timers start once the command is on screen, so the 3-second checks are exact.
    vi.useFakeTimers();
    return view;
  }

  // userEvent waits on real timers, so clicks after the fake timers start go through fireEvent.
  async function press(button: HTMLElement) {
    button.focus();
    await act(async () => { fireEvent.click(button); });
  }

  test('copies the whole command, says "已複製" for 3 seconds, and restarts the 3 seconds on another click', async () => {
    const writeText = vi.fn(async () => {});
    await generateCommand();
    setClipboard({ writeText });
    expect(liveRegion()).toHaveClass('sr-only');
    expect(shownLabel()).toBe('複製');

    await press(copyButton());
    expect(writeText).toHaveBeenCalledWith(command);
    expect(shownLabel()).toBe('已複製');
    expect(copyButton()).toHaveClass('is-copied');
    expect(copyButton()).toHaveFocus();
    await act(async () => { vi.advanceTimersByTime(50); });
    expect(liveRegion()).toHaveTextContent('已複製 LINE 綁定指令');

    await act(async () => { vi.advanceTimersByTime(2000); });
    await press(copyButton());
    expect(writeText).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(2999); });
    expect(shownLabel()).toBe('已複製');
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(shownLabel()).toBe('複製');
    expect(copyButton()).not.toHaveClass('is-copied');
  });

  test.each([
    ['refuses', { writeText: vi.fn(async () => { throw new DOMException('denied', 'NotAllowedError'); }) }],
    ['is missing', undefined],
  ])('falls back to selecting the field and execCommand when the clipboard API %s, then returns focus to the button', async (_, clipboard) => {
    const execCommand = vi.fn(() => true);
    await generateCommand();
    setClipboard(clipboard);
    setExecCommand(execCommand);

    await press(copyButton());
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(shownLabel()).toBe('已複製');
    expect(screen.queryByText('無法自動複製，請手動複製。')).toBeNull();
    expect(copyButton()).toHaveFocus();
  });

  test.each([
    ['returns false', () => false],
    ['throws', () => { throw new Error('unsupported'); }],
  ])('without a clipboard API and when execCommand %s, the command is selected for manual copying', async (_, fallback) => {
    await generateCommand();
    setClipboard(undefined);
    setExecCommand(vi.fn(fallback));

    await press(copyButton());
    const field = screen.getByLabelText<HTMLInputElement>('LINE 綁定指令');
    expect(screen.getByText('無法自動複製，請手動複製。', { selector: 'p:not(.sr-only)' })).toHaveClass('line-copy-status', 'is-error');
    expect(field).toHaveFocus();
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, command.length]);
    expect(shownLabel()).toBe('複製');
    expect(copyButton()).toHaveAccessibleName('複製 LINE 綁定指令');
    await act(async () => { vi.advanceTimersByTime(50); });
    expect(liveRegion()).toHaveTextContent('無法自動複製，請手動複製。');
  });

  test('generating a new command resets a failed or copied state', async () => {
    await generateCommand();
    setClipboard(undefined);
    setExecCommand(vi.fn(() => false));
    await press(copyButton());
    await act(async () => { vi.advanceTimersByTime(50); });
    expect(screen.getAllByText('無法自動複製，請手動複製。')).toHaveLength(2);

    setClipboard({ writeText: vi.fn(async () => {}) });
    await press(copyButton());
    expect(shownLabel()).toBe('已複製');
    // The failure message disappears as soon as a later copy succeeds.
    expect(screen.queryByText('無法自動複製，請手動複製。', { selector: 'p:not(.sr-only)' })).toBeNull();
    await press(screen.getByRole('button', { name: '產生 LINE 綁定指令' }));
    expect(screen.getByLabelText('LINE 綁定指令')).toHaveValue('綁定 FEDCBA9876543210FEDCBA9876543210FEDCBA9876543210');
    expect(shownLabel()).toBe('複製');
    expect(liveRegion()).toBeEmptyDOMElement();
    // The pending announcement and the 3-second timer were cancelled with the reset.
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(liveRegion()).toBeEmptyDOMElement();
    expect(shownLabel()).toBe('複製');
  });

  function deferredClipboard() {
    let settle!: { resolve: () => void; reject: (error: unknown) => void };
    const writeText = vi.fn(() => new Promise<void>((resolve, reject) => { settle = { resolve, reject }; }));
    setClipboard({ writeText });
    return { writeText, settle: () => settle };
  }

  test.each([
    ['succeeds', (settle: { resolve: () => void }) => settle.resolve()],
    ['is refused', (settle: { reject: (error: unknown) => void }) => settle.reject(new DOMException('denied', 'NotAllowedError'))],
  ])('a copy that %s after a new command was generated leaves the new command untouched', async (_, finish) => {
    await generateCommand();
    const clipboard = deferredClipboard();
    const execCommand = vi.fn(() => false);
    setExecCommand(execCommand);
    await press(copyButton());
    expect(clipboard.writeText).toHaveBeenCalledWith(command);

    await press(screen.getByRole('button', { name: '產生 LINE 綁定指令' }));
    const field = screen.getByLabelText<HTMLInputElement>('LINE 綁定指令');
    expect(field).toHaveValue('綁定 FEDCBA9876543210FEDCBA9876543210FEDCBA9876543210');
    const generateButton = screen.getByRole('button', { name: '產生 LINE 綁定指令' });
    generateButton.focus();

    const timers = vi.getTimerCount();
    await act(async () => { finish(clipboard.settle()); });
    expect(execCommand).not.toHaveBeenCalled();
    expect(shownLabel()).toBe('複製');
    expect(copyButton()).not.toHaveClass('is-copied');
    expect(screen.queryByText('無法自動複製，請手動複製。')).toBeNull();
    expect(field).not.toHaveFocus();
    expect(field.selectionStart).toBe(field.selectionEnd);
    expect(generateButton).toHaveFocus();
    expect(vi.getTimerCount()).toBe(timers);
    await act(async () => { vi.advanceTimersByTime(50); });
    expect(liveRegion()).toBeEmptyDOMElement();
  });

  test('a copy that finishes after leaving the page starts no timers', async () => {
    const view = await generateCommand();
    const clipboard = deferredClipboard();
    await press(copyButton());
    view.unmount();
    const timers = vi.getTimerCount();
    await act(async () => { clipboard.settle().resolve(); });
    expect(vi.getTimerCount()).toBe(timers);
  });

  test('leaving the page clears the pending timers', async () => {
    const view = await generateCommand();
    setClipboard({ writeText: vi.fn(async () => {}) });
    await press(copyButton());
    const clearTimeout = vi.spyOn(window, 'clearTimeout');
    const pending = vi.getTimerCount();
    view.unmount();
    expect(clearTimeout).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBeLessThanOrEqual(pending - 2);
  });
});
