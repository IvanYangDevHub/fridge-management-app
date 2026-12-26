import { expect, test, vi } from 'vitest';
import type { FoodItem, InventorySuggestion } from './inventoryApi';
import {
  blankRow, buildDraft, dateText, edited, expiryPickFor, inventoryChange, judgeRecheck, moveRow, prefill, quoted, reconcile, rowErrors,
  settlePending, shortList, summaryOf, toConvertItems, validDate, unsureIdsOf, withoutDeleted, type Attempt, type DraftRow,
} from './transferDraft';

const base = '2026-12-26';
const milk = { id: 'milk', name: '鮮奶', completed: true, version: 3 };
const eggs = { id: 'eggs', name: '土雞蛋', completed: true, version: 1 };
const suggestion = (patch: Partial<InventorySuggestion> = {}): InventorySuggestion =>
  ({ name: '鮮奶', location: 'fridge', category: 'dairy', shelfLifeDays: 7, expiresAt: '2027-01-02', source: 'history', ...patch });
const ready = (patch: Partial<DraftRow> = {}): DraftRow => ({ ...prefill(blankRow(milk), suggestion(), base), ...patch });
const food = (patch: Partial<FoodItem>): FoodItem => ({ id: 'a', name: '鮮奶', quantity: 1, unit: '份', location: 'fridge', category: 'dairy',
  expiresAt: null, createdAt: '', status: 'active', version: 1, ...patch });

test('expiryPickFor maps +3/+7/+14 days to their chip, other dates to custom and nothing to null', () => {
  expect(expiryPickFor('2026-12-29', base)).toBe('3');
  expect(expiryPickFor('2027-01-02', base)).toBe('7');
  expect(expiryPickFor('2027-01-09', base)).toBe('14');
  expect(expiryPickFor('2026-12-31', base)).toBe('custom');
  expect(expiryPickFor('', base)).toBeNull();
});

test('validDate accepts real dates between 2000 and 2099 only', () => {
  expect(validDate('2027-02-28')).toBe(true);
  expect(validDate('2027-02-30')).toBe(false);
  expect(validDate('1999-12-31')).toBe(false);
  expect(validDate('2100-01-01')).toBe(false);
  expect(validDate('2027-13-01')).toBe(false);
  expect(validDate('abc')).toBe(false);
});

test('blankRow starts checked with the shopping name, one portion and no version means a conflict', () => {
  expect(blankRow(milk)).toMatchObject({ shoppingItemId: 'milk', shoppingItemVersion: 3, name: '鮮奶', checked: true, quantity: '1', unit: '份',
    source: 'loading', conflict: false, pick: null });
  expect(blankRow({ id: 'x', name: 'X', completed: true })).toMatchObject({ shoppingItemVersion: null, conflict: true });
});

test('buildDraft prefills history, preset and none, treats a short answer as none and unknown categories as other', () => {
  const rows = [blankRow(milk), blankRow(eggs), blankRow({ ...eggs, id: 'x', name: '神秘' }), blankRow({ ...eggs, id: 'y', name: '多出' })];
  const draft = buildDraft(rows, [
    suggestion({ source: 'history', expiresAt: null }),
    suggestion({ source: 'preset', location: 'freezer', category: 'snack', expiresAt: '2026-12-29' }),
    suggestion({ source: 'none', location: 'pantry', category: 'dairy', expiresAt: '2027-01-01' }),
  ], base);
  expect(draft[0]).toMatchObject({ source: 'history', location: 'fridge', category: 'dairy', expiresAt: '', pick: null });
  expect(draft[1]).toMatchObject({ source: 'preset', location: 'freezer', category: 'other', expiresAt: '2026-12-29', pick: '3' });
  // `none` is the fridge, "other" and no date, whatever else came with it.
  expect(draft[2]).toMatchObject({ source: 'none', location: 'fridge', category: 'other', expiresAt: '', pick: null });
  expect(draft[3]).toMatchObject({ source: 'none', location: 'fridge', category: 'other', expiresAt: '' });
  expect(buildDraft(rows, null, base).map((row) => row.source)).toEqual(['unavailable', 'unavailable', 'unavailable', 'unavailable']);
});

test('prefill never overwrites fields the family changed', () => {
  const row = { ...blankRow(milk), location: 'pantry' as const, category: 'fruit', expiresAt: '2027-03-01', pick: 'custom' as const,
    touched: { location: true, category: true, expiresAt: true } as const, source: 'unavailable' as const };
  expect(prefill(row, suggestion({ source: 'preset' }), base)).toMatchObject({ source: 'preset', location: 'pantry', category: 'fruit', expiresAt: '2027-03-01' });
});

test('moveRow drops a suggested date away from the suggested location and brings it back; a chosen date stays', () => {
  const moved = moveRow(ready(), 'pantry', base);
  expect(moved).toMatchObject({ location: 'pantry', expiresAt: '', pick: null, badDate: false, source: 'history', touched: { location: true } });
  expect(edited(moved)).toBe(true);
  expect(moveRow(moved, 'fridge', base)).toMatchObject({ location: 'fridge', expiresAt: '2027-01-02', pick: '7' });
  const chosen = ready({ expiresAt: '2026-12-29', pick: '3', touched: { expiresAt: true } });
  expect(moveRow(chosen, 'pantry', base)).toMatchObject({ location: 'pantry', expiresAt: '2026-12-29', pick: '3' });
  // Suggestions read again keep a moved row without the date meant for elsewhere, and a moved-back row with it.
  expect(prefill(moved, suggestion(), base)).toMatchObject({ location: 'pantry', expiresAt: '', pick: null });
  expect(prefill(moved, suggestion({ location: 'pantry' }), base)).toMatchObject({ location: 'pantry', expiresAt: '2027-01-02', pick: '7' });
  // No suggestion: the fridge with no date.
  expect(moveRow(prefill(blankRow(milk), undefined, base), 'freezer', base)).toMatchObject({ expiresAt: '', pick: null });
  expect(blankRow(milk).suggested).toEqual({ location: 'fridge', expiresAt: '' });
});

test('rowErrors checks name, quantity and date of checked rows only', () => {
  expect(rowErrors(ready())).toEqual({});
  expect(rowErrors(ready({ checked: false, name: '' }))).toEqual({});
  for (const quantity of ['0', '-1', '', 'abc']) expect(rowErrors(ready({ quantity })).quantity).toBe('數量要大於 0');
  expect(rowErrors(ready({ name: '  ' })).name).toBe('請輸入品名');
  for (const date of ['2027-02-30', '1999-12-31']) expect(rowErrors(ready({ expiresAt: date })).expiresAt).toMatch('日期無效');
  expect(rowErrors(ready({ expiresAt: '', badDate: true })).expiresAt).toMatch('日期無效');
  // A past date is fine (food bought earlier).
  expect(rowErrors(ready({ expiresAt: '2026-01-01' }))).toEqual({});
});

test('toConvertItems sends checked rows only, trimmed, with numbers, null for no date and the current version', () => {
  const rows = [ready({ name: ' 鮮奶 ', quantity: '2.5', unit: '瓶', category: 'weird' }), ready({ shoppingItemId: 'eggs', checked: false }),
    ready({ shoppingItemId: 'a', pick: 'none', expiresAt: '' }), ready({ shoppingItemId: 'b', expiresAt: '', pick: null })];
  expect(toConvertItems(rows)).toEqual([
    { shoppingItemId: 'milk', shoppingItemVersion: 3, name: '鮮奶', location: 'fridge', category: 'other', expiresAt: '2027-01-02', quantity: 2.5, unit: '瓶' },
    { shoppingItemId: 'a', shoppingItemVersion: 3, name: '鮮奶', location: 'fridge', category: 'dairy', expiresAt: null, quantity: 1, unit: '份' },
    { shoppingItemId: 'b', shoppingItemVersion: 3, name: '鮮奶', location: 'fridge', category: 'dairy', expiresAt: null, quantity: 1, unit: '份' },
  ]);
  expect(() => toConvertItems([ready(), ready()])).toThrow('duplicate');
  expect(() => toConvertItems([ready({ shoppingItemVersion: null })])).toThrow('version');
});

test('reconcile keeps every change, takes new versions and family renames, and removes deleted or unbought rows', () => {
  const rows = [ready({ quantity: '3', touched: { quantity: true }, conflict: true }), ready({ shoppingItemId: 'eggs', name: '我的蛋', touched: { name: true } }),
    ready({ shoppingItemId: 'gone', name: '' , originalName: '豆腐' }), ready({ shoppingItemId: 'todo', name: '蔥' })];
  const latest = [{ ...milk, name: '全脂鮮奶', version: 4 }, { ...eggs, name: '雞蛋', version: 2 }, { id: 'todo', name: '蔥', completed: false, version: 2 },
    { id: 'new', name: '新的', completed: true, version: 1 }];
  const result = reconcile(rows, latest, new Set(['gone']));
  expect(result.rows.map((row) => [row.shoppingItemId, row.name, row.shoppingItemVersion, row.quantity, row.conflict, row.flash])).toEqual([
    ['milk', '全脂鮮奶', 4, '3', false, true], ['eggs', '我的蛋', 2, '1', false, false]]);
  expect(result.removed).toEqual([{ id: 'gone', name: '豆腐', pending: true }, { id: 'todo', name: '蔥', pending: false }]);
  expect(result.changed).toBe(true);
  // Still without a version: still a conflict.
  expect(reconcile([ready()], [{ ...milk, version: undefined }], new Set()).rows[0]).toMatchObject({ conflict: true, shoppingItemVersion: null });
  expect(reconcile([ready()], [milk], new Set()).changed).toBe(false);
});

test('judgeRecheck leaves out items a later 200 already confirmed moved, while their batch keeps being tracked', () => {
  const a: Attempt = { attempt: 1, householdId: 'home', ids: ['milk', 'eggs'], names: ['鮮奶', '土雞蛋'], rechecked: true, confirmed: ['milk'] };
  const b: Attempt = { attempt: 2, householdId: 'home', ids: ['tofu'], names: ['豆腐'], rechecked: false, confirmed: [] };
  const tofu = { id: 'tofu', name: '豆腐', completed: true };
  expect(judgeRecheck([a, b], [eggs, tofu])).toEqual({ kind: 'present', gone: [] });
  expect(judgeRecheck([a, b], [eggs])).toEqual({ kind: 'partial', gone: ['豆腐'] });
  expect(judgeRecheck([a, b], [])).toEqual({ kind: 'gone', gone: ['土雞蛋', '豆腐'] });
  // The end rule is unchanged: the batch still ends only once all its items have left the list.
  expect(settlePending([a, b], [milk])).toEqual([{ ...a, rechecked: true }]);
});

test('judgeRecheck and settlePending go by the unanswered batches, not by what is checked now', () => {
  const a: Attempt = { attempt: 1, householdId: 'home', ids: ['milk', 'eggs'], names: ['鮮奶', '土雞蛋'], rechecked: false, confirmed: [] };
  const b: Attempt = { attempt: 2, householdId: 'home', ids: ['tofu'], names: ['豆腐'], rechecked: false, confirmed: [] };
  expect(judgeRecheck([a, b], [])).toEqual({ kind: 'gone', gone: ['鮮奶', '土雞蛋', '豆腐'] });
  expect(judgeRecheck([a, b], [milk, eggs, { id: 'tofu', name: '豆腐', completed: true }])).toEqual({ kind: 'present', gone: [] });
  expect(judgeRecheck([a, b], [milk])).toEqual({ kind: 'partial', gone: ['土雞蛋', '豆腐'] });
  // Set back to "to buy" by the family: on the list, but no longer bought, so reported like one that is gone.
  const todo = (item: typeof milk) => ({ ...item, completed: false });
  expect(judgeRecheck([a, b], [todo(milk), todo(eggs), { id: 'tofu', name: '豆腐', completed: false }])).toEqual({ kind: 'partial', gone: ['鮮奶', '土雞蛋', '豆腐'] });
  expect(judgeRecheck([a, b], [milk, todo(eggs)])).toEqual({ kind: 'partial', gone: ['土雞蛋', '豆腐'] });
  // Tracking still ends only once every id of a batch has left the list.
  expect(settlePending([a, b], [todo(milk), todo(eggs)])).toEqual([{ ...a, rechecked: true }]);
  expect(settlePending([a, b], [milk])).toEqual([{ ...a, rechecked: true }]);
  expect(settlePending([a, b], [])).toEqual([]);
  expect(withoutDeleted([a, b], new Set(['milk', 'eggs']))).toEqual([b]);
  // A batch only partly moved by a 200 is still tracked, but the moved item is no longer unsure.
  const partly = withoutDeleted([a, b], new Set(['milk']));
  expect(partly).toEqual([{ ...a, confirmed: ['milk'] }, b]);
  expect(withoutDeleted(partly, new Set(['milk']))).toEqual(partly);
  expect([...unsureIdsOf(partly)]).toEqual(['eggs', 'tofu']);
});

test('inventoryChange adds created food once, keeps the newer version and never puts back food deleted after the 200', () => {
  const token = { readSeq: 4, appliedSeq: 4 };
  const created = [food({ id: 'n1', version: 1 }), food({ id: 'n2', name: '鮮奶', version: 1 }), food({ id: 'dup', version: 2 })];
  const current = [food({ id: 'old' }), food({ id: 'dup', version: 1 }), food({ id: 'n2', version: 5, quantity: 9 })];
  const change = inventoryChange(created, token, 4);
  expect(change(current).map((item) => [item.id, item.version])).toEqual([['n1', 1], ['old', 1], ['dup', 2], ['n2', 5]]);
  // Applying twice changes nothing more.
  expect(change(change(current)).map((item) => item.id)).toEqual(['n1', 'old', 'dup', 'n2']);
  // A version that cannot be compared keeps what is there.
  expect(inventoryChange([food({ id: 'old', version: undefined, quantity: 7 })], token, 4)([food({ id: 'old', version: undefined })])[0].quantity).toBe(1);
  // A list read after the 200 is the truth: food missing from it was deleted meanwhile.
  expect(inventoryChange(created, { readSeq: 6, appliedSeq: 6 }, 4)([food({ id: 'old' })]).map((item) => item.id)).toEqual(['old']);
});

test('DR-01: inventoryChange only replaces with a strictly newer valid version; anything not comparable keeps the listed food and asks for a reread', () => {
  const token = { readSeq: 4, appliedSeq: 4 };
  const reread = vi.fn();
  // The listed row has no version, the response has one: the listed row stays (it may be newer), and a reread is asked.
  const kept = inventoryChange([food({ id: 'x', version: 1, quantity: 7 })], token, 4, reread)([food({ id: 'x', version: undefined, quantity: 3 })]);
  expect(kept).toEqual([food({ id: 'x', version: undefined, quantity: 3 })]);
  expect(reread).toHaveBeenCalledTimes(1);
  // The response has no version (or one that is not a number): the listed row stays too.
  reread.mockClear();
  expect(inventoryChange([food({ id: 'x', version: undefined, quantity: 7 })], token, 4, reread)([food({ id: 'x', version: 2, quantity: 3 })])[0].quantity).toBe(3);
  expect(inventoryChange([food({ id: 'x', version: NaN, quantity: 7 })], token, 4, reread)([food({ id: 'x', version: 2, quantity: 3 })])[0].quantity).toBe(3);
  expect(reread).toHaveBeenCalledTimes(2);
  // The same version keeps the listed row, and comparable versions ask for nothing.
  reread.mockClear();
  expect(inventoryChange([food({ id: 'x', version: 2, quantity: 7 })], token, 4, reread)([food({ id: 'x', version: 2, quantity: 3 })])[0].quantity).toBe(3);
  expect(inventoryChange([food({ id: 'x', version: 3, quantity: 7 })], token, 4, reread)([food({ id: 'x', version: 2, quantity: 3 })])[0].quantity).toBe(7);
  expect(reread).not.toHaveBeenCalled();
  // Without a callback the rule is the same.
  expect(inventoryChange([food({ id: 'x', version: 1 })], token, 4)([food({ id: 'x', version: undefined, quantity: 3 })])[0].quantity).toBe(3);
});

test('DR-01: inventoryChange lists every ID once, also when the current list (or the response) already holds it twice', () => {
  const token = { readSeq: 4, appliedSeq: 4 };
  const current = [food({ id: 'a', version: 1, quantity: 1 }), food({ id: 'b', version: 1 }), food({ id: 'a', version: 3, quantity: 3 }), food({ id: 'b', version: 1, quantity: 9 })];
  const created = [food({ id: 'n', version: 1 }), food({ id: 'n', version: 2, quantity: 5 }), food({ id: 'a', version: 2 })];
  const merged = inventoryChange(created, token, 4)(current);
  expect(merged.map((item) => [item.id, item.version, item.quantity])).toEqual([['n', 2, 5], ['a', 3, 3], ['b', 1, 1]]);
  // A list read after the 200 is not given back what it lacks, but its own duplicates still go.
  expect(inventoryChange(created, { readSeq: 6, appliedSeq: 6 }, 4)(current).map((item) => item.id)).toEqual(['a', 'b']);
});

test('small text helpers', () => {
  expect(summaryOf(ready({ quantity: '2', unit: '瓶', category: 'nope' }))).toBe('2 瓶 · 其他');
  expect(dateText(ready({ pick: 'none', expiresAt: '' }), base)).toBe('不設到期日');
  expect(dateText(ready({ expiresAt: '', pick: null }), base)).toBe('還沒設定到期日');
  expect(dateText(ready({ expiresAt: '2027-02-30' }), base)).toBe('還沒設定到期日');
  expect(dateText(ready(), base)).toMatch(/^1月2日（.），7 天後$/);
  expect(edited(ready())).toBe(false);
  expect(edited(ready({ checked: false }))).toBe(true);
  expect(edited(ready({ touched: { unit: true } }))).toBe(true);
  expect(shortList(['a', 'b', 'c', 'd', 'e', 'f'])).toEqual(['a', 'b', 'c', 'd', 'e', '…等 6 件']);
  expect(shortList(['a'])).toEqual(['a']);
  expect(quoted(['a', 'b'])).toBe('「a」「b」');
});
