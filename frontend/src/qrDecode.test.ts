import { expect, test, vi } from 'vitest';
import { _BYTES, _ECC_BLOCKS, _rsCached, _tests, _WORDS_PER_BLOCK, encodeQR } from 'qr';
import { readInvoiceQr, type QrDecodeModule } from './qrDecode';

const HEADER = 'AB12345678' + '1151231' + '1234' + '0000000A' + '0000000B' + '00000000' + '12345678' + 'abcdefghijklmnopqrstuv==';
const LEFT = `${HEADER}:**********:2:2:1:鮮奶:1:65:香`;
const RIGHT = '**蕉:2:30';

/** Draws QR codes side by side on a white RGBA canvas, 3 pixels a module. */
function draw(...codes: (string | boolean[][])[]) {
  const grids = codes.map((code) => (typeof code === 'string' ? encodeQR(code, 'raw', { border: 4 }) : code));
  const scale = 3;
  const height = Math.max(...grids.map((grid) => grid.length)) * scale;
  const width = grids.reduce((sum, grid) => sum + grid.length, 0) * scale;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  let left = 0;
  for (const grid of grids) {
    grid.forEach((row, y) => row.forEach((dark, x) => {
      if (!dark) return;
      for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
        const at = ((y * scale + dy) * width + left + x * scale + dx) * 4;
        data[at] = data[at + 1] = data[at + 2] = 0;
      }
    }));
    left += grid.length * scale;
  }
  return { width, height, data };
}

type Segment = ['numeric' | 'alphanumeric', string] | ['byte' | 'kanji', Uint8Array];
const ALPHANUMERIC = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

/**
 * A QR code (low error correction, version 10–26) holding the given segments as they are, including kanji segments
 * (ISO/IEC 18004 mode 8) that `encodeQR` never writes: each kanji pair is two bytes in Shift_JIS ranges, packed in 13
 * bits. Built from the `qr` package's own tables, parity and symbol drawing.
 */
function segmentedCode(segments: Segment[]) {
  const bits: number[] = [];
  const push = (value: number, length: number) => {
    for (let bit = length - 1; bit >= 0; bit--) bits.push((value >> bit) & 1);
  };
  for (const [mode, data] of segments) {
    if (mode === 'numeric') {
      push(1, 4); push(data.length, 12);
      for (let at = 0; at < data.length; at += 3) push(Number(data.slice(at, at + 3)), Math.min(3, data.length - at) * 3 + 1);
    } else if (mode === 'alphanumeric') {
      push(2, 4); push(data.length, 11);
      for (let at = 0; at + 1 < data.length; at += 2) {
        push(ALPHANUMERIC.indexOf(data[at]) * 45 + ALPHANUMERIC.indexOf(data[at + 1]), 11);
      }
      if (data.length % 2) push(ALPHANUMERIC.indexOf(data[data.length - 1]), 6);
    } else if (mode === 'byte') {
      push(4, 4); push(data.length, 16);
      for (const byte of data) push(byte, 8);
    } else {
      const pairs = data as Uint8Array;
      push(8, 4); push(pairs.length / 2, 10);
      for (let at = 0; at < pairs.length; at += 2) {
        const pair = ((pairs[at] << 8) | pairs[at + 1]) - (pairs[at] < 0xe0 ? 0x8140 : 0xc140);
        push((pair >> 8) * 0xc0 + (pair & 0xff), 13);
      }
    }
  }
  let version = 10;
  const capacity = (ver: number) => _BYTES[ver - 1] - _WORDS_PER_BLOCK.low[ver - 1] * _ECC_BLOCKS.low[ver - 1];
  while (capacity(version) * 8 < bits.length + 4) version++;
  push(0, 4);
  while (bits.length % 8) bits.push(0);
  const data: number[] = [];
  for (let at = 0; at < bits.length; at += 8) data.push(parseInt(bits.slice(at, at + 8).join(''), 2));
  for (let pad = 0; data.length < capacity(version); pad ^= 1) data.push(pad ? 0x11 : 0xec);

  const words = _WORDS_PER_BLOCK.low[version - 1];
  const blockCount = _ECC_BLOCKS.low[version - 1];
  const blockLength = Math.floor(_BYTES[version - 1] / blockCount) - words;
  const shortBlocks = blockCount - (_BYTES[version - 1] % blockCount);
  const rs = _rsCached(words);
  const blocks: Uint8Array[] = [];
  for (let block = 0, at = 0; block < blockCount; block++) {
    const length = blockLength + (block < shortBlocks ? 0 : 1);
    blocks.push(Uint8Array.from(data.slice(at, at + length)));
    at += length;
  }
  const parity = blocks.map((block) => _tests.rsEcc(block, rs.gen, rs.mul32));
  const codewords: number[] = [];
  for (let at = 0; at <= blockLength; at++) for (const block of blocks) if (at < block.length) codewords.push(block[at]);
  for (let at = 0; at < words; at++) for (const block of parity) codewords.push(block[at]);

  const symbol = _tests.drawSymbol(version, 'low', Uint8Array.from(codewords), undefined);
  const border = 4;
  const size = symbol.size + 2 * border;
  return Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => {
    const [mx, my] = [x - border, y - border];
    return mx >= 0 && my >= 0 && mx < symbol.size && my < symbol.size && _tests.matGet(symbol, mx, my) === 1;
  }));
}

const shiftJis = new TextDecoder('shift_jis');
const isKanjiPair = (lead: number, trail: number) =>
  ((lead >= 0x81 && lead <= 0x9f) || (lead >= 0xe0 && lead <= 0xeb)) && trail >= 0x40 && trail <= 0xfc && trail !== 0x7f &&
  !shiftJis.decode(Uint8Array.of(lead, trail)).includes('\ufffd');

/** Splits item bytes the way some sellers' printers do: every pair that fits a kanji segment goes into one. */
function kanjiSegments(bytes: Uint8Array): Segment[] {
  const segments: Segment[] = [];
  const add = (mode: 'byte' | 'kanji', data: number[]) => {
    const last = segments[segments.length - 1];
    if (last?.[0] === mode) segments[segments.length - 1] = [mode, Uint8Array.from([...last[1] as Uint8Array, ...data])];
    else segments.push([mode, Uint8Array.from(data)]);
  };
  for (let at = 0; at < bytes.length;) {
    if (at + 1 < bytes.length && isKanjiPair(bytes[at], bytes[at + 1])) { add('kanji', [bytes[at], bytes[at + 1]]); at += 2; }
    else add('byte', [bytes[at++]]);
  }
  return segments;
}

const box = { x: 0, y: 0, width: 2, height: 2 };
const image = () => ({ width: 4, height: 4, data: new Uint8ClampedArray(64).fill(128) });

const utf8 = (text: string) => new TextEncoder().encode(text);
const ascii = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
const join = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((part) => [...part]));
const unreadable = (seen: boolean) => ({ status: 'unreadable', seen });

/**
 * A decoder that hands back `codes` one by one as `qr/decode.js` would: byte segments through `textDecoder`, numeric,
 * alphanumeric and kanji segments (Shift_JIS) straight into the string.
 */
function decoderOf(...codes: Segment[][]) {
  const decodeQR = vi.fn<QrDecodeModule['decodeQR']>((_, opts) => {
    const code = codes.shift();
    if (!code) throw new Error('no more codes');
    opts!.pointsOnDetect!({ boundingBox: box } as never, 'x');
    return code.map(([mode, data]) => (mode === 'byte' ? opts!.textDecoder!(data, 26)
      : mode === 'kanji' ? shiftJis.decode(data) : data)).join('');
  });
  return async () => ({ decodeQR });
}

test('reads both codes of a real invoice with the qr package, in either position', async () => {
  const picture = draw(RIGHT, LEFT);
  const original = picture.data.slice();
  const items = [{ name: '鮮奶', quantity: 1, unit: '份' }, { name: '香蕉', quantity: 2, unit: '份' }];
  expect(await readInvoiceQr(picture)).toEqual({ status: 'ok', items });
  // The photo's own pixels are never painted over.
  expect(picture.data).toEqual(original);
});

// A convenience-store invoice: UTF-8 name bytes partly in kanji segments, a total count of 0, and no colon between
// the encoding and the first name.
test('item bytes in kanji segments are turned back into their UTF-8 bytes (real codes, qr package)', async () => {
  const name = utf8('測試氣泡水ｌｉｇｈ');
  const left: Segment[] = [
    ['alphanumeric', 'AB12345678'], ['numeric', '1151231123400000'],
    ['byte', ascii(`${HEADER.slice(26)}:**********:2:0:1`)], ...kanjiSegments(name), ['alphanumeric', ':1:39:'],
  ];
  const right: Segment[] = [['byte', ascii('**')], ...kanjiSegments(utf8('測試鮮牛乳')), ['alphanumeric', ':1:45']];
  expect(left.some(([mode]) => mode === 'kanji')).toBe(true);
  expect(right.some(([mode]) => mode === 'kanji')).toBe(true);
  expect(await readInvoiceQr(draw(segmentedCode(right), segmentedCode(left)))).toEqual({
    status: 'ok',
    items: [{ name: '測試氣泡水ｌｉｇｈ', quantity: 1, unit: '份' }, { name: '測試鮮牛乳', quantity: 1, unit: '份' }],
  });
});

// The same convenience-store format as on the test phone (#99): the right code ends in padding spaces after the
// last price.
test('a convenience-store invoice with kanji segments and padding after the last price reads both items (real codes)', async () => {
  const left: Segment[] = [
    ['alphanumeric', 'AB12345678'], ['numeric', '1151231123400000'],
    ['byte', ascii(`${HEADER.slice(26)}:**********:2:0:1`)], ...kanjiSegments(utf8('測試氣泡水ｌｉｇｈ')),
    ['alphanumeric', ':1:39'],
  ];
  const right: Segment[] = [
    ['byte', ascii('**')], ['alphanumeric', ':'], ...kanjiSegments(utf8('測試鮮牛乳')),
    ['alphanumeric', `:1:45${' '.repeat(60)}`],
  ];
  expect(right.some(([mode]) => mode === 'kanji')).toBe(true);
  expect(await readInvoiceQr(draw(segmentedCode(left), segmentedCode(right)))).toEqual({
    status: 'ok',
    items: [{ name: '測試氣泡水ｌｉｇｈ', quantity: 1, unit: '份' }, { name: '測試鮮牛乳', quantity: 1, unit: '份' }],
  });
});

test('Big5 item bytes in a kanji segment are turned back too (real code, qr package)', async () => {
  const big5Name = Uint8Array.of(0xb3, 0x4a, 0xe3, 0x5f); // 蛋粿
  const left: Segment[] = [['byte', ascii(`${HEADER}:**********:1:1:0:`)], ...kanjiSegments(big5Name), ['byte', ascii(':1:30')]];
  expect(left.map(([mode]) => mode)).toEqual(['byte', 'byte', 'kanji', 'byte']);
  expect(await readInvoiceQr(draw(segmentedCode(left))))
    .toEqual({ status: 'ok', items: [{ name: '蛋粿', quantity: 1, unit: '份' }] });
});

test('kanji that fall in the Latin-1 range (like °) are Shift_JIS pairs, not single bytes', async () => {
  // 0xE4 0x81 0x8B is 䁋 in UTF-8; its last two bytes were packed as the kanji pair for °.
  const code: Segment[] = [
    ['byte', join(ascii(`${HEADER}:**********:1:1:1:`), utf8('測試'), Uint8Array.of(0xe4))],
    ['kanji', Uint8Array.of(0x81, 0x8b)], ['alphanumeric', ':1:50'],
  ];
  expect(shiftJis.decode(code[1][1] as Uint8Array)).toBe('°');
  expect(await readInvoiceQr(image(), decoderOf(code)))
    .toEqual({ status: 'ok', items: [{ name: '測試䁋', quantity: 1, unit: '份' }] });
});

test('a fast-food invoice recording 7 of 12 lines is partial', async () => {
  const items = '外送訂單:0:0:牛肉漢堡:1:89:薯條:1:45:可樂:2:30:雞塊:1:60:蘋果派:1:35:玉米湯:1:40';
  const left = `${HEADER}:**********:7:12:1:${items}`;
  expect(await readInvoiceQr(draw(left))).toEqual({
    status: 'partial',
    items: ['牛肉漢堡', '薯條', '可樂', '雞塊', '蘋果派', '玉米湯']
      .map((name) => ({ name, quantity: name === '可樂' ? 2 : 1, unit: '份' })),
    recorded: 7,
    total: 12,
    excluded: 1,
  });
});

test('a photo showing only the right code of an invoice is unreadable but seen', async () => {
  expect(await readInvoiceQr(draw(RIGHT))).toEqual(unreadable(true));
});

test('a photo without QR codes is unreadable and no invoice code was seen', async () => {
  expect(await readInvoiceQr({ width: 40, height: 40, data: new Uint8ClampedArray(6400).fill(255) }))
    .toEqual(unreadable(false));
});

test('a module that cannot load is told apart from an unreadable photo', async () => {
  const error = new Error('chunk failed');
  expect(await readInvoiceQr(image(), () => Promise.reject(error))).toEqual({ status: 'loader_failed', error });
});

test('byte segments reach the parser as raw bytes, and each found code is painted white with a margin', async () => {
  const seen: Uint8ClampedArray[] = [];
  const decodeQR = vi.fn<QrDecodeModule['decodeQR']>((picture, opts) => {
    seen.push(picture.data.slice() as Uint8ClampedArray);
    if (decodeQR.mock.calls.length === 1) {
      opts!.pointsOnDetect!({ boundingBox: box } as never, 'x');
      return opts!.textDecoder!(Uint8Array.of(0xe9, 0xae, 0xae), 26);
    }
    throw new Error('no more codes');
  });
  expect(await readInvoiceQr(image(), async () => ({ decodeQR }))).toEqual(unreadable(false));
  expect(decodeQR).toHaveBeenCalledTimes(2);
  // A 2x2 box with a margin of one pixel on each side covers the top-left 3x3 of the 4x4 image.
  const painted = Array.from({ length: 16 }, (_, pixel) => seen[1][pixel * 4]);
  expect(painted).toEqual([255, 255, 255, 128, 255, 255, 255, 128, 255, 255, 255, 128, 128, 128, 128, 128]);
});

test('byte segments decoded more than once within one read keep their own bytes', async () => {
  const decodeQR = vi.fn<QrDecodeModule['decodeQR']>((_, opts) => {
    if (decodeQR.mock.calls.length > 1) throw new Error('no more codes');
    opts!.textDecoder!(ascii('https://example.com'), 26); // an abandoned candidate
    return opts!.textDecoder!(ascii(`${HEADER}:**********:1:1:1:`), 26) + opts!.textDecoder!(utf8('鮮奶:1:65'), 26);
  });
  expect(await readInvoiceQr(image(), async () => ({ decodeQR })))
    .toEqual({ status: 'ok', items: [{ name: '鮮奶', quantity: 1, unit: '份' }] });
});

test('stops when a code is found without a position, so the same code is not read again', async () => {
  const decodeQR = vi.fn(() => 'https://example.com');
  expect(await readInvoiceQr(image(), async () => ({ decodeQR }))).toEqual(unreadable(false));
  expect(decodeQR).toHaveBeenCalledTimes(1);
});

test('rejects two invoices even when the first pair is complete', async () => {
  const codes = [LEFT, RIGHT, LEFT.replace('AB12345678', 'CD87654321'), RIGHT.replace('30', '40')];
  const decodeQR = vi.fn<QrDecodeModule['decodeQR']>((_, opts) => {
    opts!.pointsOnDetect!({ boundingBox: box } as never, 'x');
    return opts!.textDecoder!(new TextEncoder().encode(codes.shift()!), 26);
  });
  expect(await readInvoiceQr(image(), async () => ({ decodeQR }))).toEqual(unreadable(true));
  expect(decodeQR).toHaveBeenCalledTimes(4);
});

test('reads at most four codes', async () => {
  const decodeQR = vi.fn<QrDecodeModule['decodeQR']>((_, opts) => {
    opts!.pointsOnDetect!({ boundingBox: box } as never, 'x');
    return 'unrelated';
  });
  expect(await readInvoiceQr(image(), async () => ({ decodeQR }))).toEqual(unreadable(false));
  expect(decodeQR).toHaveBeenCalledTimes(4);
});

test('a failed detection without a decoded string does not mask anything', async () => {
  const decodeQR = vi.fn<QrDecodeModule['decodeQR']>((_, opts) => {
    opts!.pointsOnDetect!({ boundingBox: box } as never, new Error('bad'));
    throw new Error('bad');
  });
  expect(await readInvoiceQr(image(), async () => ({ decodeQR }))).toEqual(unreadable(false));
});

test.each([
  ['a replacement character', '�'],
  ['a character with two Shift_JIS pairs', '∵'],
  ['a character outside Shift_JIS', '😀'],
  ['a private-use character that marks no byte segment', '\ue005'],
])('a code holding %s cannot be turned back into bytes: not guessed, and the photo is unreadable even beside a complete code', async (_, char) => {
  const invoice: Segment[] = [['byte', join(ascii(`${HEADER}:**********:1:1:1:`), utf8('鮮奶:1:65'))]];
  const broken: Segment[] = [['byte', ascii(`${HEADER}:**********:1:1:1:`)], ['alphanumeric', char], ['byte', utf8('香蕉:1:30')]];
  // The broken code is a second left code: the photo may hold two invoices, so the complete one is not taken alone (#99).
  expect(await readInvoiceQr(image(), decoderOf(invoice))).toEqual({ status: 'ok', items: [{ name: '鮮奶', quantity: 1, unit: '份' }] });
  expect(await readInvoiceQr(image(), decoderOf(broken, invoice))).toEqual(unreadable(true));
  expect(await readInvoiceQr(image(), decoderOf(invoice, broken))).toEqual(unreadable(true));
});

test('an invoice code whose text cannot be turned back into bytes still counts as seen', async () => {
  const brokenLeft: Segment[] = [['byte', ascii(`${HEADER}:**********:1:1:1:`)], ['alphanumeric', '�']];
  const brokenRight: Segment[] = [['byte', ascii('**')], ['alphanumeric', '�']];
  const other: Segment[] = [['alphanumeric', 'HTTPS://EXAMPLE.COM/�']];
  expect(await readInvoiceQr(image(), decoderOf(other, brokenLeft))).toEqual(unreadable(true));
  expect(await readInvoiceQr(image(), decoderOf(brokenRight))).toEqual(unreadable(true));
  expect(await readInvoiceQr(image(), decoderOf(other))).toEqual(unreadable(false));
});

test('a kanji segment that is not an invoice code is read as bytes and ignored', async () => {
  const kanji: Segment[] = [['kanji', Uint8Array.of(0x8a, 0xbf, 0x8e, 0x9a)]]; // 漢字
  const invoice: Segment[] = [['byte', join(ascii(`${HEADER}:**********:1:1:1:`), utf8('鮮奶:1:65'))]];
  expect(await readInvoiceQr(image(), decoderOf(kanji, invoice)))
    .toEqual({ status: 'ok', items: [{ name: '鮮奶', quantity: 1, unit: '份' }] });
});
