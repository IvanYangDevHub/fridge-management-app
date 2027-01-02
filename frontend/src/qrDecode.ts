import type { DecodeOpts, Image } from 'qr/decode.js';
import { isLeft, isRight, parseInvoiceQr, type InvoiceItem } from './invoiceQr';

/** The part of `qr/decode.js` this module uses. */
export type QrDecodeModule = { decodeQR: (image: Image, opts?: DecodeOpts) => string };
export type QrReadResult =
  | { status: 'ok'; items: InvoiceItem[] }
  | { status: 'partial'; items: InvoiceItem[]; recorded: number; total: number; excluded: number }
  | { status: 'unreadable'; seen: boolean }
  | { status: 'loader_failed'; error: unknown };
/** RGBA pixels, as in an `ImageData`. */
export type QrPixels = { width: number; height: number; data: Uint8ClampedArray };

/** Codes read from one photo at most: an invoice has two, and a receipt may carry a few unrelated ones. */
const MAX_READS = 4;

/** The decoder is only loaded (from this site's own bundle) once a family picks a receipt photo. */
const loadDecoder = (): Promise<QrDecodeModule> => import('qr/decode.js');

/**
 * Each byte segment handed to `textDecoder` comes back into the decoded string as one private-use character,
 * `SEGMENT + index`, so its bytes can be put back exactly. Numeric, alphanumeric and kanji segments never give
 * private-use characters: kanji lead bytes stop at 0xEB, below Shift_JIS's private-use rows.
 */
const SEGMENT = 0xe000;

/** Lead and trail bytes a kanji segment can carry (ISO/IEC 18004 §7.4.7). */
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, offset) => from + offset);
const KANJI_LEADS = [...range(0x81, 0x9f), ...range(0xe0, 0xeb)];
const KANJI_TRAILS = [...range(0x40, 0x7e), ...range(0x80, 0xfc)];

let shiftJisPairs: Map<string, number> | undefined;

/**
 * Each character a kanji segment can decode to (`qr/decode.js` reads kanji pairs with `TextDecoder('shift_jis')`),
 * mapped back to its two bytes as `lead << 8 | trail`. A character that more than one pair decodes to maps to 0:
 * its bytes cannot be told, so they are not guessed.
 */
function kanjiPairs() {
  if (shiftJisPairs) return shiftJisPairs;
  const decoder = new TextDecoder('shift_jis');
  const pairs = new Map<string, number>();
  for (const lead of KANJI_LEADS) for (const trail of KANJI_TRAILS) {
    const char = decoder.decode(Uint8Array.of(lead, trail));
    if (char.length !== 1 || char === '\ufffd') continue;
    pairs.set(char, pairs.has(char) ? 0 : (lead << 8) | trail);
  }
  return (shiftJisPairs = pairs);
}

/**
 * The bytes a decoded string was made from, in segment order: byte segments as they were, ASCII from numeric and
 * alphanumeric segments, and kanji turned back into their Shift_JIS pairs. Some sellers' printers pack item bytes
 * (UTF-8 or Big5) into kanji segments wherever two bytes happen to fit. `complete` is false when a character cannot
 * be turned back; `bytes` then holds what came before it.
 */
function toBytes(text: string, segments: Uint8Array[]) {
  const bytes: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0)!;
    const segment = segments[code - SEGMENT];
    if (segment) bytes.push(...segment);
    else if (code <= 0x7f) bytes.push(code);
    else {
      const pair = kanjiPairs().get(char);
      if (!pair) return { bytes: Uint8Array.from(bytes), complete: false };
      bytes.push(pair >> 8, pair & 0xff);
    }
  }
  return { bytes: Uint8Array.from(bytes), complete: true };
}

/** Paints a found code white, with a margin, so the next read finds another one. */
function paintWhite(pixels: QrPixels, box: { x: number; y: number; width: number; height: number }) {
  const margin = Math.max(1, Math.ceil(Math.max(box.width, box.height) * 0.08));
  const left = Math.max(0, Math.floor(box.x - margin));
  const right = Math.min(pixels.width, Math.ceil(box.x + box.width + margin));
  const top = Math.max(0, Math.floor(box.y - margin));
  const bottom = Math.min(pixels.height, Math.ceil(box.y + box.height + margin));
  for (let y = top; y < bottom; y++) pixels.data.fill(255, (y * pixels.width + left) * 4, (y * pixels.width + right) * 4);
}

/**
 * Reads the e-invoice items off a photo's pixels on the device: one QR code at a time, painting each found code white
 * on a copy of the pixels before looking for the next, until detection fails or {@link MAX_READS} codes were
 * read. The photo's own pixels are left as they are; the copy is wiped before returning.
 */
export async function readInvoiceQr(image: QrPixels, load: () => Promise<QrDecodeModule> = loadDecoder):
  Promise<QrReadResult> {
  let decoder: QrDecodeModule;
  try {
    decoder = await load();
  } catch (error) {
    return { status: 'loader_failed', error };
  }

  const pixels = { width: image.width, height: image.height, data: new Uint8ClampedArray(image.data) };
  const codes: Uint8Array[] = [];
  let brokenInvoiceCode = false;
  try {
    for (let read = 0; read < MAX_READS; read++) {
      let found: { x: number; y: number; width: number; height: number } | undefined;
      let text: string;
      const segments: Uint8Array[] = [];
      try {
        text = decoder.decodeQR(pixels, {
          textDecoder: (bytes) => String.fromCharCode(SEGMENT + segments.push(bytes.slice()) - 1),
          pointsOnDetect: (points, result) => { if (typeof result === 'string') found = points.boundingBox; },
        });
      } catch {
        break;
      }
      const { bytes, complete } = toBytes(text, segments);
      if (complete) codes.push(bytes);
      else if (isLeft(bytes) || isRight(bytes)) brokenInvoiceCode = true;
      if (!found) break;
      paintWhite(pixels, found);
    }
    // An invoice code that cannot be restored makes the photo uncertain, even beside a complete one (#99).
    return brokenInvoiceCode ? { status: 'unreadable', seen: true } : parseInvoiceQr(codes);
  } finally {
    pixels.data.fill(0);
  }
}
