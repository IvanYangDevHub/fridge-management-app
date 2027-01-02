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

/** The fixed 77-byte header of a left code (made-up invoice number and IDs). */
const HEADER = 'AB12345678' + '1151231' + '1234' + '0000000A' + '0000000B' + '00000000' + '12345678' + 'abcdefghijklmnopqrstuv==';
const head = (recorded: number | string, total: number | string) => `${HEADER}:**********:${recorded}:${total}:`;
const left = (recorded: number, total: number, encoding: string, items: Uint8Array) =>
  join(ascii(`${head(recorded, total)}${encoding}:`), items);
const right = (items: Uint8Array) => join(ascii('**'), items);
const item = (name: string, quantity = 1) => ({ name, quantity, unit: '份' });
const ok = (...items: ReturnType<typeof item>[]) => ({ status: 'ok', items });
const unreadable = (seen: boolean) => ({ status: 'unreadable', seen });

test('the header is exactly 77 bytes', () => expect(HEADER).toHaveLength(77));

test('a left code holding every item is enough on its own (UTF-8)', () => {
  expect(parseInvoiceQr([left(2, 2, '1', utf8('鮮奶:1:65:香蕉:2:30'))])).toEqual(ok(item('鮮奶'), item('香蕉', 2)));
});

test('a complete one-item invoice (recorded 1 of 1) is ok', () => {
  expect(parseInvoiceQr([left(1, 1, '1', utf8('測試洗手乳:1:120'))])).toEqual(ok(item('測試洗手乳')));
});

test('left and right codes are joined in either order, with a UTF-8 character split across them', () => {
  const text = utf8('鮮奶:1:65:香蕉:2:30');
  const cut = 2; // inside the three bytes of 鮮
  const codes = [right(text.slice(cut)), left(2, 2, '1', text.slice(0, cut))];
  expect(parseInvoiceQr(codes)).toEqual(ok(item('鮮奶'), item('香蕉', 2)));
});

test('Big5 items split in the middle of a two-byte character decode after joining', () => {
  const text = big5('牛奶:1:50:香蕉:3:40');
  expect(parseInvoiceQr([left(2, 2, '0', text.slice(0, 1)), right(text.slice(1))]))
    .toEqual(ok(item('牛奶'), item('香蕉', 3)));
});

test('Base64 items are joined, decoded and read as UTF-8', () => {
  const encoded = ascii(btoa(String.fromCharCode(...utf8('鮮奶:1.5:65'))));
  expect(parseInvoiceQr([left(1, 1, '2', encoded.slice(0, 5)), right(encoded.slice(5))])).toEqual(ok(item('鮮奶', 1.5)));
});

test.each([
  ['the left code ends on a colon and the right code does not start with one', '測試氣泡水:1:39:', '測試鮮牛乳:1:45'],
  ['the left code ends without a colon and the right code starts with one', '測試氣泡水:1:39', ':測試鮮牛乳:1:45'],
  ['both sides carry the colon between them', '測試氣泡水:1:39:', ':測試鮮牛乳:1:45'],
])('a right code continues the items when %s', (_, leftItems, rightItems) => {
  expect(parseInvoiceQr([left(2, 2, '1', utf8(leftItems)), right(utf8(rightItems))]))
    .toEqual(ok(item('測試氣泡水'), item('測試鮮牛乳')));
});

test('a right code starting with a colon continues a left code with no items of its own', () => {
  expect(parseInvoiceQr([left(1, 1, '1', new Uint8Array()), right(utf8(':測試鮮牛乳:1:45'))])).toEqual(ok(item('測試鮮牛乳')));
});

test('a left code ending inside a price does not take a colon that the right code does not have', () => {
  expect(parseInvoiceQr([left(2, 2, '1', utf8('測試氣泡水:1:39')), right(utf8('測試鮮牛乳:1:45'))])).toEqual(unreadable(true));
});

test('unrelated QR codes are ignored and identical reads are counted once', () => {
  const code = left(1, 1, '1', utf8('鮮奶:1:65'));
  expect(parseInvoiceQr([ascii('https://example.com'), new Uint8Array(), code, code.slice()])).toEqual(ok(item('鮮奶')));
});

test('extra notes after the recorded items are ignored and names are trimmed', () => {
  expect(parseInvoiceQr([left(1, 1, '1', utf8(' 鮮奶 :1:65:備註:會員'))])).toEqual(ok(item('鮮奶')));
});

test('discount lines (negative price or non-positive quantity) are left out, but not by name', () => {
  const items = utf8('鮮奶:1:65:折扣:1:-10:退貨:-1:30:贈品:0:0:優惠組合:1:0:購物袋:1:2');
  expect(parseInvoiceQr([left(6, 6, '1', items)])).toEqual(ok(item('鮮奶'), item('優惠組合'), item('購物袋')));
});

test('a complete invoice that lost lines only to exclusions is still ok, not partial', () => {
  expect(parseInvoiceQr([left(2, 2, '1', utf8('外送訂單:0:0:牛肉漢堡:1:89'))])).toEqual(ok(item('牛肉漢堡')));
});

test('an invoice with only discount lines has no items', () => {
  expect(parseInvoiceQr([left(1, 1, '1', utf8('折價:1:-5'))])).toEqual(unreadable(true));
});

// A convenience-store invoice: the total count is 0 and the first name follows the encoding without a colon.
test('a total count of 0 means the recorded items are the whole invoice', () => {
  expect(parseInvoiceQr([left(2, 0, '1', utf8('測試氣泡水ｌｉｇｈ:1:39:測試鮮牛乳:1:45'))]))
    .toEqual(ok(item('測試氣泡水ｌｉｇｈ'), item('測試鮮牛乳')));
});

test('a missing colon after the encoding is put back when the fields are clear', () => {
  const code = join(ascii(`${head(2, 0)}1`), utf8('測試氣泡水ｌｉｇｈ:1:39'));
  expect(parseInvoiceQr([code, right(utf8(':測試鮮牛乳:1:45'))])).toEqual(ok(item('測試氣泡水ｌｉｇｈ'), item('測試鮮牛乳')));
  const big5Code = join(ascii(`${head(1, 1)}0`), big5('牛奶:1:50'));
  expect(parseInvoiceQr([big5Code])).toEqual(ok(item('牛奶')));
});

test.each([
  ['the byte after the encoding is a digit', `${head(2, 0)}10:1:39`],
  ['the byte after the encoding is a control character', `${head(1, 1)}1\u0007A:1:39`],
  ['the encoding is not 0, 1 or 2', `${head(1, 1)}3A:1:39`],
  ['the encoding is the last byte', `${head(1, 1)}1`],
  ['the items do not split into the recorded triples', `${head(2, 0)}1A:1:39`],
])('a missing colon after the encoding is not guessed when %s', (_, code) => {
  expect(parseInvoiceQr([ascii(code)])).toEqual(unreadable(true));
});

// Some sellers pad the last code with spaces after the last price (#99).
test('a convenience-store invoice whose right code ends in padding spaces reads both items', () => {
  const code = join(ascii(`${head(2, 0)}1`), utf8('測試氣泡水ｌｉｇｈ:1:39'));
  expect(parseInvoiceQr([code, right(utf8(':測試鮮牛乳:1:45' + ' '.repeat(40)))]))
    .toEqual(ok(item('測試氣泡水ｌｉｇｈ'), item('測試鮮牛乳')));
});

test('padding spaces after the last price are dropped for a lone left code and for Big5 split across codes', () => {
  expect(parseInvoiceQr([left(1, 1, '1', utf8('鮮奶:1:65   '))])).toEqual(ok(item('鮮奶')));
  const text = big5('牛奶:1:50:香蕉:3:40');
  expect(parseInvoiceQr([left(2, 2, '0', text.slice(0, 1)), right(join(text.slice(1), ascii('    ')))]))
    .toEqual(ok(item('牛奶'), item('香蕉', 3)));
});

test('padding spaces after Base64 text are dropped before decoding', () => {
  const encoded = ascii(btoa(String.fromCharCode(...utf8('鮮奶:1.5:65'))));
  expect(parseInvoiceQr([left(1, 1, '2', encoded.slice(0, 5)), right(join(encoded.slice(5), ascii('   ')))]))
    .toEqual(ok(item('鮮奶', 1.5)));
});

test('spaces at the end of a left code that a right code continues are part of the items', () => {
  expect(parseInvoiceQr([left(2, 2, '1', utf8('鮮奶:1:65:測試  ')), right(utf8('香蕉:2:30  '))]))
    .toEqual(ok(item('鮮奶'), item('測試  香蕉', 2)));
});

test.each([
  ['a padded last price is not a number', [left(1, 1, '1', utf8('鮮奶:1:6x   '))]],
  ['a padded Base64 text is broken', [left(1, 1, '2', ascii('abc   '))]],
  ['an earlier price carries a space', [left(2, 2, '1', utf8('鮮奶:1:65 :香蕉:2:30   '))]],
  ['a left code ends on a space inside a price that the right code continues', [left(1, 1, '1', utf8('鮮奶:1:6 ')), right(utf8('5   '))]],
  ['the items are only padding', [left(1, 1, '1', ascii('     '))]],
])('padding is only dropped at the very end, so the invoice is unreadable when %s', (_, codes) => {
  expect(parseInvoiceQr(codes)).toEqual(unreadable(true));
});

// A fast-food invoice: 7 of 12 lines recorded, the first a zero-quantity delivery line.
const FAST_FOOD = '外送訂單:0:0:牛肉漢堡:1:89:薯條:1:45:可樂:2:30:雞塊:1:60:蘋果派:1:35:玉米湯:1:40';

test('an invoice recording fewer lines than its total is partial, keeping every readable item', () => {
  expect(parseInvoiceQr([left(7, 12, '1', utf8(FAST_FOOD))])).toEqual({
    status: 'partial',
    items: [item('牛肉漢堡'), item('薯條'), item('可樂', 2), item('雞塊'), item('蘋果派'), item('玉米湯')],
    recorded: 7,
    total: 12,
    excluded: 1,
  });
});

test('a partial invoice with nothing left after exclusions is unreadable', () => {
  expect(parseInvoiceQr([left(2, 5, '1', utf8('外送訂單:0:0:折價:1:-5'))])).toEqual(unreadable(true));
});

test('only a right code (the left code could not be read) is unreadable but seen', () => {
  expect(parseInvoiceQr([right(utf8('測試紅茶:1:30')), ascii('https://example.com')])).toEqual(unreadable(true));
});

test.each([
  ['nothing was read', []],
  ['only unrelated codes were read', [ascii('https://example.com'), new Uint8Array(), ascii('*')]],
])('no invoice code is seen when %s', (_, codes) => {
  expect(parseInvoiceQr(codes)).toEqual(unreadable(false));
});

test.each([
  ['the right code is missing', [left(2, 2, '1', utf8('鮮奶:1:65:'))]],
  ['more lines are recorded than the invoice has', [left(2, 1, '1', utf8('鮮奶:1:65:香蕉:2:30'))]],
  ['there are no items', [left(0, 0, '1', new Uint8Array())]],
  ['the count is not a number', [left(1, 1, '1', utf8('鮮奶:1:65')).map((b, i) => (i === 89 ? 0x78 : b))]],
  ['the total count is not a number', [ascii(`${head(1, 'x')}1:鮮奶:1:65`)]],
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
  ['a later line of a partial invoice is broken', [left(2, 5, '1', utf8('鮮奶:1:65:香蕉:x:30'))]],
  ['two different left codes were read', [left(1, 1, '1', utf8('鮮奶:1:65')), left(1, 1, '1', utf8('香蕉:1:30'))]],
  ['two different right codes were read', [left(1, 1, '1', utf8('鮮')), right(utf8('奶:1:65')), right(utf8('x:1:65'))]],
  ['the self-use area is not followed by a colon', [ascii(`${HEADER}:***********1:1:1:鮮奶:1:65`)]],
])('an invoice code is seen but unreadable when %s', (_, codes) => {
  expect(parseInvoiceQr(codes)).toEqual(unreadable(true));
});

test.each([
  ['the header is not ASCII', [join(Uint8Array.of(0xff), left(1, 1, '1', utf8('鮮奶:1:65')).slice(1))]],
  ['the header has a wrong field', [join(ascii('12'), left(1, 1, '1', utf8('鮮奶:1:65')).slice(2))]],
])('a code is not an invoice code when %s', (_, codes) => {
  expect(parseInvoiceQr(codes)).toEqual(unreadable(false));
});
