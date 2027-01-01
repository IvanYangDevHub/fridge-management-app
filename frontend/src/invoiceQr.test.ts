import { expect, test } from 'vitest';
import { parseInvoiceQr } from './invoiceQr';

const ascii = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
const utf8 = (text: string) => new TextEncoder().encode(text);
const join = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};
/** Big5 bytes for the few characters these tests use. */
const big5Table: Record<string, number[]> = { 牛: [0xa4, 0xfb], 奶: [0xa5, 0xa4], 香: [0xad, 0xbb], 蕉: [0xbf, 0xbc] };
const big5 = (text: string) => Uint8Array.from([...text].flatMap((char) => big5Table[char] ?? [char.charCodeAt(0)]));

/** The fixed 77-byte header of a left code. */
const HEADER = 'AB12345678' + '1151231' + '1234' + '0000000A' + '0000000B' + '00000000' + '12345678' + 'abcdefghijklmnopqrstuv==';
const left = (recorded: number, total: number, encoding: string, items: Uint8Array) =>
  join(ascii(`${HEADER}:**********:${recorded}:${total}:${encoding}:`), items);
const right = (items: Uint8Array) => join(ascii('**'), items);

test('the header is exactly 77 bytes', () => expect(HEADER).toHaveLength(77));

test('a left code holding every item is enough on its own (UTF-8)', () => {
  expect(parseInvoiceQr([left(2, 2, '1', utf8('鮮奶:1:65:香蕉:2:30'))])).toEqual([
    { name: '鮮奶', quantity: 1, unit: '份' },
    { name: '香蕉', quantity: 2, unit: '份' },
  ]);
});

test('left and right codes are joined in either order, with a UTF-8 character split across them', () => {
  const text = utf8('鮮奶:1:65:香蕉:2:30');
  const cut = 2; // inside the three bytes of 鮮
  const codes = [right(text.slice(cut)), left(2, 2, '1', text.slice(0, cut))];
  expect(parseInvoiceQr(codes)).toEqual([
    { name: '鮮奶', quantity: 1, unit: '份' },
    { name: '香蕉', quantity: 2, unit: '份' },
  ]);
});

test('Big5 items split in the middle of a two-byte character decode after joining', () => {
  const text = big5('牛奶:1:50:香蕉:3:40');
  expect(parseInvoiceQr([left(2, 2, '0', text.slice(0, 1)), right(text.slice(1))])).toEqual([
    { name: '牛奶', quantity: 1, unit: '份' },
    { name: '香蕉', quantity: 3, unit: '份' },
  ]);
});

test('Base64 items are joined, decoded and read as UTF-8', () => {
  const encoded = ascii(btoa(String.fromCharCode(...utf8('鮮奶:1.5:65'))));
  expect(parseInvoiceQr([left(1, 1, '2', encoded.slice(0, 5)), right(encoded.slice(5))])).toEqual([
    { name: '鮮奶', quantity: 1.5, unit: '份' },
  ]);
});

test('unrelated QR codes are ignored and identical reads are counted once', () => {
  const code = left(1, 1, '1', utf8('鮮奶:1:65'));
  expect(parseInvoiceQr([ascii('https://example.com'), new Uint8Array(), code, code.slice()])).toEqual([
    { name: '鮮奶', quantity: 1, unit: '份' },
  ]);
});

test('extra notes after the recorded items are ignored and names are trimmed', () => {
  expect(parseInvoiceQr([left(1, 1, '1', utf8(' 鮮奶 :1:65:備註:會員'))])).toEqual([
    { name: '鮮奶', quantity: 1, unit: '份' },
  ]);
});

test('discount lines (negative price or non-positive quantity) are left out, but not by name', () => {
  const items = utf8('鮮奶:1:65:折扣:1:-10:退貨:-1:30:贈品:0:0:優惠組合:1:0:購物袋:1:2');
  expect(parseInvoiceQr([left(6, 6, '1', items)])).toEqual([
    { name: '鮮奶', quantity: 1, unit: '份' },
    { name: '優惠組合', quantity: 1, unit: '份' },
    { name: '購物袋', quantity: 1, unit: '份' },
  ]);
});

test('an invoice with only discount lines has no items', () => {
  expect(parseInvoiceQr([left(1, 1, '1', utf8('折價:1:-5'))])).toBeNull();
});

test.each([
  ['the right code is missing', [left(2, 2, '1', utf8('鮮奶:1:65:'))]],
  ['the recorded count differs from the total count', [left(1, 2, '1', utf8('鮮奶:1:65'))]],
  ['there are no items', [left(0, 0, '1', new Uint8Array())]],
  ['the count is not a number', [left(1, 1, '1', utf8('鮮奶:1:65')).map((b, i) => (i === 89 ? 0x78 : b))]],
  ['the total count is not a number', [ascii(`${HEADER}:**********:1:x:1:鮮奶:1:65`)]],
  ['the encoding is for cross-border sellers', [left(1, 1, '3', utf8('鮮奶:1:65'))]],
  ['the encoding field is missing', [ascii(`${HEADER}:**********:1:1`)]],
  ['the UTF-8 bytes are broken', [left(1, 1, '1', Uint8Array.of(0xe9, 0xae, 0x3a, 0x31, 0x3a, 0x31))]],
  ['the Big5 bytes are broken', [left(1, 1, '0', Uint8Array.of(0xa4, 0x3a, 0x31, 0x3a, 0x31, 0x80))]],
  ['the Base64 text is broken', [left(1, 1, '2', ascii('@@@@'))]],
  ['the Base64 length is wrong', [left(1, 1, '2', ascii('abc'))]],
  ['a name is blank', [left(1, 1, '1', utf8(' :1:65'))]],
  ['a name holds control characters', [left(1, 1, '1', utf8('牛\u0007奶:1:65'))]],
  ['a quantity is not a number', [left(1, 1, '1', utf8('鮮奶:一:65'))]],
  ['a price is not a number', [left(1, 1, '1', utf8('鮮奶:1:abc'))]],
  ['only a right code was read', [right(utf8('鮮奶:1:65'))]],
  ['two different left codes were read', [left(1, 1, '1', utf8('鮮奶:1:65')), left(1, 1, '1', utf8('香蕉:1:30'))]],
  ['two different right codes were read', [left(1, 1, '1', utf8('鮮')), right(utf8('奶:1:65')), right(utf8('x:1:65'))]],
  ['the header is not ASCII', [join(Uint8Array.of(0xff), left(1, 1, '1', utf8('鮮奶:1:65')).slice(1))]],
  ['the header has a wrong field', [ascii('12' + left(1, 1, '1', utf8('鮮奶:1:65')).slice(2).reduce((s, b) => s + String.fromCharCode(b), ''))]],
  ['the self-use area is not followed by a colon', [ascii(`${HEADER}:***********1:1:1:鮮奶:1:65`)]],
  ['nothing was read', []],
])('returns null when %s', (_, codes) => {
  expect(parseInvoiceQr(codes)).toBeNull();
});
