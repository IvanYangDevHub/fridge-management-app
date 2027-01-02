import { expect, test } from 'vitest';
import { captureRow, manualRow, mergeSupplement, type CaptureRow } from './captureDraft';
import type { RecognizedItem } from './recognitionApi';

// Made-up items only (#99 §10).
const item = (name: string, quantity = 1): RecognizedItem => ({ name, quantity, unit: '份', location: 'fridge', category: 'other',
  expiresAt: '2027-01-03', quantityDefaulted: false, locationSource: 'suggested', suggestionSource: 'preset' });
const date = '2027-01-01';
const list = () => {
  const rows = ['牛肉漢堡', '蘋果派', '可樂（中）'].map((name, id) => captureRow(item(name), id, date, 'qr'));
  rows[2] = { ...rows[2], checked: false };
  return rows;
};
const names = (rows: CaptureRow[]) => rows.map(row => row.name);

test('建立的列記下來源與去空白的原名', () => {
  expect(captureRow(item(' 牛奶 '), 4, date, 'image')).toMatchObject({ id: 4, origin: 'image', initialName: '牛奶', name: ' 牛奶 ' });
});

test('手動新增的列沿用手動表單的預設值', () => {
  expect(manualRow(9)).toEqual({
    id: 9, origin: 'manual', initialName: '', name: '', quantity: '1', unit: '份', location: 'fridge', category: 'other',
    expiresAt: '', checked: true, suggested: { location: 'fridge', expiresAt: '' }, suggestedName: '', source: 'none',
    pick: null, badDate: false, touched: {}, updated: false, spoken: false, defaulted: false, editing: true,
  });
});

test.each([
  [['牛奶', '牛奶'], ['牛奶'], 1, 1],
  [['雞塊', '蘋果派', '雞塊'], ['雞塊'], 1, 2],
  [['可樂（中）'], [], 0, 1],
  [['牛奶', '牛奶 '], ['牛奶'], 1, 1],
  [['牛奶', '鮮奶'], ['牛奶', '鮮奶'], 2, 0],
  [['Milk', 'milk', 'ｍｉｌｋ'], ['Milk', 'milk', 'ｍｉｌｋ'], 3, 0],
])('合併 %j：只比對完全相同的品名，含已刪除列與同一次回應', (incoming, added, count, skipped) => {
  const rows = list();
  const merged = mergeSupplement(rows, incoming.map((name, index) => item(name, index + 1)), date, 10);
  expect(names(merged.rows)).toEqual([...names(rows), ...added]);
  expect(merged.rows.slice(0, 3)).toEqual(rows);
  expect(merged).toMatchObject({ added: count, skipped });
  if (!count) expect(merged.rows).toBe(rows);
  expect(merged.rows.slice(3).map(row => [row.id, row.origin])).toEqual(added.map((_, index) => [10 + index, 'ai']));
});

test('同名保留先出現的數量，改名前的原名也不再加入', () => {
  const rows = list();
  rows[0] = { ...rows[0], name: '漢堡', quantity: '3' };
  const merged = mergeSupplement(rows, [item('牛奶', 1), item('牛奶', 2), item('牛肉漢堡'), item('漢堡')], date, 3);
  expect(names(merged.rows)).toEqual(['漢堡', '蘋果派', '可樂（中）', '牛奶']);
  expect(merged.rows[3].quantity).toBe('1');
  expect(merged.rows[0].quantity).toBe('3');
  expect(merged).toMatchObject({ added: 1, skipped: 3 });
});
