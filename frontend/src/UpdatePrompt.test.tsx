// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import AuthApp from './AuthApp';

const sw = vi.hoisted(() => ({
  options: undefined as { onNeedRefresh?: () => void } | undefined,
  update: vi.fn<(reload?: boolean) => Promise<void>>(),
}));
vi.mock('virtual:pwa-register', () => ({
  registerSW: (options: { onNeedRefresh?: () => void }) => {
    sw.options = options;
    return sw.update;
  },
}));

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const setOnline = (online: boolean) => Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });

beforeEach(() => {
  history.replaceState(null, '', '/inventory');
  sw.update.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    switch (path) {
      case '/api/auth/config': return json({ mode: 'phase-two', googleClientId: 'client' });
      case '/api/auth/session': return json({ userId: 'alice', email: 'alice@gmail.com', canClaimLegacy: false });
      case '/api/households': return json([{ id: 'home', name: '台中家', role: 'owner' }]);
      default: return json([]);
    }
  }));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  setOnline(true);
});

async function openWithUpdate() {
  render(<AuthApp />);
  await screen.findByRole('heading', { name: '庫存' });
  expect(screen.queryByRole('region', { name: '版本更新' })).not.toBeInTheDocument();
  act(() => sw.options!.onNeedRefresh!());
  return screen.getByRole('region', { name: '版本更新' });
}

test('a waiting new version shows a light prompt above the "+" that does not take focus', async () => {
  const prompt = await openWithUpdate();
  expect(prompt).toHaveClass('update-prompt');
  expect(prompt.querySelector('p[role="status"]')).toHaveTextContent('有新版本可用');
  const buttons = [...prompt.querySelectorAll('button')].map((button) => button.textContent);
  expect(buttons).toEqual(['稍後', '更新']);
  expect(prompt.contains(document.activeElement)).toBe(false);
  expect(document.querySelector('.shell')).toHaveClass('update-visible');
});

test('"稍後" hides the prompt for as long as the app stays open', async () => {
  const prompt = await openWithUpdate();
  fireEvent.click(screen.getByRole('button', { name: '稍後' }));
  expect(prompt).not.toBeInTheDocument();
  act(() => sw.options!.onNeedRefresh!());
  expect(screen.queryByRole('region', { name: '版本更新' })).not.toBeInTheDocument();
  expect(sw.update).not.toHaveBeenCalled();
  expect(document.querySelector('.shell')).not.toHaveClass('update-visible');
});

test('"更新" lets the new version take over once, however often it is pressed', async () => {
  await openWithUpdate();
  vi.useFakeTimers();
  const button = screen.getByRole('button', { name: '更新' });
  button.focus();
  await act(async () => fireEvent.click(button));
  fireEvent.click(button);
  expect(sw.update).toHaveBeenCalledTimes(1);
  expect(sw.update).toHaveBeenCalledWith(true);
  expect(button).toHaveTextContent('更新中…');
  expect(button).toHaveAttribute('aria-disabled', 'true');
  expect(button).toHaveFocus();
});

test.each([
  ['offline', () => setOnline(false), 0],
  ['refused', () => sw.update.mockRejectedValue(new Error('no')), 0],
  ['never taking over', () => {}, 10_000],
])('an update that cannot happen (%s) restores the button and says why, again on every failure', async (_case, arrange, wait) => {
  await openWithUpdate();
  vi.useFakeTimers();
  arrange();
  const button = screen.getByRole('button', { name: '更新' });
  button.focus();
  await act(async () => fireEvent.click(button));
  await act(async () => vi.advanceTimersByTimeAsync(wait));
  expect(button).toHaveTextContent(/^更新$/);
  expect(button).not.toHaveAttribute('aria-disabled');
  expect(button).toHaveFocus();
  const error = document.querySelector('.update-error')!;
  expect(error).toHaveAttribute('role', 'status');
  expect(error).toBeEmptyDOMElement();
  await act(async () => vi.advanceTimersByTimeAsync(50));
  expect(error).toHaveTextContent('目前沒有網路，連線後再更新。');
  await act(async () => fireEvent.click(button));
  await act(async () => vi.advanceTimersByTimeAsync(wait));
  expect(error).toBeEmptyDOMElement();
  await act(async () => vi.advanceTimersByTimeAsync(50));
  expect(error).toHaveTextContent('目前沒有網路，連線後再更新。');
});

test('leaving the app while an update waits to take over cancels the wait', async () => {
  await openWithUpdate();
  vi.useFakeTimers();
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '更新' })));
  cleanup();
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(document.querySelector('.update-error')).toBeNull();
});
