// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import { readBack } from './HouseholdEditors';
import { currentFetch, NETWORK_ERROR_EVENT, UNAUTHORIZED_EVENT } from './network';

afterEach(() => vi.unstubAllGlobals());

test('a request no longer current when it would be sent is never sent and tells the app nothing', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  const events = vi.fn();
  window.addEventListener(NETWORK_ERROR_EVENT, events);
  window.addEventListener(UNAUTHORIZED_EVENT, events);
  try {
    const sent = currentFetch(() => false, '/api/households');
    await expect(sent).rejects.toBeInstanceOf(DOMException);
    await expect(sent).rejects.toMatchObject({ name: 'AbortError' });
  } finally {
    window.removeEventListener(NETWORK_ERROR_EVENT, events);
    window.removeEventListener(UNAUTHORIZED_EVENT, events);
  }
  expect(fetcher).not.toHaveBeenCalled();
  expect(events).not.toHaveBeenCalled();
});

test('a read-back for a write whose sign-in or page is gone reads nothing and hands over', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  const pick = vi.fn();
  expect(await readBack('/api/auth/session', () => false, pick)).toBe('gone');
  expect(fetcher).not.toHaveBeenCalled();
  expect(pick).not.toHaveBeenCalled();
});

test('a read-back still current reads the latest value', async () => {
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ name: '新名' }), { status: 200 }));
  vi.stubGlobal('fetch', fetcher);
  expect(await readBack('/api/households', () => true, (data) => (data as { name: string }).name)).toEqual({ latest: '新名' });
  expect(fetcher).toHaveBeenCalledWith('/api/households', expect.objectContaining({ cache: 'no-store' }));
});
