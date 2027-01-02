// @vitest-environment jsdom
// #99: partial invoice QR lists, supplements and undecodable invoice codes. All data here is made up.
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { CaptureSheet } from './CaptureSheet';
import { revealRange } from './CapturePartial';
import { limit, unavailable, type Availability } from './captureDraft';
import { OfflineContext } from './offline';
import { preparePhotoJpeg } from './photoPrep';
import { readInvoiceQr } from './qrDecode';
import { getRole } from './test/roles';

vi.mock('./photoPrep');
vi.mock('./qrDecode');
vi.mock('./voiceRecorder', async importOriginal => ({
  ...await importOriginal<typeof import('./voiceRecorder')>(), isVoiceRecordingSupported: () => true,
}));

const quota = { remaining: 27, used: 3, limit: 30, resetsAt: new Date(Date.now() + 86400000).toISOString() };
const available = { quota, aiAvailable: true };
const food = (name: string, quantity = 1) => ({ name, unit: '份', quantity, location: 'pantry', category: 'grain',
  expiresAt: '2027-01-03', quantityDefaulted: false, locationSource: 'suggested', suggestionSource: 'preset' });
const result = (items: unknown[], source = 'qr', q: unknown = quota) => ({ items, date: '2027-01-01', source, warnings: [], quota: q });
const json = (value: unknown, status = 200) => Response.json(value, { status });
const failure = (status: number, code = 'invalid_request', extra = {}) => json({ code, ...extra }, status);
const qrItems = [{ name: '牛肉漢堡', quantity: 2, unit: '份' }, { name: '蘋果派', quantity: 1, unit: '份' }, { name: '可樂（中）', quantity: 2, unit: '份' }] as const;
const partialRead = (excluded = 1, items: readonly { name: string; quantity: number; unit: '份' }[] = qrItems) =>
  ({ status: 'partial' as const, items: [...items], recorded: 7, total: 12, excluded });
const listed = () => result(qrItems.map(({ name, quantity }) => food(name, quantity)));
const photo = new File(['data'], 'photo', { type: 'image/png' });
const receipt = new File(['receipt'], 'receipt', { type: 'image/png' });
const jpeg = new Blob(['jpeg'], { type: 'image/jpeg' });
const send = vi.fn<typeof fetch>();
const read = vi.mocked(readInvoiceQr);
const get = (text: string | RegExp) => screen.getByText(text);
const button = (name: string | RegExp) => getRole('button', { name });
const press = (name: string | RegExp) => fireEvent.click(button(name));
const flush = () => act(async () => {});
const respond = (...responses: (Response | Promise<Response>)[]) => {
  for (const response of responses) send.mockImplementationOnce(async () => response);
};
const url = (i = -1) => String(send.mock.calls.at(i)![0]);
const body = (i = -1) => JSON.parse(send.mock.calls.at(i)![1]!.body as string);
const list = () => document.querySelector('.cap-list')!.innerHTML;
const panel = () => document.querySelector('.cap-partial')!;
const message = () => document.querySelector('#cap-partial-msg')!;
const live = () => document.querySelector('#cap-live')!;
const picker = () => document.querySelector<HTMLInputElement>('#cap-partial-file')!;
const submit = () => document.querySelector<HTMLButtonElement>('#cap-submit')!;
const choose = (files: File[]) => fireEvent.change(picker(), { target: { files } });
const heading = () => document.querySelector('.capture-sheet h2');
const SAME = /^用 AI 看這張照片補充/;
const PHOTO = /^補拍交易明細/;
const RETRY = /^再試一次 （計 1 次）/;
const actions = () => [...panel().querySelectorAll('.cap-partial-actions button')].map(item => item.id);
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.stubGlobal('fetch', send);
  URL.createObjectURL = vi.fn(() => 'blob:test');
  URL.revokeObjectURL = vi.fn();
  vi.mocked(preparePhotoJpeg).mockResolvedValue(jpeg);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function open(status: Response | Promise<Response> = json(available)) {
  const lists = { scope: { householdId: 'home' }, owner: { userId: 'me' }, refused: 0, refuse: vi.fn(), setToast: vi.fn(),
    inventory: { token: () => ({ readSeq: 1 }), apply: vi.fn().mockResolvedValue('applied') } };
  const host = { lists, guard: { current: Boolean }, close: vi.fn(), showInventory: vi.fn() };
  const cached: Availability[] = [];
  respond(status);
  function App({ readOnly }: { readOnly: boolean }) {
    const [value, setValue] = useState<Availability>({});
    const cache = (next: Availability) => { cached.push(next); setValue(next); };
    return <OfflineContext.Provider value={{ readOnly, describedBy: '', block: Boolean }}>
      <CaptureSheet householdName="王家" host={host as never} status={value} cache={cache} manual={vi.fn()} />
    </OfflineContext.Provider>;
  }
  const view = render(<App readOnly={false} />);
  await flush();
  const offline = (readOnly: boolean) => view.rerender(<App readOnly={readOnly} />);
  const switchHome = () => { lists.scope.householdId = 'other'; offline(false); };
  return { ...host, cached, offline, switchHome };
}

async function pick(files = [photo]) {
  fireEvent.change(document.querySelector('input[type=file]')!, { target: { files } });
  await flush();
}

/** Opens a partial list: the codes recorded 7 of 12 lines, 3 of them read as items. */
async function partial(status?: Response | Promise<Response>, qr: Response = json(listed()), excluded = 1) {
  const host = await open(status);
  read.mockResolvedValue(partialRead(excluded));
  respond(qr);
  await pick();
  return host;
}

test('品項不完整：先顯示讀到的品項與面板，不呼叫 AI，可直接入庫', async () => {
  const { close } = await partial();
  expect(send).toHaveBeenCalledTimes(2);
  expect(url()).toMatch(/recognition\/qr$/);
  expect(body()).toEqual({ items: qrItems });
  expect(preparePhotoJpeg).not.toHaveBeenCalled();
  expect(get('共 3 項 · 來自發票 QR 碼（不完整）')).toBeVisible();
  expect(heading()).toHaveFocus();
  expect(panel()).toHaveAccessibleName('QR 碼只記錄了部分品項');
  expect(panel()).not.toHaveAttribute('aria-busy');
  expect(panel().nextElementSibling).toHaveClass('cap-summary');
  expect(get('這張發票共 12 項，QR 碼只記錄了 7 項。下面是讀到的品項，可以直接入庫，也可以先補上沒讀到的 5 項。')).toBeVisible();
  expect(get('QR 碼裡有 1 行數量是 0 或是折扣，不列入清單。')).toBeVisible();
  expect(document.querySelector('#cap-partial-quota')!.textContent).toBe('補拍和用 AI 補充都會用 AI 辨識。今天還能用 AI 辨識 27 次。');
  expect(actions()).toEqual(['cap-partial-photo', 'cap-partial-ai', 'cap-partial-manual']);
  expect(button('補拍交易明細 （計 1 次）')).toHaveAccessibleDescription(/今天還能用 AI 辨識 27 次/);
  expect(button('用 AI 看這張照片補充 （計 1 次）')).not.toHaveAttribute('aria-disabled');
  expect(picker()).toHaveAttribute('accept', 'image/*');
  expect(picker()).not.toHaveAttribute('capture');
  expect(document.querySelectorAll('input[type=file]')).toHaveLength(1);
  expect(screen.queryByText(/無法解碼/)).toBeNull();
  expect(live()).toHaveAttribute('role', 'status');
  expect(live()).toBeEmptyDOMElement();
  await act(() => new Promise(done => setTimeout(done, 450)));
  expect(live().textContent).toBe('QR 碼只記錄了部分品項，還有 5 項沒有讀到。');
  expect(submit()).toHaveTextContent('全部入庫（3 項）');
  respond(json({ createdInventoryItems: [] }, 201));
  fireEvent.click(submit());
  await flush();
  expect(body().items.map((item: { name: string }) => item.name)).toEqual(['牛肉漢堡', '蘋果派', '可樂（中）']);
  expect(close).toHaveBeenCalled();
});

test('QR 端點回 422：不送 AI，用讀到的品項建清單，不帶建議', async () => {
  const { cached } = await partial(undefined, failure(422, 'qr_unreadable'), 0);
  expect(send).toHaveBeenCalledTimes(2);
  expect(preparePhotoJpeg).not.toHaveBeenCalled();
  expect(cached).toEqual([available]);
  expect(get('這些品項沒有取得放的位置和保存期限建議，先填了「冷藏」「不設效期」，請逐項確認。')).toBeVisible();
  expect(screen.queryByText(/行數量是 0/)).toBeNull();
  expect(screen.getAllByText('冷藏')).toHaveLength(3);
  expect(screen.getAllByText('不設效期')).toHaveLength(3);
  expect(get(/今天還能用 AI 辨識/)).toBeVisible();
  respond(json({ createdInventoryItems: [] }, 201));
  fireEvent.click(submit());
  await flush();
  expect(body().items[0]).toEqual({ name: '牛肉漢堡', quantity: 2, unit: '份', location: 'fridge', category: 'other', expiresAt: null });
});

test('狀態查詢失敗又遇 422：次數說明沒有數字，按了才送 AI，之後才顯示次數', async () => {
  const { cached } = await partial(failure(500), failure(422, 'qr_unreadable'));
  expect(cached).toEqual([{}]);
  const note = () => document.querySelector('#cap-partial-quota')!;
  expect(note().textContent).toBe('補拍和用 AI 補充都會用 AI 辨識，每次計 1 次。');
  expect(button(SAME)).not.toHaveAttribute('aria-disabled');
  expect(send).toHaveBeenCalledTimes(2);
  press('手動加一項');
  expect(screen.getAllByText('手動加入')).toHaveLength(1);
  respond(json(result([food('牛奶')], 'image')));
  press(SAME);
  await flush();
  expect(url()).toMatch(/recognition$/);
  expect(note().textContent).toBe('補拍和用 AI 補充都會用 AI 辨識。今天還能用 AI 辨識 27 次。');
});

test('QR 端點 5xx：狀態卡重試只重送 QR，成功後進入品項不完整', async () => {
  await partial(undefined, failure(503));
  expect(get('辨識沒有成功，請再試一次。')).toBeVisible();
  respond(json(listed()));
  press('再試一次');
  await flush();
  expect(send.mock.calls.slice(1).map(([path]) => String(path))).toEqual([expect.stringMatching(/qr$/), expect.stringMatching(/qr$/)]);
  expect(body()).toEqual(body(-2));
  expect(preparePhotoJpeg).not.toHaveBeenCalled();
  expect(get('QR 碼只記錄了部分品項')).toBeVisible();
});

test('用原照片補充：補充中可改清單，合併保留修改、刪除與改名，同名不重複', async () => {
  await partial();
  fireEvent.click(screen.getAllByText('修改')[0]);
  respond(json([{ source: 'preset', location: 'fridge', category: 'grain', expiresAt: '2027-01-03' }]));
  fireEvent.change(screen.getByLabelText('品名'), { target: { value: '漢堡' } });
  await flush();
  press('改好了 漢堡');
  press('刪除 可樂（中）');
  const pending = deferred<Response>();
  respond(pending.promise);
  press(SAME);
  await flush();
  expect(preparePhotoJpeg).toHaveBeenCalledWith(photo);
  expect(send.mock.calls.at(-1)![1]!.body).toBe(jpeg);
  expect(button('取消補充')).toHaveFocus();
  expect(get('AI 正在看剛才的照片…')).toBeVisible();
  expect(get('照片會傳給 Google Gemini，辨識完不保存。通常 10 到 20 秒。')).toBeVisible();
  expect(live().textContent).toBe('AI 正在看剛才的照片，請稍候。');
  expect(live().closest('[aria-busy=true]')).toBeNull();
  expect(submit()).toBeDisabled();
  expect(get('正在補充品項，完成或取消後才能入庫。')).toBeVisible();
  expect(document.querySelector('.cap-partial-actions')).toBeNull();
  fireEvent.click(screen.getAllByText('修改')[1]);
  fireEvent.change(screen.getByLabelText('數量'), { target: { value: '4' } });
  pending.resolve(json(result(['雞塊', '冰紅茶', '蘋果派', '牛肉漢堡', '奶昔', '雞塊', '可樂（中）'].map(name => food(name)), 'image')));
  await flush();
  expect(message()).toHaveFocus();
  expect(message()).toHaveAttribute('role', 'status');
  expect(message()).toHaveClass('is-ok');
  expect(message().textContent).toBe('已補上 3 項，加在清單最後，標有「AI 補充」。有 4 項和清單上的品名相同，沒有重複加入。');
  expect(panel()).toHaveClass('is-done');
  expect(panel()).toHaveAccessibleName('已補上 3 項');
  expect(get('請再核對一次清單，還有缺的可以繼續補。')).toBeVisible();
  expect(screen.queryByText(/QR 碼只記錄了/)).toBeNull();
  expect(get('共 5 項 · 來自發票 QR 碼與 AI 補充')).toBeVisible();
  expect(actions()).toEqual(['cap-partial-photo', 'cap-partial-manual']);
  expect(live()).toBeEmptyDOMElement();
  expect(screen.getByLabelText('數量')).toHaveValue(4);
  expect(get('已刪除「可樂（中）」')).toBeVisible();
  const names = [...document.querySelectorAll('.cap-list > li')].map(item => item.querySelector('h3, span')!.textContent);
  expect(names).toEqual(['漢堡', '蘋果派', '已刪除「可樂（中）」', '雞塊', '冰紅茶', '奶昔']);
  expect(screen.getAllByText('AI 補充')).toHaveLength(3);
  expect(document.querySelectorAll('.cap-item.is-new')).toHaveLength(3);
  expect(submit()).toBeEnabled();
  respond(json({ createdInventoryItems: [] }, 201));
  fireEvent.click(submit());
  await flush();
  expect(body().items.map((item: { name: string; quantity: number }) => [item.name, item.quantity]))
    .toEqual([['漢堡', 2], ['蘋果派', 4], ['雞塊', 1], ['冰紅茶', 1], ['奶昔', 1]]);
});

test('連續補充：補上後補拍失敗，頭維持累計，再試一次重送補拍的照片', async () => {
  await partial();
  respond(json(result([food('牛奶'), food('鮮奶')], 'image')));
  press(SAME);
  await flush();
  expect(message().textContent).toBe('已補上 2 項，加在清單最後，標有「AI 補充」。');
  const before = list();
  const spy = vi.spyOn(picker(), 'click');
  press(PHOTO);
  expect(spy).toHaveBeenCalledOnce();
  respond(failure(502));
  choose([receipt]);
  await flush();
  expect(preparePhotoJpeg).toHaveBeenLastCalledWith(receipt);
  expect(panel()).toHaveAccessibleName('已補上 2 項');
  expect(message()).toHaveAttribute('role', 'alert');
  expect(message()).toHaveFocus();
  expect(message().textContent).toBe('補充沒有成功，清單維持原樣。可以再試一次。');
  expect(list()).toEqual(before);
  expect(actions()).toEqual(['cap-partial-retry', 'cap-partial-photo', 'cap-partial-manual']);
  respond(json(result([food('雞塊')], 'image')));
  press(RETRY);
  expect(get('AI 正在讀交易明細…')).toBeVisible();
  expect(live().textContent).toBe('AI 正在讀交易明細，請稍候。');
  await flush();
  expect(preparePhotoJpeg).toHaveBeenLastCalledWith(receipt);
  expect(panel()).toHaveAccessibleName('已補上 3 項');
  expect(message().textContent).toBe('已補上 1 項，加在清單最後，標有「AI 補充」。');
});

test('補拍：專用 input，取消與空清單回到按鈕，同一張可重選，0 位元組與離線不送', async () => {
  const { offline } = await partial();
  const before = list();
  press(PHOTO);
  fireEvent(picker(), new Event('cancel'));
  expect(button(PHOTO)).toHaveFocus();
  press('手動加一項');
  press(PHOTO);
  choose([]);
  expect(button(PHOTO)).toHaveFocus();
  choose([new File([], 'empty')]);
  expect(message().textContent).toBe('這張照片無法讀取，請重拍。清單維持原樣。');
  expect(message()).toHaveAttribute('role', 'alert');
  expect(message()).toHaveFocus();
  expect(actions()).not.toContain('cap-partial-retry');
  offline(true);
  choose([receipt]);
  expect(button(PHOTO)).toHaveFocus();
  offline(false);
  expect(send).toHaveBeenCalledTimes(2);
  respond(json(result([], 'image')), json(result([], 'image')));
  for (let i = 0; i < 2; i++) {
    choose([receipt]);
    await flush();
  }
  expect(send).toHaveBeenCalledTimes(4);
  expect(message().textContent).toBe('這張照片沒有讀到品項，清單維持原樣。請拍列有商品名稱的交易明細，字要清楚。');
  expect(message()).toHaveAttribute('role', 'status');
  expect(document.querySelectorAll('.cap-item')).toHaveLength(4);
  expect(list()).not.toEqual(before);
});

test('補拍失敗時原照片仍可用；之後開始下一次又取消，不保留再試一次', async () => {
  const { close } = await partial();
  respond(failure(503, 'recognition_busy'));
  choose([receipt]);
  await flush();
  expect(message().textContent).toBe('現在辨識的人比較多，請等一下再試。清單維持原樣。');
  expect(actions()).toEqual(['cap-partial-retry', 'cap-partial-photo', 'cap-partial-ai', 'cap-partial-manual']);
  press(PHOTO);
  fireEvent(picker(), new Event('cancel'));
  expect(actions()).toContain('cap-partial-retry');
  const pending = deferred<Response>();
  respond(pending.promise, json(available));
  press(SAME);
  await flush();
  const signal = send.mock.calls.at(-1)![1]!.signal!;
  press('取消補充');
  expect(signal.aborted).toBe(true);
  expect(url()).toMatch(/recognition\/status$/);
  expect(message().textContent).toBe('已取消補充，清單維持原樣。照片已經送出時，這次仍可能計 1 次。');
  expect(message()).toHaveFocus();
  expect(actions()).toEqual(['cap-partial-photo', 'cap-partial-ai', 'cap-partial-manual']);
  pending.resolve(json(result([food('牛奶')], 'image')));
  await flush();
  expect(screen.queryByText('牛奶')).toBeNull();
  press('取消');
  press('放棄並關閉');
  expect(close).toHaveBeenCalled();
});

test.each([
  ['失敗', () => failure(502), '補充沒有成功，清單維持原樣。可以再試一次。', 'alert', true],
  ['家人辨識中', () => failure(429, 'recognition_in_progress'), '家人正在辨識，請等一下再試。清單維持原樣。', 'alert', true],
  ['斷線或逾時', () => Promise.reject(new TypeError()), '補充沒有成功，清單維持原樣。可以再試一次。', 'alert', true],
  ['照片格式', () => failure(415), '這張照片無法讀取，請重拍。清單維持原樣。', 'alert', false],
  ['沒結果', () => json(result([], 'image')), 'AI 沒有從這張照片讀到其他品項，清單維持原樣。可以補拍交易明細，或手動加一項。', 'status', false],
  ['全部同名', () => json(result([food('蘋果派'), food('牛肉漢堡'), food('蘋果派')], 'image')), 'AI 讀到的 3 項都已經在清單上，沒有新增。清單維持原樣。', 'status', false],
] as const)('原照片補充%s：清單不變，結果句取得焦點', async (_, reply, text, role, retry) => {
  await partial();
  const before = list();
  send.mockImplementationOnce(reply as never);
  press(SAME);
  await flush();
  expect(list()).toEqual(before);
  expect(message()).toHaveFocus();
  expect(message()).toHaveAttribute('role', role);
  expect(message().querySelector('.cap-partial-msg-main')!.textContent).toBe(text);
  expect(message().querySelector('.cap-partial-msg-more')).toBeNull();
  expect(get('共 3 項 · 來自發票 QR 碼（不完整）')).toBeVisible();
  expect(actions()).toEqual(retry ? ['cap-partial-retry', 'cap-partial-photo', 'cap-partial-manual']
    : ['cap-partial-photo', 'cap-partial-ai', 'cap-partial-manual']);
  if (!retry) return;
  respond(json(result([food('牛奶')], 'image')));
  press(RETRY);
  await flush();
  expect(preparePhotoJpeg).toHaveBeenLastCalledWith(photo);
  expect(get('牛奶')).toBeVisible();
});

test.each([
  ['ai_failed', () => failure(502, 'ai_failed')],
  ['ai_timeout', () => failure(504, 'ai_timeout')],
] as const)('補充回 %s 不帶次數：背景重查，次數說明跟著更新', async (_, reply) => {
  await partial();
  send.mockImplementationOnce(reply as never);
  respond(json({ ...available, quota: { ...quota, remaining: 26 } }));
  press(SAME);
  await flush();
  expect(url()).toMatch(/recognition\/status$/);
  expect(message().textContent).toBe('補充沒有成功，清單維持原樣。可以再試一次。');
  expect(message()).toHaveFocus();
  expect(document.querySelector('#cap-partial-quota')!.textContent).toBe('補拍和用 AI 補充都會用 AI 辨識。今天還能用 AI 辨識 26 次。');
});

test('補充等候超過 45 秒：停下可再試，背景重查次數', async () => {
  await partial();
  vi.useFakeTimers();
  send.mockImplementationOnce((_, init) => new Promise((_, reject) => {
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
  }));
  respond(json({ ...available, quota: { ...quota, remaining: 0 } }));
  press(SAME);
  await act(() => vi.advanceTimersByTimeAsync(45000));
  expect(send).toHaveBeenCalledTimes(4);
  expect(url()).toMatch(/recognition\/status$/);
  expect(message().textContent).toBe('補充沒有成功，清單維持原樣。可以再試一次。');
  expect(document.querySelector('#cap-partial-quota')!.textContent).not.toMatch(/還能用 AI 辨識 27 次/);
});

test('照片轉檔失敗時不送出，清單不變', async () => {
  await partial();
  vi.mocked(preparePhotoJpeg).mockRejectedValueOnce(new Error());
  press(SAME);
  await flush();
  expect(send).toHaveBeenCalledTimes(2);
  expect(message().textContent).toBe('這張照片無法讀取，請重拍。清單維持原樣。');
});

test.each([
  ['上限', () => json({ code: 'daily_limit_reached', quota: { ...quota, remaining: 0 } }, 429), limit],
  ['上限沒附次數', () => failure(429, 'daily_limit_reached'), limit],
  ['無金鑰', () => failure(503, 'ai_unavailable'), unavailable],
] as const)('送出後才遇到%s：清單不變，結果區與按鈕鎖定', async (name, reply, text) => {
  await partial();
  const before = list();
  respond(reply());
  press(SAME);
  await flush();
  expect(list()).toEqual(before);
  expect(message()).toHaveFocus();
  expect(message()).toHaveAttribute('role', 'alert');
  expect(message().textContent).toBe(text+'清單維持原樣，可以手動加一項，或直接入庫。');
  if (name === '上限沒附次數') return;
  expect(button(PHOTO)).toHaveAttribute('aria-disabled', 'true');
  expect(button(PHOTO)).toHaveAccessibleDescription(text);
  press(SAME);
  press(PHOTO);
  expect(send).toHaveBeenCalledTimes(3);
  press('手動加一項');
  expect(submit()).toBeEnabled();
});

test.each([
  [{ quota: { ...quota, remaining: 0 }, aiAvailable: true }, limit],
  [{ quota, aiAvailable: false }, unavailable],
])('清單出現時就不能用 AI：按鈕說明原因，焦點在標題，沒有結果區', async (status, text) => {
  await partial(json(status), json(result(listed().items, 'qr', status.quota)));
  expect(heading()).toHaveFocus();
  expect(document.querySelector('#cap-partial-msg')).toBeNull();
  expect(document.querySelector('#cap-partial-quota')).toHaveTextContent(text);
  expect(button(SAME)).toHaveAttribute('aria-disabled', 'true');
  expect(button(SAME)).toHaveAccessibleDescription(text);
  const spy = vi.spyOn(picker(), 'click');
  press(PHOTO);
  press(SAME);
  expect(spy).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(2);
  press('手動加一項');
  expect(submit()).toBeEnabled();
});

test('AI 補充帶回超過 100 字的品名：一加入就看得到品名錯誤，其他欄位等送出才驗證', async () => {
  await partial();
  const name = '牛'.repeat(101);
  respond(json(result([food(name)], 'image')));
  press(SAME);
  await flush();
  expect(screen.getByLabelText('品名')).toHaveValue(name);
  expect(get('品名超過 100 字，請縮短後再入庫')).toBeVisible();
  expect(screen.getByLabelText('品名')).toHaveAttribute('aria-invalid', 'true');
  fireEvent.change(screen.getByLabelText('數量'), { target: { value: '0' } });
  expect(screen.queryByText('數量要大於 0')).toBeNull();
  fireEvent.click(submit());
  expect(get('數量要大於 0')).toBeVisible();
  expect(send).toHaveBeenCalledTimes(3);
});

test.each([
  [{ quota: { ...quota, remaining: 0, used: 30 }, aiAvailable: true }, limit],
  [{ quota, aiAvailable: false }, unavailable],
])('補拍選圖期間不能用 AI 了：照片不送出，清單不變，結果區說明原因', async (status, text) => {
  await partial();
  const before = list();
  const slow = deferred<Response>();
  respond(deferred<Response>().promise, slow.promise);
  press(SAME);
  await flush();
  press('取消補充');
  expect(url()).toMatch(/recognition\/status$/);
  press(PHOTO);
  slow.resolve(json(status));
  await flush();
  vi.mocked(preparePhotoJpeg).mockClear();
  choose([receipt]);
  await flush();
  expect(send).toHaveBeenCalledTimes(4);
  expect(send.mock.calls.filter(([target]) => /recognition$/.test(String(target)))).toHaveLength(1);
  expect(preparePhotoJpeg).not.toHaveBeenCalled();
  expect(list()).toEqual(before);
  expect(message().textContent).toBe(text+'清單維持原樣，可以手動加一項，或直接入庫。');
  expect(message()).toHaveAttribute('role', 'alert');
  expect(message()).toHaveFocus();
  expect(actions()).not.toContain('cap-partial-retry');
});

test.each([
  ['用 AI 補充', SAME, { quota: { ...quota, remaining: 0, used: 30 }, aiAvailable: true }, limit],
  ['用 AI 補充', SAME, { quota, aiAvailable: false }, unavailable],
  ['補拍', PHOTO, { quota: { ...quota, remaining: 0, used: 30 }, aiAvailable: true }, limit],
  ['補拍', PHOTO, { quota, aiAvailable: false }, unavailable],
])('%s轉 JPEG 期間不能用 AI 了：照片不送出，清單不變，結果區說明原因', async (_, name, status, text) => {
  await partial();
  const before = list();
  const slow = deferred<Response>();
  respond(deferred<Response>().promise, slow.promise);
  press(SAME);
  await flush();
  press('取消補充');
  expect(url()).toMatch(/recognition\/status$/);
  const converting = deferred<Blob>();
  vi.mocked(preparePhotoJpeg).mockReturnValueOnce(converting.promise);
  press(name);
  if (name === PHOTO) choose([receipt]);
  await flush();
  expect(button('取消補充')).toHaveFocus();
  slow.resolve(json(status));
  await flush();
  converting.resolve(jpeg);
  await flush();
  expect(send).toHaveBeenCalledTimes(4);
  expect(send.mock.calls.filter(([target]) => /recognition$/.test(String(target)))).toHaveLength(1);
  expect(list()).toEqual(before);
  expect(message().textContent).toBe(text+'清單維持原樣，可以手動加一項，或直接入庫。');
  expect(message()).toHaveAttribute('role', 'alert');
  expect(message()).toHaveFocus();
  expect(actions()).not.toContain('cap-partial-retry');
});

test('初次狀態比 QR 結果晚回來：只補上 aiAvailable，不覆蓋較新的次數', async () => {
  const slow = deferred<Response>();
  const newer = { ...quota, remaining: 20, used: 10 };
  const { cached } = await partial(slow.promise, json(result(listed().items, 'qr', newer)));
  expect(send.mock.calls[0][1]!.signal!.aborted).toBe(false);
  expect(document.querySelector('#cap-partial-quota')!.textContent).toBe('補拍和用 AI 補充都會用 AI 辨識。今天還能用 AI 辨識 20 次。');
  expect(button(SAME)).not.toHaveAttribute('aria-disabled');
  slow.resolve(json({ quota, aiAvailable: false }));
  await flush();
  expect(cached.at(-1)).toEqual({ quota: newer, aiAvailable: false });
  expect(document.querySelector('#cap-partial-quota')).toHaveTextContent(unavailable);
  for (const name of [SAME, PHOTO]) {
    expect(button(name)).toHaveAttribute('aria-disabled', 'true');
    expect(button(name)).toHaveAccessibleDescription(unavailable);
  }
  const spy = vi.spyOn(picker(), 'click');
  press(PHOTO);
  press(SAME);
  expect(spy).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(2);
});

test('初次狀態在 QR 結果之後失敗：保留 QR 帶回的次數', async () => {
  const slow = deferred<Response>();
  const newer = { ...quota, remaining: 20, used: 10 };
  const { cached } = await partial(slow.promise, json(result(listed().items, 'qr', newer)));
  slow.resolve(failure(500));
  await flush();
  expect(cached.at(-1)).toEqual({ quota: newer });
  expect(document.querySelector('#cap-partial-quota')!.textContent).toBe('補拍和用 AI 補充都會用 AI 辨識。今天還能用 AI 辨識 20 次。');
  expect(button(SAME)).not.toHaveAttribute('aria-disabled');
});

test('取消補充的背景重查比下一次補充晚回來：不退回較舊的次數', async () => {
  const { cached } = await partial();
  const first = deferred<Response>();
  const slow = deferred<Response>();
  respond(first.promise, slow.promise);
  press(SAME);
  await flush();
  press('取消補充');
  expect(url()).toMatch(/recognition\/status$/);
  const newer = { ...quota, remaining: 4, used: 26 };
  respond(json(result([food('牛奶')], 'image', newer)));
  press(SAME);
  await flush();
  expect(get('牛奶')).toBeVisible();
  expect(document.querySelector('#cap-partial-quota')!.textContent).toBe('補拍和用 AI 補充都會用 AI 辨識。今天還能用 AI 辨識 4 次。');
  slow.resolve(json({ ...available, quota: { ...quota, remaining: 5, used: 25 } }));
  await flush();
  expect(cached.at(-1)).toEqual({ ...available, quota: newer });
  expect(document.querySelector('#cap-partial-quota')!.textContent).toBe('補拍和用 AI 補充都會用 AI 辨識。今天還能用 AI 辨識 4 次。');
});

test('離線：補充鎖定寫著需要網路，手動加一項照常；補充中斷線立即停止，回線更新次數', async () => {
  const { offline } = await partial();
  offline(true);
  expect(document.querySelector('#cap-partial-quota')!.textContent).toBe('需要網路');
  expect(button(SAME)).toHaveAttribute('aria-disabled', 'true');
  press(SAME);
  expect(send).toHaveBeenCalledTimes(2);
  press('手動加一項');
  // #100 A10: the new row opens on its heading, not in its name field.
  expect(document.querySelector('.cap-list > li:last-child .cap-name')).toHaveFocus();
  expect(submit()).toHaveAttribute('aria-disabled', 'true');
  offline(false);
  press('刪除 沒有品名的項目');
  const before = list();
  const pending = deferred<Response>();
  respond(pending.promise, json(available));
  press(SAME);
  await flush();
  const signal = send.mock.calls.at(-1)![1]!.signal!;
  offline(true);
  expect(signal.aborted).toBe(true);
  expect(message().textContent).toBe('網路斷了，補充已停止，清單維持原樣。');
  expect(message()).toHaveAttribute('role', 'alert');
  expect(message()).toHaveFocus();
  expect(list()).toEqual(before);
  expect(button(RETRY)).toHaveAttribute('aria-disabled', 'true');
  pending.resolve(json(result([food('牛奶')], 'image')));
  await flush();
  expect(send).toHaveBeenCalledTimes(3);
  offline(false);
  expect(url()).toMatch(/recognition\/status$/);
  await flush();
  offline(false);
  expect(send).toHaveBeenCalledTimes(4);
});

test('手動加一項：展開空白卡片、焦點在新列標題、空白品名擋下入庫、改名後查建議', async () => {
  await partial();
  press('手動加一項');
  const field = screen.getByLabelText('品名');
  // #100 A10: focus is on the new row's heading, which reads out "（沒有品名）"; no field takes it by itself.
  const title = getRole('heading', { name: '（沒有品名）', level: 3 });
  expect(title).toHaveFocus();
  expect(title).toHaveAttribute('tabindex', '-1');
  expect(title.closest('li')).toBe(field.closest('li'));
  expect(document.activeElement).not.toBeInstanceOf(HTMLInputElement);
  // The person taps the name field to type.
  field.focus();
  expect(field).toHaveFocus();
  expect(field).toHaveValue('');
  expect(get('手動加入')).toBeVisible();
  expect(field.closest('li')).toHaveClass('is-new');
  expect(field.closest('li')).toBe(document.querySelector('.cap-list > li:last-child'));
  expect(get('共 4 項 · 來自發票 QR 碼（不完整）')).toBeVisible();
  expect(screen.getByLabelText('冷藏')).toBeChecked();
  fireEvent.click(submit());
  expect(get('請輸入品名')).toBeVisible();
  expect(send).toHaveBeenCalledTimes(2);
  respond(json([{ source: 'preset', location: 'freezer', category: 'protein', expiresAt: '2027-02-01' }]));
  fireEvent.change(field, { target: { value: '雞塊' } });
  await flush();
  expect(body()).toEqual({ names: ['雞塊'], baseDate: '2027-01-01' });
  expect(screen.getByLabelText('冷凍')).toBeChecked();
});

test('補充中按取消：放棄確認開啟時結束不移焦點，留下後到結果區', async () => {
  await partial();
  const pending = deferred<Response>();
  respond(pending.promise);
  press(SAME);
  await flush();
  press('取消');
  expect(button('留下')).toHaveFocus();
  press('留下');
  expect(button('取消補充')).toHaveFocus();
  press('取消');
  pending.resolve(json(result([food('牛奶')], 'image')));
  await flush();
  expect(get('牛奶')).toBeVisible();
  expect(button('留下')).toHaveFocus();
  press('留下');
  expect(message()).toHaveFocus();
  press('取消');
  press('留下');
  expect(submit()).toHaveFocus();
});

test('補充中放棄並關閉會中止請求；切換家庭也中止', async () => {
  const first = await partial();
  respond(deferred<Response>().promise);
  press(SAME);
  await flush();
  const signal = send.mock.calls.at(-1)![1]!.signal!;
  press('取消');
  press('放棄並關閉');
  expect(first.close).toHaveBeenCalledWith(undefined);
  cleanup();
  expect(signal.aborted).toBe(true);
  send.mockReset();
  const second = await partial();
  respond(deferred<Response>().promise);
  choose([receipt]);
  await flush();
  const request = send.mock.calls.at(-1)![1]!.signal!;
  second.switchHome();
  expect(request.aborted).toBe(true);
  expect(second.lists.setToast).toHaveBeenCalledWith({ message: '已切換家庭，剛才的清單沒有入庫', duration: 6000 });
});

test('選圖晚到時已有補充在進行，不會再送一次', async () => {
  await partial();
  press(PHOTO);
  respond(deferred<Response>().promise);
  press(SAME);
  await flush();
  choose([receipt]);
  fireEvent(picker(), new Event('cancel'));
  await flush();
  expect(send).toHaveBeenCalledTimes(3);
  expect(button('取消補充')).toBeVisible();
});

test.each([[401, 'close'], [403, 'refuse']] as const)('補充回 %i 照原規則', async (status, effect) => {
  const host = await partial();
  respond(failure(status));
  press(SAME);
  await flush();
  expect(effect === 'close' ? host.close : host.lists.refuse).toHaveBeenCalled();
  expect(screen.queryByText('牛肉漢堡')).toBeNull();
});

test('入庫失敗時面板仍在；部分批次成功後隱藏', async () => {
  const many = Array.from({ length: 51 }, (_, i) => ({ name: '品項'+i, quantity: 1, unit: '份' as const }));
  await open();
  read.mockResolvedValue(partialRead(0, many));
  respond(json(result(many.slice(0, 50).map(({ name }) => food(name)))), json(result([food('品項50')])));
  await pick();
  respond(failure(400));
  fireEvent.click(submit());
  await flush();
  expect(get(/沒有入庫成功/)).toBeVisible();
  expect(panel()).toBeVisible();
  const saving = deferred<Response>();
  respond(saving.promise);
  fireEvent.click(submit());
  expect(document.querySelector('.cap-partial')).toBeNull();
  saving.resolve(json({ createdInventoryItems: [] }, 201));
  respond(failure(400));
  await flush();
  expect(get(/已加入 50 項，還有 1 項沒有完成/)).toBeVisible();
  expect(document.querySelector('.cap-partial')).toBeNull();
});

test('刪除的項目不送出；入庫被拒後仍可復原，之後補充也不會重複加入', async () => {
  await partial();
  press('刪除 可樂（中）');
  respond(failure(400));
  fireEvent.click(submit());
  await flush();
  expect(body().items.map((item: { name: string }) => item.name)).toEqual(['牛肉漢堡', '蘋果派']);
  expect(get(/沒有入庫成功/)).toBeVisible();
  expect(get('已刪除「可樂（中）」')).toBeVisible();
  expect(button('復原 可樂（中）')).toBeVisible();
  expect(get('共 2 項 · 來自發票 QR 碼（不完整）')).toBeVisible();
  respond(json(result([food('可樂（中）'), food('雞塊')], 'image')));
  press(SAME);
  await flush();
  expect(message().textContent).toBe('已補上 1 項，加在清單最後，標有「AI 補充」。有 1 項和清單上的品名相同，沒有重複加入。');
  const names = [...document.querySelectorAll('.cap-list > li')].map(item => item.querySelector('h3, span')!.textContent);
  expect(names).toEqual(['牛肉漢堡', '蘋果派', '已刪除「可樂（中）」', '雞塊']);
  press('復原 可樂（中）');
  respond(json({ createdInventoryItems: [] }, 201));
  fireEvent.click(submit());
  await flush();
  expect(body().items.map((item: { name: string }) => item.name)).toEqual(['牛肉漢堡', '蘋果派', '可樂（中）', '雞塊']);
});

test('分批入庫：已存的一批離開清單，刪除的項目留著；未確認只鎖那一批', async () => {
  const many = Array.from({ length: 53 }, (_, i) => ({ name: '品項'+i, quantity: 1, unit: '份' as const }));
  const { close } = await open();
  read.mockResolvedValue(partialRead(0, many));
  respond(json(result(many.slice(0, 50).map(({ name }) => food(name)))), json(result(many.slice(50).map(({ name }) => food(name)))));
  await pick();
  press('刪除 品項3');
  press('刪除 品項52');
  respond(json({ createdInventoryItems: [] }, 201), failure(502));
  fireEvent.click(submit());
  await flush();
  expect(body(-2).items).toHaveLength(50);
  expect(body(-2).items.map((item: { name: string }) => item.name)).not.toContain('品項3');
  expect(body().items.map((item: { name: string }) => item.name)).toEqual(['品項51']);
  expect(get(/無法確認是否已入庫/)).toBeVisible();
  const names = [...document.querySelectorAll('.cap-list > li:not(.cap-done-group)')].map(item => item.querySelector('h3, span')!.textContent);
  expect(names).toEqual(['已刪除「品項3」', '品項51', '已刪除「品項52」']);
  expect(get('清單已鎖定，確認入庫結果前不能修改或刪除。')).toBeVisible();
  expect(button('復原 品項52')).toBeVisible();
  press('復原 品項52');
  expect(get('結果未確認的這一批已鎖定，其他項目仍可修改或刪除。')).toBeVisible();
  expect(screen.queryByRole('button', { name: '刪除 品項51' })).toBeNull();
  respond(json({ createdInventoryItems: [] }, 201));
  fireEvent.click(submit());
  await flush();
  expect(body().items.map((item: { name: string }) => item.name)).toEqual(['品項51']);
  const left = [...document.querySelectorAll('.cap-list > li:not(.cap-done-group)')].map(item => item.querySelector('h3, span')!.textContent);
  expect(left).toEqual(['已刪除「品項3」', '品項52']);
  respond(json({ createdInventoryItems: [] }, 201));
  fireEvent.click(submit());
  await flush();
  expect(body().items.map((item: { name: string }) => item.name)).toEqual(['品項52']);
  expect(close).toHaveBeenCalled();
});

test('補充開始與結束照捲動規則露出狀態句與結果句', async () => {
  await partial();
  const scroller = document.querySelector<HTMLElement>('.sheet-body')!;
  scroller.style.overflowY = 'auto';
  let top = 0;
  Object.defineProperties(scroller, {
    scrollHeight: { value: 2000 }, clientHeight: { value: 300 }, clientTop: { value: 0 },
    scrollTop: { get: () => top, set: value => { top = value; } },
  });
  // The scroller's visible range is 112 to 388 (12px inset from 100 to 400).
  const spots: Record<string, [number, number]> = { 'sheet-body': [100, 300], 'cap-partial-work': [700, 100],
    'cap-partial-cancel': [760, 40], 'cap-partial-msg': [20, 60] };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const [at, height] = spots[this.id || this.className] ?? [0, 0];
    return { top: at, bottom: at + height } as DOMRect;
  });
  const pending = deferred<Response>();
  respond(pending.promise);
  press(SAME);
  await flush();
  expect(button('取消補充')).toHaveFocus();
  expect(top).toBe(800 - 388);
  pending.resolve(json(result([], 'image')));
  await flush();
  expect(message()).toHaveFocus();
  expect(top).toBe(412 + 20 - 112);
});

test.each([
  ['放得下：標題到品名欄都露出', 600, 700, 700 + 40 - 388],
  ['放不下（320px、200% 字級、矮視窗）：標題對齊頂端', 600, 940, 600 - 112],
  ['已經看得到：不捲動', 200, 300, 0],
])('#100 A10 手動加一項：%s', async (_case, titleAt, fieldAt, scrolled) => {
  await partial();
  const scroller = document.querySelector<HTMLElement>('.sheet-body')!;
  scroller.style.overflowY = 'auto';
  let top = 0;
  Object.defineProperties(scroller, {
    scrollHeight: { value: 2000 }, clientHeight: { value: 300 }, clientTop: { value: 0 },
    scrollTop: { get: () => top, set: value => { top = value; } },
  });
  // The scroller's visible range is 112 to 388 (12px inset from 100 to 400); only the new row is measured.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const at = this === scroller ? 100 : this.matches('.cap-list > li:last-child .cap-name') ? titleAt
      : this === document.querySelector('.cap-list > li:last-child input.field') ? fieldAt : 0;
    return { top: at, bottom: at + (this === scroller ? 300 : 40) } as DOMRect;
  });
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  press('手動加一項');
  const title = document.querySelector('.cap-list > li:last-child .cap-name');
  expect(title).toHaveFocus();
  // Focus alone would only reveal the heading; the heading is focused without scrolling, then the range is revealed.
  expect(focus.mock.contexts.at(-1)).toBe(title);
  expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
  expect(top).toBe(scrolled);
});

test.each([
  [50, 100, 0],
  [0, 40, -12],
  [300, 400, 212],
  [100, 600, 88],
])('revealRange 範圍 %i–%i 捲動 %i', (from, to, scrolled) => {
  document.body.innerHTML = '<div id="scroll"><div id="plain"><div id="still"><p id="first"></p><p id="last"></p></div></div></div>';
  const element = (id: string) => document.getElementById(id)!;
  const scroller = element('scroll');
  let top = 0;
  scroller.style.overflowY = 'scroll';
  element('still').style.overflowY = 'auto';
  Object.defineProperties(element('still'), { scrollHeight: { value: 200 }, clientHeight: { value: 200 } });
  Object.defineProperties(scroller, { scrollHeight: { value: 900 }, clientHeight: { value: 200 }, clientTop: { value: 0 },
    scrollTop: { get: () => top, set: value => { top = value; } } });
  scroller.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
  element('first').getBoundingClientRect = () => ({ top: from }) as DOMRect;
  element('last').getBoundingClientRect = () => ({ bottom: to }) as DOMRect;
  revealRange(element('first'), element('last'));
  expect(top).toBe(scrolled);
});

test('revealRange：沒有捲動區不動，讀取 --s3 內距', () => {
  document.body.innerHTML = '<div id="scroll"><p id="first"></p></div>';
  const scroller = document.getElementById('scroll')!;
  const first = document.getElementById('first')!;
  let top = 0;
  first.getBoundingClientRect = () => ({ top: 500, bottom: 540 }) as DOMRect;
  revealRange(first);
  scroller.style.overflowY = 'auto';
  Object.defineProperties(scroller, { scrollHeight: { value: 900 }, clientHeight: { value: 200 }, clientTop: { value: 0 },
    scrollTop: { get: () => top, set: value => { top = value; } } });
  scroller.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
  document.documentElement.style.setProperty('--s3', '20px');
  revealRange(first);
  document.documentElement.style.removeProperty('--s3');
  expect(top).toBe(540 - 180);
});

test('revealRange：every 時每一層捲動區由內而外都捲到範圍（#100）', () => {
  document.body.innerHTML = '<div id="outer"><div id="inner"><p id="first"></p><p id="last"></p></div></div>';
  const element = (id: string) => document.getElementById(id)!;
  const at = new Map([[element('outer'), 200], [element('inner'), 1000]]);
  for (const [id, view] of [['outer', 500], ['inner', 300]] as const) {
    element(id).style.overflowY = 'auto';
    Object.defineProperties(element(id), { scrollHeight: { value: 2000 }, clientHeight: { value: view }, clientTop: { value: 0 },
      scrollTop: { get: () => at.get(element(id)), set: value => { at.set(element(id), value); } } });
  }
  const innerTop = () => 100 - at.get(element('outer'))!;
  const firstTop = () => innerTop() + 800 - at.get(element('inner'))!;
  element('outer').getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
  element('inner').getBoundingClientRect = () => ({ top: innerTop() }) as DOMRect;
  element('first').getBoundingClientRect = () => ({ top: firstTop() }) as DOMRect;
  element('last').getBoundingClientRect = () => ({ bottom: firstTop() + 70 }) as DOMRect;
  revealRange(element('first'), element('last'));
  // Without `every` only the inner scroller moves, and the range is still above the outer one's view.
  expect([at.get(element('outer')), at.get(element('inner'))]).toEqual([200, 788]);
  expect(firstTop()).toBe(-88);
  revealRange(element('first'), element('last'), true);
  expect([at.get(element('outer')), at.get(element('inner'))]).toEqual([100, 788]);
  expect(firstTop()).toBe(12);
});

test('發票 QR 碼無法解碼：自動送 AI，沒讀到時提示改拍交易明細', async () => {
  const { offline } = await open();
  read.mockResolvedValue({ status: 'unreadable', seen: true });
  const pending = deferred<Response>();
  respond(pending.promise);
  await pick();
  expect(get('發票 QR 碼無法解碼')).toBeVisible();
  expect(get('自動改用 AI 看照片上的品名')).toBeVisible();
  expect(screen.queryByText('讀不到發票 QR 碼')).toBeNull();
  pending.resolve(json(result([], 'image')));
  await flush();
  const card = document.querySelector('.cap-state')!;
  expect(card).toHaveFocus();
  expect(card.querySelector('h3')!.textContent).toBe('發票 QR 碼無法解碼');
  expect(get('可能是左邊的 QR 碼被文字、折痕或反光蓋住，AI 也沒有從照片讀到品項。請改拍列有商品名稱的交易明細。')).toBeVisible();
  expect(document.querySelector('#cap-state-quota')!.textContent).toBe('拍交易明細會用 AI 辨識，計 1 次。今天還能用 AI 辨識 27 次。');
  expect(button('拍交易明細')).toHaveAccessibleDescription(/計 1 次/);
  expect(screen.queryByText('改用說的')).toBeNull();
  expect(screen.queryByText(/只記錄了部分品項/)).toBeNull();
  expect(get('改用手動新增')).toBeVisible();
  const spy = vi.spyOn(document.querySelector<HTMLInputElement>('input[type=file]')!, 'click');
  offline(true);
  press('拍交易明細');
  offline(false);
  press('拍交易明細');
  expect(spy).toHaveBeenCalledOnce();
  read.mockResolvedValue(partialRead());
  respond(json(listed()));
  await pick();
  expect(get('QR 碼只記錄了部分品項')).toBeVisible();
});

test('無法解碼且 AI 沒讀到、次數資訊已過期：次數說明只留第一句', async () => {
  await open();
  read.mockResolvedValue({ status: 'unreadable', seen: true });
  respond(json(result([], 'image', { ...quota, resetsAt: new Date(Date.now() - 1000).toISOString() })));
  await pick();
  expect(document.querySelector('#cap-state-quota')!.textContent).toBe('拍交易明細會用 AI 辨識，計 1 次。');
});

test.each([
  [{ quota: { ...quota, remaining: 0 }, aiAvailable: true }, limit, '這張發票的 QR 碼無法解碼，可能是左邊的 QR 碼被蓋住。可以重拍，讓兩個 QR 碼清楚、完整入鏡，或改用手動新增。'],
  [{ quota, aiAvailable: false }, unavailable, '這張發票的 QR 碼無法解碼，可能是左邊的 QR 碼被蓋住。也可以重拍，讓兩個 QR 碼清楚、完整入鏡。'],
])('無法解碼又不能用 AI', async (status, title, text) => {
  await open(json(status));
  read.mockResolvedValue({ status: 'unreadable', seen: true });
  await pick();
  expect(document.querySelector('.cap-state h3')!.textContent).toBe(title);
  expect(get(text)).toBeVisible();
  expect(get('重拍')).toBeVisible();
  expect(send).toHaveBeenCalledOnce();
});

test('沒有發票 QR 碼：照舊自動送 AI，空結果提示改拍交易明細', async () => {
  await open();
  read.mockResolvedValue({ status: 'unreadable', seen: false });
  const pending = deferred<Response>();
  respond(pending.promise);
  await pick();
  expect(get('讀不到發票 QR 碼')).toBeVisible();
  expect(get('自動改用 AI 看照片')).toBeVisible();
  pending.resolve(json(result([], 'image')));
  await flush();
  expect(document.querySelector('.cap-state h3')!.textContent).toBe('沒有找到可以入庫的品項，請重拍或再說一次。');
  expect(get('拍照時讓整張發票或收據入鏡，字要清楚。電子發票請改拍列有商品名稱的交易明細。')).toBeVisible();
  expect(get('改用說的')).toBeVisible();
  expect(screen.queryByText(/無法解碼|只記錄了部分品項/)).toBeNull();
  expect(document.querySelector('#cap-state-quota')).toBeNull();
});
