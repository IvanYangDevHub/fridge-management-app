// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import * as api from './recognitionApi';

const send = vi.fn<typeof fetch>();
const quota = { limit: 30, used: 1, remaining: 29, resetsAt: '2027-01-03T00:00:00+08:00' };
const path = '/api/households/h/inventory';
afterEach(() => { vi.unstubAllGlobals(); send.mockReset(); vi.useRealTimers(); });

it('reads household status', async () => {
  const status = { aiAvailable: true, quota };
  vi.stubGlobal('fetch', send.mockResolvedValue(Response.json(status)));
  expect(await api.getRecognitionStatus('h')).toEqual(status);
  expect(send).toHaveBeenCalledWith(path + '/recognition/status', expect.objectContaining({ method: 'GET' }));
});

const item = { name: '奶', quantity: 1, unit: '份' };
const result = { source: 'qr', quota, date: '2027-01-02', warnings: ['name_too_long'], items: [{ ...item, expiresAt: null }] };

it('posts raw media without multipart', async () => {
  const body = new ArrayBuffer(48);
  const voice = { ...result, source: 'voice' };
  vi.stubGlobal('fetch', send.mockResolvedValue(Response.json(voice)));
  expect(await api.recognizeMedia('h', body, 'audio/wav')).toEqual(voice);
  expect(send).toHaveBeenCalledWith(path + '/recognition', expect.objectContaining({
    method: 'POST', body, headers: { 'content-type': 'audio/wav' },
  }));
});

it('times out after 45 seconds without retrying and respects caller cancellation', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', send.mockImplementation((_, init) => new Promise((_, reject) => {
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
  })));
  const pending = api.recognizeMedia('h', new Blob(), 'image/jpeg');
  vi.advanceTimersByTime(44999);
  expect(send.mock.calls[0][1]?.signal?.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  await expect(pending).rejects.toMatchObject({ code: 'timeout', isNetworkOrTimeout: true });
  expect(send).toHaveBeenCalledTimes(1);
  const controller = new AbortController();
  const cancelled = api.getRecognitionStatus('h', controller.signal);
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
});

it('preserves quota and message', async () => {
  const error = { quota, code: 'daily_limit_reached', message: '已用完' };
  vi.stubGlobal('fetch', send.mockResolvedValue(Response.json(error, { status: 429 })));
  await expect(api.recognizeMedia('h', new Blob(), 'image/jpeg')).rejects.toMatchObject(error);
});

it('sends only QR item fields sequentially and merges with latest metadata', async () => {
  let finish!: (response: Response) => void;
  const first = new Promise<Response>(resolve => { finish = resolve; });
  const last = { ...result, date: '2027-01-03', quota: { ...quota, used: 0 }, items: [{ name: '蛋' }] };
  vi.stubGlobal('fetch', send.mockReturnValueOnce(first).mockResolvedValueOnce(Response.json(last)));
  const pending = api.suggestQrItems('h', Array(51).fill({ ...item, private: true }));
  expect(send).toHaveBeenCalledTimes(1);
  finish(Response.json(result));
  expect(await pending).toEqual({ ...last, items: [...result.items, ...last.items], warnings: [...result.warnings, ...last.warnings] });
  expect(send.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual([
    [path + '/recognition/qr', { items: Array(50).fill(item) }], [path + '/recognition/qr', { items: [item] }],
  ]);
});

it.each([[422, 'qr_unreadable'], [400, 'invalid_request'], [413, 'payload_too_large'], [415, 'unsupported_media_type']] as const)(
  'stops QR batches on %i without uploading media', async (status, code) => {
    vi.stubGlobal('fetch', send.mockResolvedValueOnce(Response.json(result)).mockResolvedValueOnce(Response.json({ code }, { status })));
    await expect(api.suggestQrItems('h', Array(101).fill(item))).rejects.toMatchObject({ status, code });
    expect(send).toHaveBeenCalledTimes(2);
  });

const draft = { ...item, location: 'fridge' as const, category: 'other', expiresAt: null };
it.each([200, 201])('normalizes missing expiry on %i and includes explicit null in the request', async status => {
  const requestId = api.newBatchRequestId();
  expect(requestId).toMatch(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  const dated = { ...draft, expiresAt: '2027-01-04' };
  vi.stubGlobal('fetch', send.mockResolvedValue(Response.json({
    requestId, createdInventoryItems: [item, dated],
  }, { status })));
  expect(await api.saveInventoryBatch('h', requestId, [draft, dated])).toMatchObject({
    requestId, createdInventoryItems: [draft, dated],
  });
  expect(send.mock.calls[0][0]).toBe(path + '/batch');
  expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toEqual({ requestId, items: [draft, dated] });
});

it.each([401, 403, 500, 502, 201])('handles missing JSON on %i', async status => {
  vi.stubGlobal('fetch', send.mockResolvedValue(new Response(null, { status })));
  await expect(api.saveInventoryBatch('h', crypto.randomUUID(), [draft])).rejects.toMatchObject({ status, code: 'http_' + status });
});

it('distinguishes validation, conflict and disconnection', async () => {
  vi.stubGlobal('fetch', send.mockResolvedValueOnce(Response.json({ code: 'invalid_request', index: 0 }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ code: 'request_conflict' }, { status: 409 })).mockRejectedValue(new TypeError()));
  const save = () => api.saveInventoryBatch('h', crypto.randomUUID(), [draft]);
  await expect(save()).rejects.toMatchObject({ status: 400, index: 0 });
  await expect(save()).rejects.toMatchObject({ status: 409, code: 'request_conflict' });
  await expect(save()).rejects.toMatchObject({ status: 0, isNetworkOrTimeout: true });
});

it('treats a broken response stream after creation as an uncertain write', async () => {
  const response = new Response(null, { status: 201 });
  vi.spyOn(response, 'json').mockRejectedValue(new TypeError('disconnected'));
  vi.stubGlobal('fetch', send.mockResolvedValue(response));
  await expect(api.saveInventoryBatch('h', crypto.randomUUID(), [draft])).rejects.toMatchObject({ isNetworkOrTimeout: true });
});
