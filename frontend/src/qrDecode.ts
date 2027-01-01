import type { DecodeOpts, Image } from 'qr/decode.js';
import { parseInvoiceQr, type InvoiceItem } from './invoiceQr';

/** The part of `qr/decode.js` this module uses. */
export type QrDecodeModule = { decodeQR: (image: Image, opts?: DecodeOpts) => string };
export type QrReadResult =
  | { status: 'ok'; items: InvoiceItem[] }
  | { status: 'unreadable' }
  | { status: 'loader_failed'; error: unknown };
/** RGBA pixels, as in an `ImageData`. */
export type QrPixels = { width: number; height: number; data: Uint8ClampedArray };

/** Codes read from one photo at most: an invoice has two, and a receipt may carry a few unrelated ones. */
const MAX_READS = 4;

/** The decoder is only loaded (from this site's own bundle) once a family picks a receipt photo. */
const loadDecoder = (): Promise<QrDecodeModule> => import('qr/decode.js');

/** Byte segments as Latin-1, one character a byte, so the string turns back into the exact bytes. */
const latin1 = (bytes: Uint8Array) => Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');

/** The bytes of a decoded string, or null when it holds text no byte segment could give (a kanji segment). */
function toBytes(text: string) {
  const bytes = Uint8Array.from(text, (char) => char.charCodeAt(0));
  return [...text].every((char) => char.charCodeAt(0) <= 0xff) ? bytes : null;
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
 * on a copy of the pixels before looking for the next, until the invoice is complete or {@link MAX_READS} codes were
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
  try {
    for (let read = 0; read < MAX_READS; read++) {
      let found: { x: number; y: number; width: number; height: number } | undefined;
      let text: string;
      try {
        text = decoder.decodeQR(pixels, {
          textDecoder: latin1,
          pointsOnDetect: (points, result) => { if (typeof result === 'string') found = points.boundingBox; },
        });
      } catch {
        break;
      }
      const bytes = toBytes(text);
      if (bytes) codes.push(bytes);
      const items = parseInvoiceQr(codes);
      if (items) return { status: 'ok', items };
      if (!found) break;
      paintWhite(pixels, found);
    }
    return { status: 'unreadable' };
  } finally {
    pixels.data.fill(0);
  }
}
