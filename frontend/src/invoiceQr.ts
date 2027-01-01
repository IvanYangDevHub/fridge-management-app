/**
 * Reads the items of a Taiwan e-invoice from the raw bytes of its two QR codes (MOF e-invoice QR spec 1.9), entirely
 * on the device. Nothing here is logged or stored.
 *
 * Left code: a fixed 77-byte ASCII header (track and number 10, ROC date 7, random code 4, sales 8, total 8, buyer ID
 * 8, seller ID 8, verification 24), then `:`-separated fields: the seller's own 10-character area, the number of items
 * recorded in the QR codes, the invoice's total number of items, the text encoding (`0` Big5, `1` UTF-8, `2` Base64),
 * and the items as `name:quantity:unit price` triples. Right code: `**` and the rest of the items, continuing the
 * left code's bytes exactly, so a character may be split between the two codes.
 */

export type InvoiceItem = { name: string; quantity: number; unit: '份' };

const HEADER_LENGTH = 77;
const HEADER = /^[A-Z]{2}\d{8}\d{7}\d{4}[0-9A-Fa-f]{16}\d{16}[A-Za-z0-9+/=]{24}$/;
const SELF_USE_LENGTH = 10;
const COLON = 0x3a;
const NUMBER = /^-?\d+(?:\.\d+)?$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

const latin1 = (bytes: Uint8Array) => Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, index) => byte === b[index]);
const isRight = (code: Uint8Array) => code[0] === 0x2a && code[1] === 0x2a;
const isLeft = (code: Uint8Array) => code.length > HEADER_LENGTH && code[HEADER_LENGTH] === COLON &&
  HEADER.test(latin1(code.subarray(0, HEADER_LENGTH)));

/** The one distinct code `matches` picks out, or undefined when there is none or more than one. */
function only(codes: Uint8Array[], matches: (code: Uint8Array) => boolean) {
  const found: Uint8Array[] = [];
  for (const code of codes) if (matches(code) && !found.some((seen) => sameBytes(seen, code))) found.push(code);
  return found.length === 1 ? found[0] : found.length === 0 ? undefined : null;
}

/** The recorded count, total count, encoding and the start of the item bytes in a left code, or null. */
function readLeftFields(code: Uint8Array) {
  let at = HEADER_LENGTH + 1 + SELF_USE_LENGTH;
  if (code[at] !== COLON) return null;
  const fields: string[] = [];
  while (fields.length < 3) {
    const end = code.indexOf(COLON, at + 1);
    if (end < 0) return null;
    fields.push(latin1(code.subarray(at + 1, end)));
    at = end;
  }
  const [recorded, total, encoding] = fields;
  if (!/^\d+$/.test(recorded) || !/^\d+$/.test(total)) return null;
  return { recorded: Number(recorded), total: Number(total), encoding, itemsAt: at + 1 };
}

function decodeText(bytes: Uint8Array, encoding: string) {
  try {
    if (encoding === '0') return new TextDecoder('big5', { fatal: true }).decode(bytes);
    if (encoding === '1') return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (encoding === '2') {
      const text = latin1(bytes);
      if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
      return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(text), (char) => char.charCodeAt(0)));
    }
  } catch {
    // Broken bytes: the codes were misread, so the caller falls back to AI.
  }
  return null;
}

/**
 * The invoice's food-list candidates from the raw bytes of every QR code read off one photo, in any order; codes that
 * are not e-invoice codes are ignored. Returns null when the invoice is unreadable or incomplete: no single left code,
 * a second distinct right code, a count that does not match (items read, recorded and total must agree and be at
 * least 1), an unsupported encoding, broken text, or no item left once discount lines are removed. Lines with a
 * negative price or a quantity of zero or less are discounts and are left out; nothing is left out by its name.
 */
export function parseInvoiceQr(codes: Uint8Array[]): InvoiceItem[] | null {
  const leftCode = only(codes, isLeft);
  const rightCode = only(codes, isRight);
  if (!leftCode || rightCode === null) return null;
  const fields = readLeftFields(leftCode);
  if (!fields || fields.recorded < 1 || fields.recorded !== fields.total) return null;

  const itemBytes = leftCode.subarray(fields.itemsAt);
  const tail = rightCode ? rightCode.subarray(2) : new Uint8Array();
  const joined = new Uint8Array(itemBytes.length + tail.length);
  joined.set(itemBytes);
  joined.set(tail, itemBytes.length);
  const text = decodeText(joined, fields.encoding);
  if (text === null) return null;

  const parts = text.split(':');
  if (parts.length < fields.recorded * 3) return null;
  const items: InvoiceItem[] = [];
  for (let index = 0; index < fields.recorded; index++) {
    const [rawName, quantity, price] = parts.slice(index * 3, index * 3 + 3);
    const name = rawName.trim();
    if (!name || CONTROL.test(name) || !NUMBER.test(quantity) || !NUMBER.test(price)) return null;
    if (Number(price) < 0 || Number(quantity) <= 0) continue;
    items.push({ name, quantity: Number(quantity), unit: '份' });
  }
  return items.length > 0 ? items : null;
}
