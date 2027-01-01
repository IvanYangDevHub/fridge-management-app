import { expect, test, vi } from 'vitest';
import { encodeQR } from 'qr';
import { readInvoiceQr, type QrDecodeModule } from './qrDecode';

const HEADER = 'AB12345678' + '1151231' + '1234' + '0000000A' + '0000000B' + '00000000' + '12345678' + 'abcdefghijklmnopqrstuv==';
const LEFT = `${HEADER}:**********:2:2:1:鮮奶:1:65:香`;
const RIGHT = '**蕉:2:30';

/** Draws QR codes side by side on a white RGBA canvas, 3 pixels a module. */
function draw(...texts: string[]) {
  const grids = texts.map((text) => encodeQR(text, 'raw', { border: 4 }));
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

const box = { x: 0, y: 0, width: 2, height: 2 };
const image = () => ({ width: 4, height: 4, data: new Uint8ClampedArray(64).fill(128) });

test('reads both codes of a real invoice with the qr package, in either position', async () => {
  const picture = draw(RIGHT, LEFT);
  const original = picture.data.slice();
  const items = [{ name: '鮮奶', quantity: 1, unit: '份' }, { name: '香蕉', quantity: 2, unit: '份' }];
  expect(await readInvoiceQr(picture)).toEqual({ status: 'ok', items });
  // The photo's own pixels are never painted over.
  expect(picture.data).toEqual(original);
});

test('a photo without QR codes is unreadable', async () => {
  expect(await readInvoiceQr({ width: 40, height: 40, data: new Uint8ClampedArray(6400).fill(255) }))
    .toEqual({ status: 'unreadable' });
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
  expect(await readInvoiceQr(image(), async () => ({ decodeQR }))).toEqual({ status: 'unreadable' });
  expect(decodeQR).toHaveBeenCalledTimes(2);
  // A 2x2 box with a margin of one pixel on each side covers the top-left 3x3 of the 4x4 image.
  const painted = Array.from({ length: 16 }, (_, pixel) => seen[1][pixel * 4]);
  expect(painted).toEqual([255, 255, 255, 128, 255, 255, 255, 128, 255, 255, 255, 128, 128, 128, 128, 128]);
});

test('stops when a code is found without a position, so the same code is not read again', async () => {
  const decodeQR = vi.fn(() => 'https://example.com');
  expect(await readInvoiceQr(image(), async () => ({ decodeQR }))).toEqual({ status: 'unreadable' });
  expect(decodeQR).toHaveBeenCalledTimes(1);
});

test('rejects two invoices even when the first pair is complete', async () => {
  const codes = [LEFT, RIGHT, LEFT.replace('AB12345678', 'CD87654321'), RIGHT.replace('30', '40')];
  const decodeQR = vi.fn<QrDecodeModule['decodeQR']>((_, opts) => {
    opts!.pointsOnDetect!({ boundingBox: box } as never, 'x');
    return opts!.textDecoder!(new TextEncoder().encode(codes.shift()!), 26);
  });
  expect(await readInvoiceQr(image(), async () => ({ decodeQR }))).toEqual({ status: 'unreadable' });
  expect(decodeQR).toHaveBeenCalledTimes(4);
});

test('reads at most four codes', async () => {
  const decodeQR = vi.fn<QrDecodeModule['decodeQR']>((_, opts) => {
    opts!.pointsOnDetect!({ boundingBox: box } as never, 'x');
    return 'unrelated';
  });
  expect(await readInvoiceQr(image(), async () => ({ decodeQR }))).toEqual({ status: 'unreadable' });
  expect(decodeQR).toHaveBeenCalledTimes(4);
});

test('a failed detection without a decoded string does not mask anything', async () => {
  const decodeQR = vi.fn<QrDecodeModule['decodeQR']>((_, opts) => {
    opts!.pointsOnDetect!({ boundingBox: box } as never, new Error('bad'));
    throw new Error('bad');
  });
  expect(await readInvoiceQr(image(), async () => ({ decodeQR }))).toEqual({ status: 'unreadable' });
});

test('text outside Latin-1 (a kanji segment) is not an invoice code and is skipped', async () => {
  let calls = 0;
  const decodeQR = vi.fn<QrDecodeModule['decodeQR']>((_, opts) => {
    calls++;
    opts!.pointsOnDetect!({ boundingBox: box } as never, 'x');
    if (calls === 1) return '漢字';
    if (calls === 2) return `${HEADER}:**********:1:1:1:` + String.fromCharCode(...new TextEncoder().encode('鮮奶:1:65'));
    throw new Error('none');
  });
  expect(await readInvoiceQr(image(), async () => ({ decodeQR }))).toEqual({
    status: 'ok', items: [{ name: '鮮奶', quantity: 1, unit: '份' }],
  });
  expect(calls).toBe(3);
});

