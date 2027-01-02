// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { getRole } from './test/roles';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { CaptureSheet } from './CaptureSheet';
import { aiBlock, limit, unavailable, type Availability } from './captureDraft';
import { Shell, useLists } from './Shell';
import { OfflineContext } from './offline';
import { readInvoiceQr } from './qrDecode';
import { preparePhotoJpeg, readQrImageData } from './photoPrep';
import { createVoiceRecorder, isVoiceRecordingSupported, VoiceRecorderError } from './voiceRecorder';

vi.mock('./photoPrep');
vi.mock('./qrDecode');
vi.mock('./voiceRecorder', async importOriginal => ({
  ...await importOriginal<typeof import('./voiceRecorder')>(), createVoiceRecorder: vi.fn(), isVoiceRecordingSupported: vi.fn(),
}));

const quota = { remaining: 27, used: 3, limit: 30, resetsAt: new Date(Date.now() + 86400000).toISOString() };
const available = { quota, aiAvailable: true };
const exhausted = { quota: { ...quota, remaining: 0 }, aiAvailable: true };
const noKey = { quota, aiAvailable: false };
const egg = { name: '雞蛋', unit: '盒', quantity: 2, location: 'fridge', category: 'protein', expiresAt: '2027-01-22',
  quantityDefaulted: false, locationSource: 'suggested', suggestionSource: 'preset' };
const result = (items: unknown[] = [egg], source = 'qr') => ({ items, date: '2027-01-01', source, warnings: [], quota });
const json = (value: unknown, status = 200) => Response.json(value, { status });
const failure = (status: number, code = 'invalid_request') => json({ code }, status);
const created = { ...egg, id: 'egg', createdAt: '2027-01-01', version: 1, status: 'active' };
const saved = () => json({ createdInventoryItems: [created] }, 201);
const file = new File(['data'], 'photo', { type: 'image/png' });
const jpeg = new Blob(['jpeg'], { type: 'image/jpeg' });
const send = vi.fn<typeof fetch>();
const read = vi.mocked(readInvoiceQr);
const loader = { status: 'loader_failed', error: new Error() } as const;
const unreadable = { status: 'unreadable', seen: true } as const;
const noQr = { status: 'unreadable', seen: false } as const;
const get = (text: string | RegExp) => screen.getByText(text);
const click = (text: string | RegExp) => fireEvent.click(get(text));
const button = (name: string) => getRole('button', { name });
const press = (name: string) => fireEvent.click(button(name));
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const flush = () => act(async () => {});
const chooseFile = (files = [file]) => fireEvent.change(document.querySelector('input[type=file]')!, { target: { files } });
const pick = async () => { chooseFile(); await flush(); };
const respond = (...responses: (Response | Promise<Response>)[]) => {
  for (const response of responses) send.mockImplementationOnce(async () => response);
};
const body = (i = -1) => JSON.parse(send.mock.calls.at(i)![1]!.body as string);
const submit = () => fireEvent.click(document.querySelector('#cap-submit')!);
const save = async () => { submit(); await flush(); };
const cancel = vi.fn();
const stop = vi.fn();
let tick: (n: number) => void;
let sound: ReturnType<typeof deferred<ArrayBuffer | null>>;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.stubGlobal('fetch', send);
  URL.createObjectURL = vi.fn(() => 'blob:test');
  URL.revokeObjectURL = vi.fn();
  read.mockResolvedValue({ status: 'ok', items: [{ ...egg, unit: '份' }] });
  vi.mocked(preparePhotoJpeg).mockResolvedValue(jpeg);
  vi.mocked(isVoiceRecordingSupported).mockReturnValue(true);
  vi.mocked(createVoiceRecorder).mockImplementation(onSeconds => {
    tick = onSeconds!;
    sound = deferred();
    return { start: () => sound.promise, stop, cancel };
  });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function open(status: Response | Promise<Response> = json(available)) {
  const lists = { scope: { householdId: 'home' }, owner: { userId: 'me' }, refused: 0, refuse: vi.fn(), setToast: vi.fn(),
    inventory: { token: () => ({ readSeq: 1 }), apply: vi.fn().mockResolvedValue('applied') } };
  const host = { lists, guard: { current: Boolean }, close: vi.fn(), showInventory: vi.fn() };
  const manual = vi.fn();
  respond(status);
  function App({ readOnly }: {readOnly: boolean}) {
    const [cached, cache] = useState<Availability>({});
    return <OfflineContext.Provider value={{ readOnly, describedBy: '', block: Boolean }}>
      <CaptureSheet householdName="王家" host={host as never} status={cached} cache={cache} manual={manual} />
    </OfflineContext.Provider>;
  }
  const view = render(<App readOnly={false} />);
  await flush();
  const offline = (readOnly: boolean) => view.rerender(<App readOnly={readOnly} />);
  const switchHome = () => { lists.scope.householdId = 'other'; offline(false); };
  return { ...host, manual, offline, switchHome, unmount: view.unmount };
}

test('選圖、取消、離線鎖、無錄音支援與狀態取得失敗', async () => {
  vi.mocked(isVoiceRecordingSupported).mockReturnValue(false);
  const { offline, manual } = await open(failure(500));
  expect(screen.queryByText(/今天還能/)).toBeNull();
  expect(get(/這個瀏覽器不能錄音/)).toBeVisible();
  click('用說的');
  const picker = document.querySelector('input[type=file]')!;
  expect(picker).toHaveAttribute('accept', 'image/*');
  expect(picker).not.toHaveAttribute('capture');
  const spy = vi.spyOn(picker as HTMLInputElement, 'click');
  click('拍發票／收據');
  chooseFile([]);
  offline(true);
  click('拍發票／收據');
  chooseFile();
  expect(spy).toHaveBeenCalledTimes(1);
  expect(read).not.toHaveBeenCalled();
  click('改用手動新增');
  expect(manual).toHaveBeenCalled();
});

function resetting(remaining: number, delay = 1000) {
  return { aiAvailable: true, quota: { ...quota, remaining, resetsAt: new Date(Date.now() + delay).toISOString() } };
}

test('重設當下舊上限失效，過期餘額不顯示', async () => {
  vi.useFakeTimers();
  const cached = resetting(0);
  expect(aiBlock(cached)).toBe(limit);
  vi.advanceTimersByTime(1000);
  expect(aiBlock(cached)).toBe('');
  await open(json(resetting(12, 0)));
  expect(screen.queryByText(/今天還能/)).toBeNull();
});

test('跨日立即開放語音，刷新後可從 QR 回退到 AI', async () => {
  vi.useFakeTimers();
  await open(json(resetting(0)));
  expect(get(limit)).toBeVisible();
  const refresh = deferred<Response>();
  respond(refresh.promise);
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
  click('用說的');
  expect(button('按一下開始說')).toBeEnabled();
  click('取消');
  refresh.resolve(json(available));
  await flush();
  expect(get('27')).toBeVisible();
  read.mockResolvedValueOnce(unreadable);
  respond(json(result()));
  await pick();
  expect(preparePhotoJpeg).toHaveBeenCalled();
});

test('離線跨日清除上限提示', async () => {
  vi.useFakeTimers();
  const { offline } = await open(json(resetting(0)));
  read.mockResolvedValueOnce(unreadable);
  await pick();
  expect(get(limit)).toBeVisible();
  offline(true);
  await act(() => vi.advanceTimersByTimeAsync(1000));
  offline(false);
  expect(screen.queryByText(limit)).toBeNull();
  expect(get('用說的')).toBeVisible();
  expect(send).toHaveBeenCalledTimes(1);
});

test.each(['unmount', 'switchHome'] as const)('%s 清除額度刷新計時器', async action => {
  vi.useFakeTimers();
  const view = await open(json(resetting(12)));
  view[action]();
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(send).toHaveBeenCalledTimes(1);
});

test.each([[noKey, unavailable], [exhausted, limit]] as const)('AI 受限仍可讀碼 %s', async (status, text) => {
  await open(json(status));
  expect(get(text)).toBeVisible();
  click('用說的');
  read.mockResolvedValueOnce(loader).mockResolvedValueOnce(unreadable);
  await pick();
  expect(get(text)).toBeVisible();
  expect(screen.queryByText('改用 AI 辨識')).toBeNull();
  click('重試');
  await flush();
  expect(get(text).closest(".cap-state")).toHaveFocus();
  expect(send).toHaveBeenCalledTimes(1);
  respond(json({ ...result(), quota: status.quota }));
  click('重拍');
  await pick();
  expect(get('雞蛋')).toBeVisible();
  expect(send.mock.calls[1][0]).toMatch(/recognition\/qr$/);
});

test('載入失敗可重讀或明確改用 AI，離線不送', async () => {
  const { offline } = await open();
  read.mockResolvedValue(loader);
  await pick();
  expect(get(/計入今日 AI 辨識次數/)).toBeVisible();
  offline(true);
  click('重試');
  click('改用 AI 辨識');
  expect(read).toHaveBeenCalledTimes(1);
  offline(false);
  click('重試');
  await flush();
  expect(read).toHaveBeenCalledTimes(2);
  const pending = deferred<Response>();
  respond(pending.promise);
  click('改用 AI 辨識');
  await flush();
  expect(get('已選擇改用 AI 辨識')).toBeInTheDocument();
  pending.resolve(json(result([egg], 'image')));
  await flush();
  expect(preparePhotoJpeg).toHaveBeenCalledWith(file);
  expect(send.mock.calls[1][1]?.body).toBe(jpeg);
  expect(get(/來自照片/)).toBeVisible();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:test');
});

test.each([400,413,415])('QR %i 不送 AI', async status => {
  await open();
  respond(failure(status));
  await pick();
  expect(get('這張照片無法讀取，請重拍。')).toBeVisible();
  expect(send).toHaveBeenCalledTimes(2);
});

test('QR 斷線、5xx、非指定 422 只重送原品項，第二批 qr_unreadable 才回退', async () => {
  const { offline } = await open();
  read.mockResolvedValue({ status: 'ok', items: Array(51).fill(egg) });
  send.mockRejectedValueOnce(new TypeError());
  respond(failure(503), failure(422), json(result()), failure(422, 'qr_unreadable'), json(result([{ ...egg, name: '鮮奶' }], 'image')));
  await pick();
  offline(true);
  expect(get('照片還在，連線後可以再試。')).toBeVisible();
  click('再試一次');
  offline(false);
  for (let i = 0; i < 3; i++) {
    click('再試一次');
    await flush();
  }
  expect(body(1).items).toHaveLength(50);
  expect(body(4)).toEqual(body(1));
  expect(body(5).items).toHaveLength(1);
  expect(read).toHaveBeenCalledTimes(1);
  expect(preparePhotoJpeg).toHaveBeenCalledWith(file);
  expect(get('鮮奶')).toBeVisible();
  expect(screen.queryByText('雞蛋')).toBeNull();
});

test('取消辨識與切換家庭中止，晚到回應不能進入清單', async () => {
  const { switchHome, lists } = await open();
  const pending = deferred<Response>();
  respond(pending.promise);
  await pick();
  expect(get(/正在讀發票/)).toBeVisible();
  click('取消辨識');
  expect(send.mock.calls[1][1]!.signal!.aborted).toBe(true);
  pending.resolve(json(result()));
  await flush();
  expect(get('用說的')).toBeVisible();
  // Cancelling the QR step spends nothing: the count is not read again.
  expect(send).toHaveBeenCalledTimes(2);
  switchHome();
  expect(lists.setToast).not.toHaveBeenCalled();
});

test('取消進行中的 AI 辨識：回到選擇畫面並重新查詢剩餘次數', async () => {
  await open();
  read.mockResolvedValue(noQr);
  const pending = deferred<Response>();
  respond(pending.promise, json({ quota: { ...quota, remaining: 26, used: 4 }, aiAvailable: true }));
  await pick();
  expect(String(send.mock.calls[1][0])).toMatch(/recognition$/);
  press('取消辨識');
  expect(send.mock.calls[1][1]!.signal!.aborted).toBe(true);
  expect(send).toHaveBeenCalledTimes(3);
  expect(String(send.mock.calls[2][0])).toMatch(/recognition\/status$/);
  await flush();
  expect(document.querySelector('.capture-note')).toHaveTextContent('今天還能用 AI 辨識 26 次。');
  pending.resolve(json(result()));
  await flush();
  expect(screen.queryByText('雞蛋')).toBeNull();
});

test('圖片壞掉與空結果可換方式，AI 失敗只手動重送', async () => {
  await open();
  vi.mocked(readQrImageData).mockRejectedValueOnce(new Error());
  await pick();
  click('重拍');
  read.mockResolvedValue(noQr);
  respond(failure(502), failure(503,'recognition_busy'), failure(429,'recognition_in_progress'), json(result([], 'image')));
  await pick();
  for (const text of [/辨識沒有成功/, /現在辨識的人/, /家人正在辨識/]) {
    expect(get(text)).toBeVisible();
    click('再試一次');
    await flush();
  }
  expect(preparePhotoJpeg).toHaveBeenCalledTimes(1);
  click('改用說的');
  press('回到選擇方式');
  expect(get('拍發票／收據')).toBeVisible();
});

test.each(['daily_limit_reached','ai_unavailable'])('辨識回 %s 更新狀態', async code => {
  await open();
  read.mockResolvedValue(unreadable);
  respond(code === 'ai_unavailable' ? failure(503, code) : json({ code, quota: exhausted.quota }, 429));
  await pick();
  press('回到選擇方式');
  expect(get(code === 'ai_unavailable' ? unavailable : limit)).toBeVisible();
});

const last = () => String(send.mock.calls.at(-1)![0]);

test('辨識回上限但重設時間已過：立即回到選擇方式並重查次數', async () => {
  await open();
  read.mockResolvedValue(unreadable);
  respond(json({ code: 'daily_limit_reached', quota: resetting(0, -1000).quota }, 429), json(available));
  await pick();
  expect(screen.queryByText(limit)).toBeNull();
  expect(get('用說的')).toBeVisible();
  expect(send).toHaveBeenCalledTimes(3);
  expect(last()).toMatch(/recognition\/status$/);
  expect(get('27')).toBeVisible();
});

test('裝置時鐘比伺服器快、狀態一直帶回同一個已過期的重設時間：只立即重查一次', async () => {
  const past = resetting(0, -1000);
  respond(json(past));
  await open(json(past));
  expect(send).toHaveBeenCalledTimes(2);
  expect(last()).toMatch(/recognition\/status$/);
  await flush();
  expect(send).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/今天還能/)).toBeNull();
});

test('辨識回上限且狀態仍帶回同一個已過期的重設時間：解除限制且不再重查', async () => {
  await open();
  read.mockResolvedValue(unreadable);
  const past = resetting(0, -1000);
  respond(json({ code: 'daily_limit_reached', quota: past.quota }, 429), json(past));
  await pick();
  await flush();
  expect(screen.queryByText(limit)).toBeNull();
  expect(get('用說的')).toBeVisible();
  expect(send).toHaveBeenCalledTimes(3);
  expect(last()).toMatch(/recognition\/status$/);
});

test('重設時間無法解析時不顯示次數也不反覆重查', async () => {
  await open(json({ ...available, quota: { ...quota, resetsAt: 'invalid' } }));
  expect(screen.queryByText(/今天還能/)).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
});

test.each([['ai_failed', 502], ['ai_timeout', 504]] as const)('AI 回 %s 不帶次數：失敗畫面不變，背景重查次數', async (code, status) => {
  await open(json({ ...available, quota: { ...quota, remaining: 1 } }));
  read.mockResolvedValue(noQr);
  respond(failure(status, code), json(exhausted));
  await pick();
  expect(send).toHaveBeenCalledTimes(3);
  expect(last()).toMatch(/recognition\/status$/);
  expect(get(/辨識沒有成功/)).toBeVisible();
  click('再試一次');
  await flush();
  expect(send).toHaveBeenCalledTimes(3);
  expect(get(limit)).toBeVisible();
});

test('AI 等候超過 45 秒：停下讓你重試，背景重查次數', async () => {
  await open();
  vi.useFakeTimers();
  read.mockResolvedValue(noQr);
  send.mockImplementationOnce((_, init) => new Promise((_, reject) => {
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
  }));
  respond(json({ ...available, quota: { ...quota, remaining: 26 } }));
  await pick();
  await act(() => vi.advanceTimersByTimeAsync(45000));
  expect(get(/辨識沒有成功/)).toBeVisible();
  expect(send).toHaveBeenCalledTimes(3);
  expect(last()).toMatch(/recognition\/status$/);
  press('回到選擇方式');
  expect(get('26')).toBeVisible();
});

test('AI 等候期間斷線，恢復後重查次數並可重送', async () => {
  const { offline } = await open(json({ ...available, quota: { ...quota, remaining: 5 } }));
  const pending = deferred<Response>();
  read.mockResolvedValue(unreadable);
  respond(pending.promise, json({ ...available, quota: { ...quota, remaining: 4 } }), json(result()));
  await pick();
  expect(get(/AI 辨識中/)).toBeVisible();
  offline(true);
  pending.resolve(json(result()));
  await flush();
  expect(send).toHaveBeenCalledTimes(2);
  offline(false);
  await flush();
  expect(send).toHaveBeenCalledTimes(3);
  expect(last()).toMatch(/recognition\/status$/);
  offline(true);
  offline(false);
  await flush();
  expect(send).toHaveBeenCalledTimes(3);
  press('回到選擇方式');
  expect(get('4')).toBeVisible();
  await pick();
  expect(get('雞蛋')).toBeVisible();
});

test('讀 QR 碼時斷線不計次，恢復連線不重查次數', async () => {
  const { offline } = await open();
  const pending = deferred<Response>();
  respond(pending.promise);
  await pick();
  expect(send).toHaveBeenCalledTimes(2);
  offline(true);
  expect(get('照片還在，連線後可以再試。')).toBeVisible();
  pending.resolve(json(result()));
  await flush();
  offline(false);
  await flush();
  expect(send).toHaveBeenCalledTimes(2);
});

test('錄音權限、開始與停止、60 秒、重試與空結果', async () => {
  const { offline } = await open();
  click('用說的');
  offline(true);
  press('按一下開始說');
  expect(createVoiceRecorder).not.toHaveBeenCalled();
  offline(false);
  press('按一下開始說');
  expect(get('請允許使用麥克風')).toBeVisible();
  act(() => tick(0));
  expect(button('停止並送出')).toHaveFocus();
  for (const seconds of [50,51,55,60]) {
    act(() => tick(seconds));
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', String(seconds));
  }
  press('停止並送出');
  expect(stop).toHaveBeenCalledOnce();
  const wav = new ArrayBuffer(100);
  respond(failure(504), failure(415), json(result([], 'voice')));
  sound.resolve(wav);
  await flush();
  expect(get(/剛才的錄音還在/)).toBeVisible();
  click('再試一次');
  await flush();
  expect(send.mock.calls[2][1]?.body).toBe(wav);
  click('重錄');
  press('按一下開始說');
  act(() => tick(60));
  sound.resolve(wav);
  await flush();
  click('再說一次');
  click('取消');
  expect(get('拍發票／收據')).toBeVisible();
});

test('錄音取消、斷線、沒有聲音、找不到麥克風、卸載都不送出', async () => {
  const { offline, unmount } = await open();
  click('用說的');
  press('按一下開始說');
  act(() => tick(1));
  click('取消，不送出');
  sound.resolve(null);
  await flush();
  expect(cancel).toHaveBeenCalledOnce();
  press('按一下開始說');
  act(() => tick(4));
  offline(true);
  expect(get(/網路斷了/)).toBeVisible();
  expect(button('再說一次')).toHaveAttribute('aria-disabled','true');
  offline(false);
  for (const code of ['no_sound','NotFoundError'] as const) {
    click('再說一次');
    press('按一下開始說');
    sound.reject(new VoiceRecorderError(code));
    await flush();
    expect(get(code === 'no_sound' ? '沒有聽到聲音' : '找不到可以用的麥克風')).toBeVisible();
  }
  click('再說一次');
  press('按一下開始說');
  unmount();
  expect(cancel).toHaveBeenCalledTimes(5);
  expect(send).toHaveBeenCalledTimes(1);
});

test.each([
  ['iPhone', false, /在 Safari/],
  ['iPhone', true, /從主畫面/],
  ['Macintosh', true, /從主畫面/],
  ['Android', false, /瀏覽器網址列的權限設定允許麥克風，再回來按「再試一次」。/],
  ['Android', true, /瀏覽器網址列的權限設定允許麥克風，再回來按「再試一次」。/],
] as const)('拒絕權限 %s standalone=%s', async (ua, standalone, steps) => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua);
  if (ua === 'Macintosh') {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    vi.stubGlobal('navigator', Object.create(navigator, { maxTouchPoints: { value: 5 } }));
  }
  vi.stubGlobal('matchMedia', () => ({ matches: standalone }));
  await open();
  click('用說的');
  press('按一下開始說');
  for (let i = 0; i < 2; i++) {
    sound.reject(new VoiceRecorderError('NotAllowedError'));
    await flush();
    expect(get(steps)).toBeVisible();
    if (!i) click('再試一次');
  }
  expect(get('還是沒有麥克風權限')).toBeVisible();
  click('改拍發票');
});

test('語音確認清單：位置與效期連動、單位、數量預設與小數、刪除復原、留在面板', async () => {
  const { close, guard } = await open();
  click('用說的');
  press('按一下開始說');
  act(() => tick(7));
  respond(json(result([{ ...egg, quantity: 1, locationSource: 'spoken', quantityDefaulted: true, unit: '籃' }], 'voice')));
  sound.resolve(new ArrayBuffer(500));
  await flush();
  expect(get('依你說的位置')).toBeVisible();
  expect(get(/沒辨識到數量/)).toBeVisible();
  expect(screen.getByLabelText('單位')).toHaveValue('籃');
  change('單位','份');
  click('冷凍');
  expect(screen.queryByText('依你說的位置')).toBeNull();
  expect(screen.getByLabelText('到期日期')).toHaveValue('');
  click('冷藏');
  expect(screen.getByLabelText('到期日期')).toHaveValue('2027-01-22');
  click('+3天');
  click('常溫');
  expect(screen.getByLabelText('到期日期')).toHaveValue('2027-01-04');
  change('到期日期', '1999-01-01');
  submit();
  expect(get(/日期無效/)).toBeVisible();
  click('不設效期');
  change('數量','');
  submit();
  expect(screen.getByLabelText('數量')).toHaveFocus();
  click('改好了');
  expect(button('修改')).toHaveFocus();
  submit();
  expect(get('數量要大於 0')).toBeVisible();
  press('增加 雞蛋 的數量');
  expect(button('減少 雞蛋 的數量')).toBeDisabled();
  change('數量','0.5');
  press('增加 雞蛋 的數量');
  press('減少 雞蛋 的數量');
  click('刪除');
  expect(button('復原 雞蛋')).toHaveFocus();
  expect(button('全部入庫（0 項）')).toBeDisabled();
  click('關閉');
  click('留下');
  click('復原');
  expect(button('修改')).toHaveFocus();
  expect(get('0.5 份')).toBeVisible();
  act(() => { expect(guard.current()).toBe(true); });
  expect(button('留下')).toHaveFocus();
  press('關閉');
  click('留下');
  fireEvent.submit(document.querySelector('.capture-sheet form')!);
  expect(send).toHaveBeenCalledTimes(2);
  respond(saved());
  await save();
  expect(body().items[0]).toMatchObject({ quantity: 0.5, location: 'pantry', expiresAt: null });
  expect(close).toHaveBeenCalledOnce();
});

async function review(items: unknown[] = [egg]) {
  const host = await open();
  respond(json(result(items)));
  await pick();
  return host;
}
const suggested = () => json([{ source: 'preset', location: 'freezer', category: 'vegetable', expiresAt: '2027-02-01' }]);

test('UTF-16 字數、空白和焦點：過長品名一開就提示，其他錯誤送出時才驗證', async () => {
  const name = '🥚'.repeat(50);
  const { offline } = await review([{ ...egg, name: name+'蛋', expiresAt: null }]);
  expect(screen.getByLabelText('品名')).toHaveValue(name+'蛋');
  expect(get('101／100 字')).toHaveClass('is-over');
  expect(get('品名超過 100 字，請縮短後再入庫')).toBeVisible();
  expect(screen.getByLabelText('品名')).toHaveAttribute('aria-invalid', 'true');
  change('數量', '');
  expect(screen.queryByText('數量要大於 0')).toBeNull();
  submit();
  expect(get('數量要大於 0')).toBeVisible();
  change('數量', '2');
  expect(get(/品名超過/)).toBeVisible();
  expect(screen.getByLabelText('品名')).toHaveFocus();
  change('品名',' ');
  expect(get('請輸入品名')).toBeVisible();
  change('品名',name+'🥚');
  offline(true);
  change('品名',' '+name+' ');
  expect(get('100／100 字')).not.toHaveClass('is-over');
  submit();
  expect(send).toHaveBeenCalledTimes(2);
  offline(false);
  respond(saved());
  await save();
  expect(body().items[0].name).toBe(name);
});

test('離線改名與手動位置保留、重查不搶焦點、異步舊建議失效', async () => {
  const { offline } = await review();
  const edit = button('修改');
  edit.focus();
  click('修改');
  // #100 A9: the opened editor starts on the item's heading, not in its name field.
  const heading = getRole('heading', { name: '雞蛋', level: 3 });
  expect(heading).toHaveFocus();
  expect(heading).toHaveAttribute('tabindex', '-1');
  expect(screen.getByLabelText('品名')).not.toHaveFocus();
  // The person taps the name field to type.
  screen.getByLabelText('品名').focus();
  expect(screen.getByLabelText('品名')).toHaveFocus();
  const pending = deferred<Response>();
  respond(pending.promise);
  change('品名','菠菜');
  expect(get(/正在依新品名/)).toBeVisible();
  expect(body()).toEqual({ names: ['菠菜'], baseDate: '2027-01-01' });
  offline(true);
  expect(send.mock.calls[2][1]!.signal!.aborted).toBe(true);
  pending.resolve(suggested());
  await flush();
  change('品名','菜');
  expect(screen.getByLabelText('到期日期')).toHaveValue('2027-01-22');
  expect(screen.getByLabelText('冷藏')).toBeChecked();
  const retry = '重新取得 菜 的建議';
  expect(button(retry)).toHaveAttribute('aria-disabled','true');
  expect(button(retry)).toHaveAccessibleDescription('目前離線，建議沒有更新，請自己確認放在哪裡和到期日。');
  press(retry);
  click('常溫');
  click('改好了');
  offline(false);
  expect(send).toHaveBeenCalledTimes(3);
  expect(get(/^建議沒有更新/)).toBeVisible();
  respond(failure(500), suggested());
  press(retry);
  expect(button('修改')).toHaveFocus();
  await flush();
  click('修改');
  screen.getByLabelText('品名').focus();
  press(retry);
  // #100 B8: editing, the retry hides and focus goes to the item's heading so the keyboard does not cover the suggestion.
  expect(getRole('heading', { name: '菜', level: 3 })).toHaveFocus();
  expect(screen.getByLabelText('品名')).not.toHaveFocus();
  await flush();
  expect(get(/已依新品名/)).toBeVisible();
  expect(screen.getByLabelText('常溫')).toBeChecked();
  expect(screen.getByLabelText('到期日期')).toHaveValue('');
  click('冷凍');
  expect(screen.getByLabelText('到期日期')).toHaveValue('2027-02-01');
  respond(suggested(), suggested());
  change('品名','飯');
  click('不設效期');
  change('品名','米');
  expect(screen.queryByText(/建議沒有更新/)).toBeNull();
  await flush();
});

test('手動改過位置與效期後，離線改名不查詢，線上只更新分類', async () => {
  const { offline } = await review();
  click('修改');
  click('常溫');
  click('不設效期');
  offline(true);
  change('品名','菜');
  expect(send).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/建議沒有更新/)).toBeNull();
  offline(false);
  respond(failure(500), suggested(), saved());
  change('品名','菜苗');
  await flush();
  expect(screen.queryByText(/建議沒有更新|重新取得建議/)).toBeNull();
  change('品名','豆苗');
  expect(body().names).toEqual(['豆苗']);
  await flush();
  await save();
  expect(body().items[0]).toMatchObject({ category: 'vegetable', location: 'pantry', expiresAt: null });
});

test('逾時、舊請求、手動效期與分類', async () => {
  const { offline } = await review();
  click('修改');
  vi.useFakeTimers();
  const pending = deferred<Response>();
  respond(pending.promise);
  change('品名','菠菜');
  act(() => vi.advanceTimersByTime(8000));
  expect(get(/建議沒有更新/)).toBeInTheDocument();
  vi.useRealTimers();
  change('品名','雞蛋');
  expect(screen.queryByText(/建議沒有更新/)).toBeNull();
  pending.resolve(suggested());
  await flush();
  expect(screen.getByLabelText('冷藏')).toBeChecked();
  offline(true);
  change('品名','苗');
  fireEvent.input(screen.getByLabelText('到期日期'), { target: { value: '2027-01-10' } });
  offline(false);
  const old = deferred<Response>();
  respond(old.promise, suggested(), saved());
  change('品名','豆');
  change('品名','豆苗');
  await flush();
  old.resolve(json([{ ...egg, source: 'history' }]));
  await flush();
  await save();
  expect(body().items[0]).toMatchObject({ category: 'vegetable', expiresAt: '2027-01-10', location: 'freezer' });
});

test('400 標示該項，未改用同一 ID，改後換 ID，409 只可關閉', async () => {
  const { close } = await review();
  respond(json({ index: 0 },400), failure(400), failure(409));
  await save();
  expect(get(/這一項沒有被接受/)).toBeVisible();
  expect(get(/沒有入庫成功/).parentElement).toHaveFocus();
  await save();
  expect(body()).toEqual(body(-2));
  click('修改');
  change('數量','1.5');
  await save();
  expect(body().requestId).not.toEqual(body(-2).requestId);
  expect(get(/這份清單剛才/)).toBeVisible();
  expect(screen.queryByText('修改')).toBeNull();
  click('關閉');
  expect(close).toHaveBeenCalled();
  fireEvent.click(document.querySelector('.sheet-head button')!);
});

test('未確認時鎖定原內容與 ID，保留離線提示，阻擋連按與關閉', async () => {
  const { offline, close, showInventory } = await review();
  offline(true);
  click('修改');
  change('品名','新雞蛋');
  offline(false);
  const write = deferred<Response>();
  respond(write.promise, saved());
  const saveButton = document.querySelector('#cap-submit')!;
  act(() => { fireEvent.click(saveButton); fireEvent.click(saveButton); });
  expect(send).toHaveBeenCalledTimes(3);
  expect(saveButton).toBeDisabled();
  expect(screen.queryByText('重新取得建議')).toBeNull();
  expect(get(/建議沒有更新/)).toBeVisible();
  fireEvent.click(document.querySelector('dialog')!);
  expect(close).not.toHaveBeenCalled();
  write.reject(new TypeError());
  await flush();
  expect(get(/無法確認是否已入庫/).parentElement).toHaveFocus();
  expect(screen.queryByText('修改')).toBeNull();
  offline(true);
  click('確認入庫結果');
  offline(false);
  expect(send).toHaveBeenCalledTimes(3);
  click('取消');
  expect(get(/上次入庫的結果/)).toBeVisible();
  click('關閉並查看庫存');
  expect(close).toHaveBeenCalledWith(showInventory);
  click('留下');
  await save();
  expect(body()).toEqual(body(-2));
});

const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...egg, name: '蛋'+i }));
test('分批成功、明確失敗、未確認與切換家庭，提示只留 6 秒無動作', async () => {
  const { switchHome, lists, offline } = await review(many(62));
  respond(saved(), failure(400), failure(500));
  await save();
  expect(body(-2).items).toHaveLength(50);
  expect(body().items).toHaveLength(12);
  expect(body(-2).requestId).not.toBe(body().requestId);
  expect(get(/已加入庫存的 50 項/)).toBeInTheDocument();
  expect(get('再送剩下的 12 項')).toBeInTheDocument();
  offline(true);
  click('取消');
  expect(get(/剩下 12 項還沒入庫/)).toBeInTheDocument();
  click('留下');
  offline(false);
  await save();
  expect(body()).toEqual(body(-2));
  click('取消');
  expect(get(/另外 12 項的結果/)).toBeInTheDocument();
  switchHome();
  expect(lists.setToast).toHaveBeenCalledExactlyOnceWith({
    message: '「王家」已加入 50 項；另外 12 項無法確認是否已入庫，請回到該家庭查看庫存', duration: 6000,
  });
});

test('未確認只鎖第一批，重送成功後其餘需另按一次', async () => {
  const { lists } = await review(many(51));
  respond(failure(502), saved(), saved());
  await save();
  click('修改');
  change('數量','3');
  await save();
  expect(body()).toEqual(body(-2));
  await save();
  expect(body().items).toHaveLength(1);
  expect(body().items[0].quantity).toBe(3);
  expect(lists.setToast).toHaveBeenCalledWith(expect.objectContaining({ message: '已加入 51 項' }));
});

test.each(['draft','sending','failed','complete','partial','merging'])('切換家庭 %s', async step => {
  const { switchHome, lists } = await review(step === 'partial' ? many(51) : [egg]);
  const pending = deferred<Response>();
  const applying = deferred<void>();
  if (step === 'merging') lists.inventory.apply.mockImplementationOnce(() => applying.promise);
  if (step === 'sending') respond(pending.promise);
  else respond(step === 'failed' ? failure(400) : saved(), failure(400));
  if (step !== 'draft') await save();
  switchHome();
  pending.resolve(saved());
  applying.resolve();
  await flush();
  const last = lists.setToast.mock.calls.at(-1)![0];
  expect(last.duration).toBe(6000);
  expect(last.link).toBeUndefined();
  expect(last.message).toBe(step === 'sending' ? '無法確認「王家」剛才的入庫是否完成，請回到該家庭查看庫存'
    : step === 'partial' ? '「王家」已加入 50 項，剩下 1 項沒有入庫'
    : step === 'complete' || step === 'merging' ? '「王家」已加入 1 項' : '已切換家庭，剛才的清單沒有入庫');
});

test('切換帳號不外洩，拒絕其他清單亦清除', async () => {
  const { lists, offline, close } = await review();
  lists.refused++;
  offline(false);
  expect(screen.queryByText('雞蛋')).toBeNull();
  expect(get(/不是這個家庭/)).toBeVisible();
  lists.owner.userId = 'other';
  offline(false);
  expect(lists.setToast).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalled();
});

test('401 關閉，403 釋放清單與通知 lists，無本機寫入', async () => {
  const store = vi.spyOn(Storage.prototype, 'setItem');
  const first = await open(failure(401));
  expect(first.close).toHaveBeenCalled();
  first.unmount();
  const { lists, close } = await review();
  respond(failure(403));
  await save();
  expect(lists.refuse).toHaveBeenCalledWith('home');
  expect(screen.queryByText('雞蛋')).toBeNull();
  click('關閉');
  expect(close).toHaveBeenCalled();
  expect(store).not.toHaveBeenCalled();
});

test('建議與 QR 的 403 都中止其他操作', async () => {
  const first = await open();
  respond(failure(403));
  await pick();
  expect(first.lists.refuse).toHaveBeenCalled();
  first.unmount();
  const { lists } = await review();
  respond(failure(403));
  click('修改');
  change('品名','蛋');
  await flush();
  expect(lists.refuse).toHaveBeenCalled();
});

test('高度以 10rem 為門檻，關閉前放棄清單', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  document.documentElement.style.fontSize = '32px';
  const { close } = await review();
  expect(document.querySelector('dialog')).toHaveClass('is-compact');
  document.documentElement.style.fontSize = '';
  click('取消');
  click('放棄並關閉');
  expect(close).toHaveBeenCalledWith(undefined);
});

test('Shell 新增入口、離線鎖、放棄手動輸入、工作階段限制與成功查看', async () => {
  let status = exhausted;
  let inventory: unknown[] = [];
  send.mockImplementation(async url => {
    const path = String(url);
    if (path.endsWith('/status')) return json(status);
    if (path.endsWith('/qr')) return json(result());
    if (path.endsWith('/batch')) { inventory = [created]; return saved(); }
    return json(path.endsWith('/inventory') ? inventory : []);
  });
  function App() {
    return <Shell lists={useLists({ householdId: 'home', code: '' })} householdName="王家" household={null} unset={null} />;
  }
  const router = createMemoryRouter([{ path: '*', element: <App /> }], { initialEntries: ['/inventory'] });
  render(<RouterProvider router={router} />);
  await flush();
  fireEvent.click(document.querySelector('.fab')!);
  const entry = () => click('拍照／用說的入庫');
  expect(send.mock.calls.some(([url]) => String(url).endsWith('/status'))).toBe(false);
  act(() => window.dispatchEvent(new Event('offline')));
  entry();
  expect(get('需要網路')).toBeInTheDocument();
  act(() => window.dispatchEvent(new Event('online')));
  await flush();
  change('食材名稱','香蕉');
  entry();
  expect(get(/剛剛輸入的「香蕉」/)).toBeInTheDocument();
  click('留下');
  entry();
  act(() => window.dispatchEvent(new Event('offline')));
  click('放棄並關閉');
  act(() => window.dispatchEvent(new Event('online')));
  await flush();
  click('放棄並關閉');
  await flush();
  click('改用手動新增');
  expect(get(/今天的辨識次數已用完/)).toBeInTheDocument();
  expect(screen.getByLabelText('食材名稱')).toHaveValue('');
  // #100 A5: the add panel that replaces the capture panel opens on its heading.
  expect(getRole('heading', { name: '加入食材' })).toHaveFocus();
  status = noKey;
  change('數量','3');
  entry();
  click('放棄並關閉');
  await flush();
  click('改用手動新增');
  expect(get(/AI 辨識暫時無法使用/)).toBeInTheDocument();
  status = available;
  entry();
  await flush();
  await pick();
  await save();
  expect(get('已加入 1 項')).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).toBeNull();
  click('查看');
  await flush();
  expect(get('雞蛋')).toBeInTheDocument();
});

test('無效項目才展開，離線的重查按鈕不啟動請求', async () => {
  const { offline } = await review([egg, { ...egg, name: ' ' }]);
  submit();
  expect(screen.getByLabelText('品名')).toHaveFocus();
  offline(true);
  change('品名','米粉');
  click('重新取得建議');
  expect(send).toHaveBeenCalledTimes(2);
  offline(false);
  const late = deferred<Response>();
  respond(late.promise);
  click('重新取得建議');
  offline(true);
  late.reject(new TypeError());
  await flush();
  expect(get(/目前離線，建議沒有更新/)).toBeInTheDocument();
});

test.each([exhausted, noKey])('錄音途中才收到限制 %s', async status => {
  const pending = deferred<Response>();
  await open(pending.promise);
  click('用說的');
  press('按一下開始說');
  act(() => tick(1));
  pending.resolve(json(status));
  await flush();
  expect(cancel).toHaveBeenCalledOnce();
  expect(get(status.aiAvailable ? limit : unavailable)).toBeInTheDocument();
  expect(send).toHaveBeenCalledOnce();
});

test('入庫中斷線立即鎖定，回線後須手動確認，重試失敗仍鎖定同一批次', async () => {
  const { offline } = await review();
  const pending = deferred<Response>();
  respond(pending.promise, failure(400), failure(429), failure(409), saved());
  submit();
  offline(true);
  expect(send.mock.calls[2][1]!.signal!.aborted).toBe(true);
  pending.resolve(saved());
  offline(false);
  await flush();
  expect(get('確認入庫結果')).toBeInTheDocument();
  const original = body();
  for (let retry = 0; retry < 3; retry++) {
    await save();
    expect(body()).toEqual(original);
    expect(get(/無法確認是否已入庫/)).toBeVisible();
    expect(screen.queryByText('修改')).toBeNull();
    expect(screen.queryByText(/沒有任何一項/)).toBeNull();
  }
  await save();
  expect(body()).toEqual(original);
});

test('未確認批次收到 request_conflict 時停止重送', async () => {
  await review();
  respond(failure(500), failure(409, 'request_conflict'));
  await save();
  await save();
  expect(get(/這份清單剛才/)).toBeVisible();
  expect(screen.queryByText('確認入庫結果')).toBeNull();
});

test('清單鎖定（入庫中、request_conflict）時已刪除的項目不能復原', async () => {
  await review([egg, { ...egg, name: '牛奶' }]);
  fireEvent.click(button('刪除 雞蛋'));
  const pending = deferred<Response>();
  respond(pending.promise);
  await save();
  expect(screen.queryByRole('button', { name: /復原/ })).toBeNull();
  pending.resolve(failure(409, 'request_conflict'));
  await flush();
  expect(get(/這份清單剛才/)).toBeVisible();
  expect(get('已刪除「雞蛋」')).toBeVisible();
  expect(screen.queryByRole('button', { name: /復原/ })).toBeNull();
});

test('兩批之間斷線，下一批沒有送出，回線不自動送', async () => {
  const { offline, lists } = await review(many(51));
  const applying = deferred<void>();
  lists.inventory.apply.mockReturnValueOnce(applying.promise);
  respond(saved(), saved());
  await save();
  offline(true);
  offline(false);
  applying.resolve();
  await flush();
  expect(send).toHaveBeenCalledTimes(3);
  expect(get('再送剩下的 1 項')).toBeInTheDocument();
  await save();
  expect(body().items).toHaveLength(1);
});

test('QR 逾時只重送 QR，不計入 AI 次數', async () => {
  await open();
  vi.useFakeTimers();
  send.mockImplementationOnce((_, init) => new Promise((_, reject) => {
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
  }));
  await pick();
  await act(() => vi.advanceTimersByTimeAsync(45000));
  expect(get(/辨識沒有成功/)).toBeInTheDocument();
  respond(json(result()));
  click('再試一次');
  await flush();
  expect(body()).toEqual(body(-2));
  expect(preparePhotoJpeg).not.toHaveBeenCalled();
});

test('切換家庭未確認批次只在提示區顯示 6 秒，沒有按鈕，不移焦點', async () => {
  let switchHome!: (id: string) => void;
  let batch = 0;
  send.mockImplementation(async url => {
    const path = String(url);
    if (path.endsWith('/status')) return json(available);
    if (path.endsWith('/qr')) return json(result(many(62)));
    if (path.endsWith('/batch')) return batch++ === 0 ? saved() : failure(502);
    return json([]);
  });
  function App() {
    const [id, setId] = useState('home');
    switchHome = setId;
    return <Shell lists={useLists({ householdId: id, code: '' })} householdName={id === 'home' ? '王家' : '林家'} household={null} unset={null} />;
  }
  const router = createMemoryRouter([{ path: '*', element: <App /> }], { initialEntries: ['/inventory'] });
  render(<RouterProvider router={router} />);
  await flush();
  fireEvent.click(document.querySelector('.fab')!);
  click('拍照／用說的入庫');
  await flush();
  await pick();
  await save();
  vi.useFakeTimers();
  act(() => switchHome('other'));
  await flush();
  const toast = document.querySelector('.toast')!;
  expect(toast).toHaveAttribute('role','status');
  expect(toast.textContent).toBe('「王家」已加入 50 項；另外 12 項無法確認是否已入庫，請回到該家庭查看庫存');
  expect(toast.querySelector('button')).toBeNull();
  expect(toast).not.toHaveFocus();
  fireEvent.mouseEnter(toast);
  act(() => vi.advanceTimersByTime(6000));
  expect(toast).not.toBeEmptyDOMElement();
  fireEvent.mouseLeave(toast);
  act(() => vi.advanceTimersByTime(5999));
  expect(toast).not.toBeEmptyDOMElement();
  act(() => vi.advanceTimersByTime(1));
  expect(toast).toBeEmptyDOMElement();
});
