// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { NETWORK_ERROR_EVENT } from './network';
import {
  formatUpdated, isoWithOffset, lockProps, OfflineBar, OfflineRetry, useConnection, useHeightVariable, type Connection,
} from './offline';
import { icons } from './ui';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
});

const setOnline = (online: boolean) => Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });
const fire = (type: string, target: EventTarget = window) => act(() => { target.dispatchEvent(new Event(type)); });
function deferred() {
  let resolve!: (ok: boolean) => void;
  const promise = new Promise<boolean>((done) => { resolve = done; });
  return { promise, resolve };
}

test('the connection starts offline without a network or when opened offline, and online otherwise', () => {
  expect(renderHook(() => useConnection(async () => true)).result.current).toMatchObject({ status: 'online', readOnly: false });
  expect(renderHook(() => useConnection(async () => true, true)).result.current).toMatchObject({ status: 'offline', readOnly: true });
  setOnline(false);
  expect(renderHook(() => useConnection(async () => true)).result.current.status).toBe('offline');
});

test('coming back online syncs once, says so for 2 s, fades out and unlocks writing', async () => {
  vi.useFakeTimers();
  const run = deferred();
  const sync = vi.fn(() => run.promise);
  const { result } = renderHook(() => useConnection(sync));
  fire('offline');
  expect(result.current).toMatchObject({ status: 'offline', readOnly: true });
  fire('online');
  fire('online');
  const manual = result.current.reconnect();
  expect(sync).toHaveBeenCalledTimes(1);
  expect(result.current).toMatchObject({ status: 'syncing', readOnly: true });
  await act(async () => run.resolve(true));
  expect(await manual).toBe(true);
  expect(result.current).toMatchObject({ status: 'done', readOnly: false });
  await act(async () => vi.advanceTimersByTimeAsync(1999));
  expect(result.current.status).toBe('done');
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(result.current.status).toBe('leaving');
  await act(async () => vi.advanceTimersByTimeAsync(180));
  expect(result.current.status).toBe('online');
  // Online, there is nothing to sync.
  expect(await act(() => result.current.reconnect())).toBe(true);
  expect(sync).toHaveBeenCalledTimes(1);
});

test('a request failing during a sync ends it at once: its own fails it, with a retry, any other one is offline', async () => {
  const runs = [deferred(), deferred(), deferred(), deferred()];
  const lives: (() => boolean)[] = [];
  const sync = vi.fn((live: () => boolean) => {
    lives.push(live);
    return runs[sync.mock.calls.length - 1].promise;
  });
  const { result } = renderHook(() => useConnection(sync, true));
  const failed = (detail?: unknown) => act(() => { window.dispatchEvent(new CustomEvent(NETWORK_ERROR_EVENT, { detail })); });

  // The sync's own request (the event names its run) fails it, as its result would, without waiting for that result.
  let outcome!: Promise<boolean>;
  act(() => { outcome = result.current.reconnect(); });
  await failed(lives[0]);
  expect(lives[0]()).toBe(false);
  expect(await outcome).toBe(false);
  expect(result.current.status).toBe('failed');
  await act(async () => runs[0].resolve(true));
  expect(result.current.status).toBe('failed');

  // Another request: the network is gone, and the next run starts at once.
  act(() => { outcome = result.current.reconnect(); });
  expect(sync).toHaveBeenCalledTimes(2);
  await failed();
  expect(lives[1]()).toBe(false);
  expect(await outcome).toBe(false);
  expect(result.current).toMatchObject({ status: 'offline', readOnly: true });
  act(() => { outcome = result.current.reconnect(); });
  expect(sync).toHaveBeenCalledTimes(3);

  // Its own request failing with the device offline is offline too.
  setOnline(false);
  await failed(lives[2]);
  expect(await outcome).toBe(false);
  expect(result.current.status).toBe('offline');
  setOnline(true);

  // The next sync starts clean, and the ended ones answering late change nothing.
  act(() => { outcome = result.current.reconnect(); });
  await act(async () => {
    runs[1].resolve(true);
    runs[2].resolve(true);
    runs[3].resolve(true);
  });
  expect(await outcome).toBe(true);
  expect(result.current.status).toBe('done');
});

test('with reduced motion the "updated" bar goes away without fading', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }));
  const { result } = renderHook(() => useConnection(async () => true, true));
  await act(() => result.current.reconnect());
  expect(result.current.status).toBe('done');
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(result.current.status).toBe('online');
});

test('a failed sync stays read-only; it is offline again when the network is gone', async () => {
  const sync = vi.fn(async () => false);
  const { result } = renderHook(() => useConnection(sync, true));
  expect(await act(() => result.current.reconnect())).toBe(false);
  expect(result.current).toMatchObject({ status: 'failed', readOnly: true });
  setOnline(false);
  expect(await act(() => result.current.reconnect())).toBe(false);
  expect(result.current.status).toBe('offline');
});

test('a sync that rejects or throws fails like an unsuccessful one, and the next attempt runs again', async () => {
  const sync = vi.fn<() => Promise<boolean>>()
    .mockRejectedValueOnce(new Error('beforeSync failed'))
    .mockImplementationOnce(() => { throw new Error('list read failed'); })
    .mockResolvedValueOnce(true);
  const { result } = renderHook(() => useConnection(sync, true));
  expect(await act(() => result.current.reconnect())).toBe(false);
  expect(result.current).toMatchObject({ status: 'failed', readOnly: true });
  setOnline(false);
  expect(await act(() => result.current.reconnect())).toBe(false);
  expect(result.current).toMatchObject({ status: 'offline', readOnly: true });
  setOnline(true);
  expect(await act(() => result.current.reconnect())).toBe(true);
  expect(sync).toHaveBeenCalledTimes(3);
  expect(result.current).toMatchObject({ status: 'done', readOnly: false });
});

test('losing the network during a sync goes back to offline and ignores that sync', async () => {
  const run = deferred();
  const { result } = renderHook(() => useConnection(() => run.promise, true));
  let outcome!: Promise<boolean>;
  act(() => { outcome = result.current.reconnect(); });
  expect(result.current.status).toBe('syncing');
  fire('offline');
  await act(async () => run.resolve(true));
  expect(await outcome).toBe(false);
  expect(result.current.status).toBe('offline');
});

test('a request that cannot reach the server makes the app offline; coming back to the app syncs', async () => {
  const sync = vi.fn(async () => true);
  const { result, unmount } = renderHook(() => useConnection(sync));
  fire(NETWORK_ERROR_EVENT);
  expect(result.current.status).toBe('offline');
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  fire('visibilitychange', document);
  expect(sync).not.toHaveBeenCalled();
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(sync).toHaveBeenCalledTimes(1);
  expect(result.current.status).toBe('done');
  unmount();
  fire('online');
  expect(sync).toHaveBeenCalledTimes(1);
});

test.each([
  [new Date(2026, 11, 20, 14, 32), '今天 14:32'],
  [new Date(2026, 11, 19, 21, 5), '昨天 21:05'],
  [new Date(2026, 11, 18, 9, 10), '12/18 09:10'],
  [new Date(2026, 0, 1, 0, 0), '01/01 00:00'],
  [new Date(2025, 11, 30, 9, 10), '2025/12/30 09:10'],
  [new Date(2025, 11, 31, 23, 59), '2025/12/31 23:59'],
])('the last update %s reads as %s on the device clock', (date, text) => {
  expect(formatUpdated(date.getTime(), new Date(2026, 11, 20, 23, 0))).toBe(text);
});

test('yesterday is the previous calendar day on the device, also on the first of the month', () => {
  expect(formatUpdated(new Date(2026, 11, 31, 23, 0).getTime(), new Date(2027, 0, 1, 0, 30))).toBe('昨天 23:00');
  expect(formatUpdated(new Date(2026, 11, 30, 23, 0).getTime(), new Date(2027, 0, 1, 0, 30))).toBe('2026/12/30 23:00');
  expect(formatUpdated(new Date(2027, 1, 28, 23, 0).getTime(), new Date(2027, 2, 1, 0, 30))).toBe('昨天 23:00');
  // 23 hours apart but on the same day is still today.
  expect(formatUpdated(new Date(2026, 11, 20, 0, 30).getTime(), new Date(2026, 11, 20, 23, 30))).toBe('今天 00:30');
});

test.each([[-480, '+08:00'], [0, '+00:00'], [330, '-05:30']])('the machine-readable time carries the device offset %s', (offset, zone) => {
  vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(offset);
  const timestamp = new Date(2026, 11, 20, 14, 32, 5).getTime();
  expect(isoWithOffset(timestamp)).toBe(`2026-12-20T14:32:05${zone}`);
});

test('the machine-readable time names the same instant as the shown time', () => {
  const timestamp = new Date(2026, 11, 20, 14, 32).getTime();
  expect(Date.parse(isoWithOffset(timestamp))).toBe(timestamp);
});

const lock = (readOnly: boolean) => ({ readOnly, block: () => readOnly, describedBy: 'offline-status' });

test.each([
  ['online keeps its own disabled rule', false, false, true, undefined, { disabled: true, 'aria-disabled': undefined, 'aria-describedby': undefined }],
  ['online keeps its own description', false, false, false, 'hint', { disabled: false, 'aria-disabled': undefined, 'aria-describedby': 'hint' }],
  ['a request in flight stays natively disabled', true, true, false, undefined, { disabled: true, 'aria-disabled': undefined, 'aria-describedby': undefined }],
  ['read-only replaces the online rule', true, false, true, undefined, { disabled: false, 'aria-disabled': true, 'aria-describedby': 'offline-status' }],
  ['read-only adds its reason to a description', true, false, false, 'hint', { disabled: false, 'aria-disabled': true, 'aria-describedby': 'hint offline-status' }],
])('write controls: %s', (_case, readOnly, inFlight, disabled, describedBy, expected) => {
  expect(lockProps(lock(readOnly), inFlight, disabled, describedBy)).toEqual(expected);
});

function Measured({ shown }: { shown: boolean }) {
  const height = useHeightVariable('--thing-h');
  const shell = useRef<HTMLDivElement>(null);
  return <div className="shell" ref={shell}>{shown && <p ref={height}>thing</p>}</div>;
}

test('a measured element writes its height on the shell while it is shown', () => {
  const observers: { callback: () => void; disconnect: ReturnType<typeof vi.fn> }[] = [];
  vi.stubGlobal('ResizeObserver', class {
    disconnect = vi.fn();
    constructor(public callback: () => void) { observers.push(this); }
    observe() {}
  });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(63);
  const { container, rerender } = render(<Measured shown />);
  const shell = container.querySelector<HTMLElement>('.shell')!;
  act(() => observers[0].callback());
  expect(shell.style.getPropertyValue('--thing-h')).toBe('63px');
  rerender(<Measured shown={false} />);
  expect(observers[0].disconnect).toHaveBeenCalled();
  expect(shell.style.getPropertyValue('--thing-h')).toBe('');
});

test('without ResizeObserver the element is simply not measured', () => {
  vi.stubGlobal('ResizeObserver', undefined);
  const { container } = render(<Measured shown />);
  expect(container.querySelector<HTMLElement>('.shell')!.style.getPropertyValue('--thing-h')).toBe('');
});

const at = new Date(2026, 11, 20, 14, 32).getTime();
const connection = (status: Connection['status'], reconnect = vi.fn(async () => true)): Connection =>
  ({ status, readOnly: status === 'offline' || status === 'syncing' || status === 'failed', reconnect });
const bar = () => document.getElementById('offline-status')!;

test.each([
  ['online', null, null],
  ['offline', '離線模式・最後更新 今天 14:32目前僅供瀏覽，連線後可編輯', ''],
  ['syncing', '已恢復連線，正在更新資料…畫面仍是 今天 14:32 的資料', ' is-syncing'],
  ['done', '已更新至最新資料', ' is-done'],
  ['leaving', '已更新至最新資料', ' is-done is-leaving'],
  ['failed', '已恢復連線，但無法更新資料目前仍顯示上次的清單，暫時只能瀏覽重試', ''],
] as const)('the offline bar when %s', (status, text, state) => {
  vi.setSystemTime(new Date(2026, 11, 20, 18, 0));
  render(<main><OfflineBar connection={connection(status)} updatedAt={at} silent={false} /></main>);
  if (text === null) {
    expect(document.getElementById('offline-status')).toBeNull();
    return;
  }
  expect(bar()).toHaveAttribute('role', 'status');
  expect(bar()).toHaveClass(`offline-bar${state}`, { exact: true });
  expect(bar()).toHaveTextContent(text);
  const time = bar().querySelector('time');
  if (status === 'offline' || status === 'syncing') expect(time).toHaveAttribute('datetime', isoWithOffset(at));
  else expect(time).toBeNull();
});

test('without a time the bar leaves out the last update', () => {
  const { rerender } = render(<OfflineBar connection={connection('offline')} updatedAt={null} silent={false} />);
  expect(bar()).toHaveTextContent(/^離線模式目前僅供瀏覽，連線後可編輯$/);
  rerender(<OfflineBar connection={connection('syncing')} updatedAt={null} silent={false} />);
  expect(bar()).toHaveTextContent(/^已恢復連線，正在更新資料…$/);
  // Being silenced empties the text for a moment so the same message is announced again.
  rerender(<OfflineBar connection={connection('offline')} updatedAt={null} silent />);
  expect(bar()).toHaveTextContent(/^$/);
});

let statusSetter: (status: Connection['status']) => void;
function RetryBar({ outcome }: { outcome: { current: ReturnType<typeof deferred> } }) {
  const [status, setStatus] = useState<Connection['status']>('failed');
  statusSetter = setStatus;
  const reconnect = () => {
    setStatus('syncing');
    return outcome.current.promise.then((ok) => { setStatus(ok ? 'done' : 'failed'); return ok; });
  };
  return <main><h1 tabIndex={-1}>庫存</h1><OfflineBar connection={{ status, readOnly: true, reconnect }} updatedAt={at} silent={false} /></main>;
}

test('retrying from the bar keeps the same focused button, announces a repeated failure, and hands focus to the heading on success', async () => {
  vi.useFakeTimers();
  const outcome = { current: deferred() };
  render(<RetryBar outcome={outcome} />);
  const button = screen.getByRole('button', { name: '重試' });
  button.focus();
  fireEvent.click(button);
  expect(button).toHaveTextContent('重試中…');
  expect(button).toHaveAttribute('aria-disabled', 'true');
  expect(button).not.toBeDisabled();
  expect(bar()).toHaveClass('is-syncing');
  fireEvent.click(button);
  await act(async () => outcome.current.resolve(false));
  expect(screen.getByRole('button', { name: '重試' })).toBe(button);
  expect(button).toHaveFocus();
  expect(button).not.toHaveAttribute('aria-disabled');
  expect(bar().querySelector('.offline-text')).toBeEmptyDOMElement();
  await act(async () => vi.advanceTimersByTimeAsync(50));
  expect(bar()).toHaveTextContent('已恢復連線，但無法更新資料');

  outcome.current = deferred();
  fireEvent.click(button);
  await act(async () => outcome.current.resolve(true));
  expect(screen.getByRole('heading', { name: '庫存' })).toHaveFocus();
  expect(screen.queryByRole('button')).toBeNull();
  expect(bar()).toHaveTextContent('已更新至最新資料');
  act(() => statusSetter('failed'));
  // A retry whose button is no longer focused moves nothing.
  outcome.current = deferred();
  fireEvent.click(screen.getByRole('button', { name: '重試' }));
  await act(async () => outcome.current.resolve(true));
  expect(screen.getByRole('heading', { name: '庫存' })).toHaveFocus();
});

test('the bar ignores retry while an automatic sync is running', () => {
  const reconnect = vi.fn(async () => true);
  const { rerender } = render(<OfflineBar connection={connection('failed', reconnect)} updatedAt={at} silent={false} />);
  const button = screen.getByRole('button', { name: '重試' });
  rerender(<OfflineBar connection={connection('syncing', reconnect)} updatedAt={at} silent={false} />);
  expect(button).not.toBeInTheDocument();
  rerender(<OfflineBar connection={connection('failed', reconnect)} updatedAt={at} silent={false} />);
  rerender(<OfflineBar connection={{ ...connection('failed', reconnect), status: 'syncing' }} updatedAt={at} silent={false} />);
  expect(reconnect).not.toHaveBeenCalled();
});

test('the offline retry button stays busy for at least 600 ms, announces each failure again and keeps focus', async () => {
  vi.useFakeTimers();
  let outcome = deferred();
  const retry = vi.fn(() => outcome.promise);
  render(<OfflineRetry icon={icons.wifiOff} title="目前沒有網路" text="本機還沒有可以瀏覽的清單資料。" retry={retry} hint="提示" />);
  const button = screen.getByRole('button', { name: '重試' });
  const feedback = document.querySelector('.empty-feedback')!;
  expect(feedback).toHaveAttribute('role', 'status');
  expect(feedback).toBeEmptyDOMElement();
  expect(screen.getByText('提示')).toHaveClass('offline-hint');
  button.focus();
  fireEvent.click(button);
  fireEvent.click(button);
  expect(retry).toHaveBeenCalledTimes(1);
  expect(button).toHaveClass('is-busy');
  expect(button).toHaveAttribute('aria-disabled', 'true');
  expect(button).toHaveTextContent('重試中…');
  await act(async () => outcome.resolve(false));
  await act(async () => vi.advanceTimersByTimeAsync(599));
  expect(button).toHaveTextContent('重試中…');
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(button).toHaveTextContent(/^重試$/);
  expect(button).not.toHaveAttribute('aria-disabled');
  expect(button).toHaveFocus();
  expect(feedback).toBeEmptyDOMElement();
  await act(async () => vi.advanceTimersByTimeAsync(50));
  expect(feedback).toHaveTextContent('仍然沒有網路，請連線後再試。');

  // A slow answer needs no extra wait, and the old message is cleared before the new one.
  outcome = deferred();
  fireEvent.click(button);
  expect(feedback).toBeEmptyDOMElement();
  await act(async () => vi.advanceTimersByTimeAsync(700));
  await act(async () => outcome.resolve(false));
  expect(button).toHaveTextContent(/^重試$/);
  await act(async () => vi.advanceTimersByTimeAsync(50));
  expect(feedback).toHaveTextContent('仍然沒有網路，請連線後再試。');

  outcome = deferred();
  fireEvent.click(button);
  await act(async () => outcome.resolve(true));
  await act(async () => vi.advanceTimersByTimeAsync(600));
  expect(button).toHaveTextContent(/^重試$/);
  expect(feedback).toBeEmptyDOMElement();
});

test('when the notice gives way to the content, focus on its button goes to the page heading; elsewhere it stays', () => {
  const retry = async () => true;
  const { rerender } = render(<main><h1 tabIndex={-1}>今天</h1>
    <OfflineRetry icon={icons.wifiOff} title="目前沒有網路" text="說明" retry={retry} /></main>);
  screen.getByRole('button', { name: '重試' }).focus();
  rerender(<main><h1 tabIndex={-1}>今天</h1></main>);
  expect(screen.getByRole('heading', { name: '今天' })).toHaveFocus();

  rerender(<main><h1 tabIndex={-1}>今天</h1><button>其他</button><OfflineRetry icon={icons.wifiOff} title="目前沒有網路" text="說明" retry={retry} /></main>);
  screen.getByRole('button', { name: '其他' }).focus();
  rerender(<main><h1 tabIndex={-1}>今天</h1><button>其他</button></main>);
  expect(screen.getByRole('button', { name: '其他' })).toHaveFocus();
});

test('a notice replacing focused content takes focus on its heading; otherwise focus is left alone', () => {
  const retry = async () => false;
  render(<OfflineRetry icon={icons.household} title="家庭設定需要網路連線" text="說明" retry={retry} takeFocus />);
  expect(screen.getByRole('heading', { name: '家庭設定需要網路連線' })).toHaveFocus();
  expect(screen.getByRole('heading', { name: '家庭設定需要網路連線' })).toHaveAttribute('tabindex', '-1');
  cleanup();
  const { rerender } = render(<button>留著</button>);
  screen.getByRole('button', { name: '留著' }).focus();
  rerender(<><button>留著</button><OfflineRetry icon={icons.household} title="家庭設定需要網路連線" text="說明" retry={retry} takeFocus /></>);
  expect(screen.getByRole('button', { name: '留著' })).toHaveFocus();
  cleanup();
  render(<OfflineRetry icon={icons.household} title="家庭設定需要網路連線" text="說明" retry={retry} />);
  expect(document.body).toHaveFocus();
});

function Reconnecting({ sync }: { sync: () => Promise<boolean> }) {
  const connection = useConnection(sync, true);
  return <main><h1 tabIndex={-1}>庫存</h1><OfflineBar connection={connection} updatedAt={at} silent={false} />
    <OfflineRetry icon={icons.wifiOff} title="目前沒有網路" text="本機還沒有可以瀏覽的清單資料。" retry={connection.reconnect} /></main>;
}

test('a reconnect the network dropped during ends at once for its retry buttons, even with its requests unanswered', async () => {
  vi.useFakeTimers();
  const runs: ReturnType<typeof deferred>[] = [];
  const sync = vi.fn(() => {
    runs.push(deferred());
    return runs[runs.length - 1].promise;
  });
  render(<Reconnecting sync={sync} />);
  const notice = () => document.querySelector('.offline-empty .btn')!;
  // The notice's retry starts a run whose requests never answer.
  fireEvent.click(notice());
  expect(notice()).toHaveTextContent('重試中…');
  fire('offline');
  await act(async () => vi.advanceTimersByTimeAsync(600));
  expect(notice()).toHaveTextContent(/^重試$/);
  expect(notice()).not.toHaveAttribute('aria-disabled');
  await act(async () => vi.advanceTimersByTimeAsync(50));
  expect(screen.getByText('仍然沒有網路，請連線後再試。')).toBeInTheDocument();
  // Pressed again, it starts the new connection's own run.
  fireEvent.click(notice());
  expect(sync).toHaveBeenCalledTimes(2);
  await act(async () => runs[1].resolve(false));
  await act(async () => vi.advanceTimersByTimeAsync(600));
  expect(bar()).toHaveTextContent('已恢復連線，但無法更新資料');

  // The bar's retry starts a run that never answers either; the network drops and the next run fails again.
  const barButton = () => within(bar()).getByRole('button');
  fireEvent.click(barButton());
  expect(barButton()).toHaveAttribute('aria-disabled', 'true');
  fire('offline');
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(within(bar()).queryByRole('button')).toBeNull();
  fire('online');
  expect(sync).toHaveBeenCalledTimes(4);
  await act(async () => runs[3].resolve(false));
  expect(barButton()).toHaveTextContent(/^重試$/);
  expect(barButton()).not.toHaveAttribute('aria-disabled');
  fireEvent.click(barButton());
  expect(sync).toHaveBeenCalledTimes(5);
});
