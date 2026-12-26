// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { addDays } from './expiryDates';
import { FoodSheet, type SheetRequest } from './FoodSheet';
import { localDate } from './food';
import type { FoodItem } from './inventoryApi';
import type { QueuedFood } from './addQueue';
import { OfflineContext } from './offline';

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
type Answer = { location: string; category: string; days: number | null; source: string } | 'fail' | 'slow';
let answers: Record<string, Answer>;
let calls: { names: string[]; baseDate: string; signal: AbortSignal }[];
const pending: (() => void)[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-26T10:00:00+08:00'));
  answers = {
    全脂鮮奶: { location: 'fridge', category: 'dairy', days: 10, source: 'history' },
    鮮奶: { location: 'fridge', category: 'dairy', days: 7, source: 'preset' },
    冷凍水餃: { location: 'freezer', category: 'staple', days: 60, source: 'preset' },
    咖哩塊: { location: 'pantry', category: 'seasoning', days: null, source: 'history' },
    豆漿: 'fail',
    慢: 'slow',
  };
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (_path: string, options: RequestInit) => {
    const body = JSON.parse(options.body as string);
    calls.push({ ...body, signal: options.signal! });
    const [name] = body.names as string[];
    const answer = answers[name];
    if (answer === 'fail') return new Response(null, { status: 500 });
    const reply = (hit: Exclude<Answer, 'fail' | 'slow'> | undefined) => json([hit
      ? { name, location: hit.location, category: hit.category, shelfLifeDays: hit.days, expiresAt: hit.days === null ? null : addDays(body.baseDate, hit.days), source: hit.source }
      : { name, location: 'fridge', category: 'other', shelfLifeDays: null, expiresAt: null, source: 'none' }]);
    // A slow answer comes when the test says, whatever the signal.
    if (answer === 'slow') return new Promise<Response>((resolve) => pending.push(() => resolve(reply(answers.全脂鮮奶 as never))));
    return reply(answer);
  }));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup({ householdId = 'home', readOnly = false, request = { mode: 'add', location: 'fridge', trigger: null } as SheetRequest, entries = [] as QueuedFood[] } = {}) {
  const lists = { scope: { householdId, code: '' }, inventory: { update: vi.fn(), current: () => [] }, setToast: vi.fn() };
  const queue = { entries, add: vi.fn(), retry: vi.fn(), remove: vi.fn(), discardFailed: vi.fn(), forgetAdded: vi.fn() };
  const lock = { readOnly, block: () => readOnly, describedBy: 'offline-status' };
  const sheet = (scope = lists.scope) => <OfflineContext.Provider value={lock}>
    <FoodSheet request={request} lists={{ ...lists, scope } as never} queue={queue as never} moreOpen={{ current: true }} guard={{ current: () => false }} close={vi.fn()} />
  </OfflineContext.Provider>;
  const view = render(sheet());
  return { queue, rerender: (scope: typeof lists.scope) => view.rerender(sheet(scope)) };
}
const nameField = () => screen.getByLabelText('食材名稱');
const type = (value: string) => fireEvent.change(nameField(), { target: { value } });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const smart = () => document.querySelector('.smart-suggest');
const live = () => document.getElementById('smart-live')!;
const dateValue = () => (screen.getByLabelText('到期日', { selector: 'input' }) as HTMLInputElement).value;
const today = '2026-12-26';

test('asks once typing pauses for 350 ms, only for the last name, and drops older requests', async () => {
  setup();
  type('全');
  await wait(200);
  type('全脂');
  await wait(300);
  expect(calls).toHaveLength(0);
  type('全脂鮮奶');
  await wait(349);
  expect(calls).toHaveLength(0);
  await wait(1);
  expect(calls).toEqual([{ names: ['全脂鮮奶'], baseDate: today, signal: expect.any(AbortSignal) }]);
  expect(smart()).toHaveTextContent('依上次紀錄：冷藏・乳製品・10 天後到期（1月5日）');
  // The local hint gives way: one suggestion at a time.
  expect(document.querySelector('.suggest-hint')).toBeNull();
  expect(nameField()).toHaveAccessibleDescription(/依上次紀錄/);
  expect(live()).toHaveTextContent('找到上次紀錄的建議，可按套用');
  // A new name hides the old suggestion at once.
  type('全脂鮮奶 ');
  expect(smart()).not.toBeNull();
  type('全脂鮮');
  expect(smart()).toBeNull();
  expect(screen.queryByRole('button', { name: '套用' })).not.toBeInTheDocument();
  type('全脂鮮奶');
  // Asked before for this household, day and name: no new request.
  expect(smart()).not.toBeNull();
  await wait(1000);
  expect(calls).toHaveLength(1);
  // Announced once per name: coming back to it says nothing again (the region was emptied when it went).
  expect(live()).toHaveTextContent(/^$/);
});

test('an older answer arriving late is never shown, and a failure clears the earlier suggestion', async () => {
  setup();
  type('慢');
  await wait(350);
  type('冷凍水餃');
  expect(calls[0].signal.aborted).toBe(true);
  await wait(350);
  expect(smart()).toHaveTextContent('系統建議：冷凍・主食・60 天後到期（2月24日）');
  await act(async () => { pending.shift()!(); });
  expect(smart()).toHaveTextContent('系統建議');
  type('豆漿');
  await wait(350);
  expect(smart()).toBeNull();
  // An answer that never comes is given up after 5 s, silently.
  answers.慢 = 'slow';
  type('慢');
  await wait(350 + 5000);
  expect(calls.at(-1)!.signal.aborted).toBe(true);
  expect(smart()).toBeNull();
  await act(async () => { pending.shift()!(); });
  expect(smart()).toBeNull();
});

test('a suggestion equal to the form says it is already in, with nothing to press', async () => {
  setup();
  type('鮮奶');
  await wait(350);
  expect(smart()).toHaveTextContent('系統建議：冷藏・乳製品・7 天後到期（1月2日）（已帶入）');
  expect(screen.queryByRole('button', { name: '套用' })).not.toBeInTheDocument();
  expect(live()).toHaveTextContent('有系統建議，已帶入');
});

test('none, failures, offline, no household and editing never show a row; offline and without a household nothing is asked', async () => {
  setup();
  type('神秘果');
  await wait(350);
  expect(calls).toHaveLength(1);
  expect(smart()).toBeNull();
  cleanup();
  setup({ readOnly: true });
  type('冷凍水餃');
  await wait(1000);
  cleanup();
  setup({ householdId: '' });
  type('冷凍水餃');
  await wait(1000);
  cleanup();
  const item: FoodItem = { id: 'x', name: '冷凍水餃', quantity: 1, unit: '份', location: 'fridge', category: 'other', expiresAt: null, createdAt: '', status: 'active', version: 1 };
  setup({ request: { mode: 'edit', item, trigger: null } });
  type('冷凍水餃 ');
  await wait(1000);
  expect(calls).toHaveLength(1);
  expect(smart()).toBeNull();
});

test('another household or another day asks again', async () => {
  const { rerender } = setup();
  type('冷凍水餃');
  await wait(350);
  expect(calls).toHaveLength(1);
  rerender({ householdId: 'other', code: '' });
  expect(smart()).toBeNull();
  await wait(350);
  expect(calls).toHaveLength(2);
  vi.setSystemTime(new Date('2026-12-27T00:00:05+08:00'));
  rerender({ householdId: 'other', code: '' });
  await wait(350);
  expect(calls).toHaveLength(3);
  expect(calls[2].baseDate).toBe('2026-12-27');
  expect(localDate()).toBe('2026-12-27');
});

test('"套用" writes only fields not chosen by hand, says so first, and "復原" puts back only what it wrote', async () => {
  setup();
  type('冷凍水餃');
  fireEvent.click(screen.getByRole('button', { name: '3 天' }));
  fireEvent.change(screen.getByLabelText('數量'), { target: { value: '3' } });
  fireEvent.change(screen.getByLabelText('單位'), { target: { value: '瓶' } });
  await wait(350);
  expect(screen.getByText('到期日是你改過的，套用時會保留。')).toBeInTheDocument();
  const apply = screen.getByRole('button', { name: '套用' });
  expect(apply).toHaveAccessibleDescription(/系統建議.*到期日是你改過的/);
  fireEvent.click(apply);
  expect(screen.getByRole('radio', { name: '冷凍' })).toBeChecked();
  expect(screen.getByLabelText('分類')).toHaveValue('staple');
  expect(dateValue()).toBe(addDays(today, 3));
  expect(screen.getAllByText('建議')).toHaveLength(2);
  expect(smart()).toHaveClass('is-applied');
  expect(smart()).toHaveTextContent('已套用：冷凍・主食。你改過的到期日沒有變。仍可直接修改。');
  expect(screen.getByRole('button', { name: '復原' })).toHaveFocus();
  expect(live()).toHaveTextContent('已套用建議，到期日保留你的設定');
  // Changing one applied field by hand keeps it out of "復原".
  fireEvent.change(screen.getByLabelText('分類'), { target: { value: 'fruit' } });
  expect(smart()).toHaveTextContent('已套用：冷凍，部分欄位已由你修改。你改過的到期日沒有變。仍可直接修改。');
  fireEvent.click(screen.getByRole('button', { name: '復原' }));
  expect(screen.getByRole('radio', { name: '冷藏' })).toBeChecked();
  expect(screen.getByLabelText('分類')).toHaveValue('fruit');
  expect(live()).toHaveTextContent('已復原建議，你後來修改的欄位已保留');
  expect(screen.getByRole('button', { name: '套用' })).toHaveFocus();
  // Amount and unit never move.
  expect(screen.getByLabelText('數量')).toHaveValue(3);
  expect(screen.getByLabelText('單位')).toHaveValue('瓶');
  // Apply again, then change the only applied field: nothing is left to undo.
  fireEvent.click(screen.getByRole('button', { name: '套用' }));
  expect(smart()).toHaveTextContent('已套用：冷凍。你改過的分類、到期日沒有變。');
  fireEvent.click(screen.getByLabelText('冷藏'));
  expect(screen.queryByRole('button', { name: '復原' })).not.toBeInTheDocument();
  expect(smart()).toHaveTextContent('已套用建議，部分欄位已由你修改');
  // A trailing space is still the same food: the applied state stays.
  type('冷凍水餃 ');
  expect(smart()).toHaveTextContent('已套用建議，部分欄位已由你修改');
  // Another name and back: every differing field chosen by hand, so no "套用" to offer.
  type('冷凍水');
  type('冷凍水餃');
  await wait(350);
  expect(smart()).toHaveTextContent('你已自己設定這些欄位，不會覆蓋。');
  expect(screen.queryByRole('button', { name: '套用' })).not.toBeInTheDocument();
});

test('"套用" leaves the suggested date alone when the food was put somewhere else by hand, and still applies the rest', async () => {
  setup();
  type('冷凍水餃');
  fireEvent.click(screen.getByRole('radio', { name: '常溫' }));
  await wait(350);
  expect(smart()).toHaveTextContent('系統建議：冷凍・主食・60 天後到期');
  expect(screen.getByText('儲存區是你改過的，套用時會保留。到期日是依建議的儲存區算的，不會套用。')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '套用' }));
  expect(screen.getByRole('radio', { name: '常溫' })).toBeChecked();
  expect(screen.getByLabelText('分類')).toHaveValue('staple');
  expect(dateValue()).toBe('');
  expect(smart()).toHaveTextContent('已套用：主食。你改過的儲存區沒有變。仍可直接修改。');
  expect(live()).toHaveTextContent('已套用建議，儲存區保留你的設定');
  // "復原" puts back only the category it wrote.
  fireEvent.click(screen.getByRole('button', { name: '復原' }));
  expect(screen.getByLabelText('分類')).toHaveValue('other');
  expect(dateValue()).toBe('');
  expect(screen.getByRole('radio', { name: '常溫' })).toBeChecked();
  // The date is then the only difference left that is not the family's: nothing to apply.
  fireEvent.change(screen.getByLabelText('分類'), { target: { value: 'staple' } });
  expect(screen.queryByRole('button', { name: '套用' })).not.toBeInTheDocument();
  expect(smart()).toHaveTextContent('你已自己設定這些欄位，不會覆蓋。到期日是依建議的儲存區算的，不會套用。');
});

test('"套用" writes the suggested date as usual when the location chosen by hand is the suggested one', async () => {
  setup();
  type('冷凍水餃');
  fireEvent.click(screen.getByRole('radio', { name: '冷凍' }));
  await wait(350);
  expect(screen.queryByText(/不會套用/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '套用' }));
  expect(screen.getByLabelText('分類')).toHaveValue('staple');
  expect(dateValue()).toBe(addDays(today, 60));
  expect(smart()).toHaveTextContent('已套用：主食・2月24日到期。仍可直接修改。');
  fireEvent.click(screen.getByRole('button', { name: '復原' }));
  expect(dateValue()).toBe('');
  expect(screen.getByRole('radio', { name: '冷凍' })).toBeChecked();
});

test('a date "套用" wrote leaves when the food is moved elsewhere, comes back with it, and "復原" then leaves no date', async () => {
  setup();
  type('冷凍水餃');
  await wait(350);
  fireEvent.click(screen.getByRole('button', { name: '套用' }));
  expect(screen.getByRole('radio', { name: '冷凍' })).toBeChecked();
  expect(dateValue()).toBe(addDays(today, 60));
  // Moved out of the freezer: the freezer's date goes with it.
  fireEvent.click(screen.getByRole('radio', { name: '常溫' }));
  expect(dateValue()).toBe('');
  expect(screen.getByRole('button', { name: '不設定' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('radio', { name: '冷藏' }));
  expect(dateValue()).toBe('');
  // Back in the freezer, untouched meanwhile: the suggested date comes back.
  fireEvent.click(screen.getByRole('radio', { name: '冷凍' }));
  expect(dateValue()).toBe(addDays(today, 60));
  expect(screen.getByRole('button', { name: '自訂' })).toHaveAttribute('aria-pressed', 'true');
  // "復原" after moving away keeps the family's location and no date for it, and nothing marks the date as suggested.
  fireEvent.click(screen.getByRole('radio', { name: '常溫' }));
  expect(smart()).toHaveTextContent('已套用：主食・不設到期日，部分欄位已由你修改');
  fireEvent.click(screen.getByRole('button', { name: '復原' }));
  expect(screen.getByRole('radio', { name: '常溫' })).toBeChecked();
  expect(screen.getByLabelText('分類')).toHaveValue('other');
  expect(dateValue()).toBe('');
  expect(screen.queryByText('建議')).not.toBeInTheDocument();
  // Nothing follows the location once "套用" is undone.
  fireEvent.click(screen.getByRole('radio', { name: '冷凍' }));
  expect(dateValue()).toBe('');
});

test('a date chosen by hand never follows the location, even after "套用" cleared one', async () => {
  setup();
  type('冷凍水餃');
  await wait(350);
  fireEvent.click(screen.getByRole('button', { name: '套用' }));
  fireEvent.click(screen.getByRole('radio', { name: '常溫' }));
  expect(dateValue()).toBe('');
  // Chosen after it was cleared: it stays, wherever the food goes.
  fireEvent.click(screen.getByRole('button', { name: '3 天' }));
  fireEvent.click(screen.getByRole('radio', { name: '冷凍' }));
  expect(dateValue()).toBe(addDays(today, 3));
  fireEvent.click(screen.getByRole('radio', { name: '冷藏' }));
  expect(dateValue()).toBe(addDays(today, 3));
  // "復原" leaves the chosen date alone.
  fireEvent.click(screen.getByRole('button', { name: '復原' }));
  expect(dateValue()).toBe(addDays(today, 3));
});

test('a date from the local rule or the default stays when the location changes', async () => {
  setup();
  // The household's suggestion equals the local rule: nothing to apply, the rule's date is not the suggestion's.
  type('鮮奶');
  await wait(350);
  expect(smart()).toHaveTextContent('（已帶入）');
  fireEvent.click(screen.getByRole('radio', { name: '冷凍' }));
  expect(dateValue()).toBe(addDays(today, 7));
  fireEvent.click(screen.getByRole('radio', { name: '冷藏' }));
  expect(dateValue()).toBe(addDays(today, 7));
});

test('a plain apply and undo restores the earlier values and sources; renaming recomputes what came from the suggestion', async () => {
  setup();
  type('咖哩塊');
  await wait(350);
  expect(live()).toHaveTextContent('找到上次紀錄的建議，可按套用');
  expect(smart()).toHaveTextContent('依上次紀錄：常溫・調味料・不設到期日');
  fireEvent.click(screen.getByRole('button', { name: '套用' }));
  expect(smart()).toHaveTextContent('已套用：常溫・調味料。仍可直接修改。');
  expect(live()).toHaveTextContent(/^已套用建議$/);
  fireEvent.click(screen.getByRole('button', { name: '復原' }));
  expect(live()).toHaveTextContent(/^已復原建議$/);
  expect(screen.getByLabelText('分類')).toHaveValue('other');
  // Applied, then renamed: the suggested fields follow the new name's local rule.
  fireEvent.click(screen.getByRole('button', { name: '套用' }));
  type('高麗菜');
  expect(screen.getByLabelText('分類')).toHaveValue('vegetable');
  expect(screen.getByRole('radio', { name: '冷藏' })).toBeChecked();
  expect(dateValue()).toBe(addDays(today, 3));

  // A suggestion with a date replacing an empty one, undone back to empty.
  type('全脂鮮奶');
  await wait(350);
  fireEvent.click(screen.getByRole('button', { name: '套用' }));
  expect(smart()).toHaveTextContent('已套用：1月5日到期。仍可直接修改。');
  expect(dateValue()).toBe(addDays(today, 10));
  fireEvent.click(screen.getByRole('button', { name: '復原' }));
  expect(dateValue()).toBe(addDays(today, 7));
  expect(screen.getByRole('button', { name: '1 週' })).toHaveAttribute('aria-pressed', 'true');
  // Every field the suggestion wanted already chosen by hand, then announced.
  type('慢');
  fireEvent.click(screen.getByRole('button', { name: '不設定' }));
  fireEvent.change(screen.getByLabelText('分類'), { target: { value: 'fruit' } });
  await wait(350);
  await act(async () => { pending.shift()!(); });
  expect(live()).toHaveTextContent('找到上次紀錄的建議，你設定的欄位不會被覆蓋');
  // Adding clears the form and the suggestion.
  fireEvent.submit(document.querySelector('form')!);
  expect(smart()).toBeNull();
});

test('spaces around the name keep what "套用" wrote and its "復原"; only another name resets them', async () => {
  setup();
  type('咖哩塊');
  await wait(350);
  fireEvent.click(screen.getByRole('button', { name: '套用' }));
  const kept = () => {
    expect(screen.getByLabelText('分類')).toHaveValue('seasoning');
    expect(screen.getByRole('radio', { name: '常溫' })).toBeChecked();
    expect(smart()).toHaveTextContent('已套用：常溫・調味料。仍可直接修改。');
    expect(screen.getByRole('button', { name: '復原' })).toBeInTheDocument();
  };
  type('咖哩塊 ');
  kept();
  type(' 咖哩塊');
  await wait(350);
  kept();
  expect(nameField()).toHaveValue(' 咖哩塊');
  // "復原" still puts back what was there before "套用".
  fireEvent.click(screen.getByRole('button', { name: '復原' }));
  expect(screen.getByLabelText('分類')).toHaveValue('other');
  expect(screen.getByRole('radio', { name: '冷藏' })).toBeChecked();

  fireEvent.click(screen.getByRole('button', { name: '套用' }));
  type('咖哩塊  ');
  kept();
  // Another name: the applied values and "復原" go.
  type('咖哩');
  expect(screen.queryByRole('button', { name: '復原' })).not.toBeInTheDocument();
  expect(screen.getByLabelText('分類')).toHaveValue('other');
  expect(screen.getByRole('radio', { name: '冷藏' })).toBeChecked();
});

test('a composition that ends on another name resets what "套用" wrote, even when its last change already showed that name', async () => {
  setup();
  type('咖哩塊');
  await wait(350);
  fireEvent.click(screen.getByRole('button', { name: '套用' }));
  // Composing back to the same food, give or take spaces, keeps the applied values and "復原".
  fireEvent.compositionStart(nameField());
  fireEvent.change(nameField(), { target: { value: '咖哩塊ㄎ' } });
  fireEvent.change(nameField(), { target: { value: '咖哩塊 ' } });
  fireEvent.compositionEnd(nameField(), { target: { value: '咖哩塊 ' } });
  expect(screen.getByLabelText('分類')).toHaveValue('seasoning');
  expect(screen.getByRole('button', { name: '復原' })).toBeInTheDocument();
  // Composing into another food: the field already shows it before the composition ends.
  fireEvent.compositionStart(nameField());
  fireEvent.change(nameField(), { target: { value: 'ㄎ' } });
  fireEvent.change(nameField(), { target: { value: '咖哩' } });
  expect(screen.getByLabelText('分類')).toHaveValue('seasoning');
  fireEvent.compositionEnd(nameField(), { target: { value: '咖哩' } });
  expect(nameField()).toHaveValue('咖哩');
  expect(screen.queryByRole('button', { name: '復原' })).not.toBeInTheDocument();
  expect(screen.getByLabelText('分類')).toHaveValue('other');
  expect(screen.getByRole('radio', { name: '冷藏' })).toBeChecked();
});

test('while an input method composes, nothing is asked and nothing answered redraws; the finished text is asked once', async () => {
  setup();
  type('冷凍水餃');
  await wait(350);
  expect(smart()).not.toBeNull();
  fireEvent.compositionStart(nameField());
  fireEvent.change(nameField(), { target: { value: '冷凍水餃ㄓ' } });
  expect(nameField()).toHaveValue('冷凍水餃ㄓ');
  await wait(1000);
  expect(calls).toHaveLength(1);
  expect(smart()).toHaveTextContent('系統建議');
  fireEvent.change(nameField(), { target: { value: '全脂鮮奶' } });
  fireEvent.compositionEnd(nameField(), { target: { value: '全脂鮮奶' } });
  await wait(350);
  expect(calls).toHaveLength(2);
  expect(calls[1].names).toEqual(['全脂鮮奶']);
  expect(smart()).toHaveTextContent('依上次紀錄');
});

test('a request answered after it was cancelled is ignored', async () => {
  setup();
  type('慢');
  await wait(350);
  // Composition cancels the request in flight; its late answer must not show.
  fireEvent.compositionStart(nameField());
  await act(async () => { pending.shift()!(); });
  expect(smart()).toBeNull();
});

test('a suggestion without a date clears the chosen date, and "復原" brings it back', async () => {
  answers.鮮奶 = { location: 'pantry', category: 'dairy', days: null, source: 'history' };
  setup();
  type('鮮奶');
  await wait(350);
  const before = dateValue();
  expect(before).not.toBe('');
  expect(smart()).toHaveTextContent('不設到期日');
  fireEvent.click(screen.getByRole('button', { name: '套用' }));
  expect(dateValue()).toBe('');
  fireEvent.click(screen.getByRole('button', { name: '復原' }));
  expect(dateValue()).toBe(before);
});

test('a request that hangs is given up after 5 s without showing anything', async () => {
  answers.卡住 = 'slow';
  vi.mocked(fetch).mockImplementationOnce(async (_path, options) => new Promise<Response>((_resolve, reject) => {
    options!.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  }));
  setup();
  type('卡住');
  await wait(350);
  await wait(5000);
  expect(smart()).toBeNull();
});

test('putting back a failed entry under the same name drops the earlier form\'s "復原"', async () => {
  const failed: QueuedFood = { key: 'k', status: 'failed', retried: false, item: { id: 'f', createdAt: '', status: 'active', name: '冷凍水餃 ',
    quantity: 2, unit: '包', location: 'fridge', category: 'other', expiresAt: null } };
  setup({ entries: [failed] });
  type('冷凍水餃');
  await wait(350);
  fireEvent.click(screen.getByRole('button', { name: '套用' }));
  expect(screen.getByRole('button', { name: '復原' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '放回表單修改' }));
  fireEvent.click(screen.getByRole('button', { name: '取代' }));
  expect(screen.getByLabelText('數量')).toHaveValue(2);
  expect(screen.getByRole('radio', { name: '冷藏' })).toBeChecked();
  expect(screen.queryByRole('button', { name: '復原' })).not.toBeInTheDocument();
  expect(smart()).not.toHaveClass('is-applied');
  expect(screen.getByLabelText('分類')).toHaveValue('other');
});

test('a "套用" pressed as the day changes takes its fallen focus to the name field, and leaves focus moved elsewhere', async () => {
  setup();
  type('冷凍水餃');
  await wait(350);
  let apply = screen.getByRole('button', { name: '套用' });
  // The day turns between the press and the render: the suggestion, and both its buttons, go away.
  apply.addEventListener('click', () => vi.setSystemTime(new Date('2026-12-27T00:00:05+08:00')));
  apply.focus();
  fireEvent.click(apply);
  expect(smart()).toBeNull();
  expect(nameField()).toHaveFocus();

  await wait(350);
  apply = screen.getByRole('button', { name: '套用' });
  const quantity = screen.getByLabelText('數量');
  apply.addEventListener('click', () => { vi.setSystemTime(new Date('2026-12-28T00:00:05+08:00')); quantity.focus(); });
  fireEvent.click(apply);
  expect(smart()).toBeNull();
  expect(quantity).toHaveFocus();
});

test('DR-04: "套用" pressed after midnight with nothing rendered since writes nothing and asks again for today', async () => {
  setup();
  type('冷凍水餃');
  await wait(350);
  expect(smart()).toHaveTextContent('60 天後到期（2月24日）');
  const before = { date: dateValue(), category: (screen.getByLabelText('分類') as HTMLSelectElement).value };
  expect(screen.getByRole('radio', { name: '冷藏' })).toBeChecked();
  // The clock crosses midnight; no render happens before the press.
  vi.setSystemTime(new Date('2026-12-27T00:01:00+08:00'));
  const apply = screen.getByRole('button', { name: '套用' });
  apply.focus();
  fireEvent.click(apply);
  // Not one field took yesterday's suggestion.
  expect(dateValue()).toBe(before.date);
  expect(dateValue()).not.toBe(addDays(today, 60));
  expect(screen.getByLabelText('分類')).toHaveValue(before.category);
  expect(screen.getByRole('radio', { name: '冷藏' })).toBeChecked();
  expect(screen.queryByRole('button', { name: '復原' })).not.toBeInTheDocument();
  expect(smart()).toBeNull();
  expect(nameField()).toHaveFocus();
  // The name is asked again for the new day, and that answer can be applied.
  await wait(350);
  expect(calls.at(-1)).toMatchObject({ names: ['冷凍水餃'], baseDate: '2026-12-27' });
  expect(smart()).toHaveTextContent('60 天後到期（2月25日）');
  fireEvent.click(screen.getByRole('button', { name: '套用' }));
  expect(dateValue()).toBe(addDays('2026-12-27', 60));
});

test('DR-06: two names in a row with the same announcement are both announced; the region stays and is emptied in between', async () => {
  answers.冷凍包子 = { location: 'freezer', category: 'staple', days: 30, source: 'preset' };
  setup();
  const region = live();
  type('冷凍水餃');
  await wait(350);
  expect(region).toHaveTextContent('有系統建議，可按套用');
  type('冷凍包子');
  // The old suggestion is gone at once: the region (the same node) is emptied.
  expect(smart()).toBeNull();
  expect(live()).toBe(region);
  expect(region).toHaveTextContent(/^$/);
  await wait(350);
  // Same words for another name: written again into an empty region, so it is announced.
  expect(live()).toBe(region);
  expect(region).toHaveTextContent('有系統建議，可按套用');
  // Back to the first name: already announced, so nothing is said again.
  type('冷凍水餃');
  await wait(350);
  expect(smart()).not.toBeNull();
  expect(region).toHaveTextContent(/^$/);
});
