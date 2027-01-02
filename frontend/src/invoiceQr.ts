/**
 * Reads the items of a Taiwan e-invoice from the raw bytes of its two QR codes (MOF e-invoice QR spec 1.9), entirely
 * on the device. Nothing here is logged or stored.
 *
 * Left code: a fixed 77-byte ASCII header (track and number 10, ROC date 7, random code 4, sales 8, total 8, buyer ID
 * 8, seller ID 8, verification 24), then `:`-separated fields: the seller's own 10-character area, the number of items
 * recorded in the QR codes, the invoice's total number of items, the text encoding (`0` Big5, `1` UTF-8, `2` Base64),
 * and the items as `name:quantity:unit price` triples. Right code: `**` and the rest of the items, continuing the
 * left code's bytes exactly, so a character may be split between the two codes. The last code may end in padding
 * spaces.
 */

export type InvoiceItem = { name: string; quantity: number; unit: '份' };
export type InvoiceQrResult =
  | { status: 'ok'; items: InvoiceItem[] }
  | { status: 'partial'; items: InvoiceItem[]; recorded: number; total: number; excluded: number }
  | { status: 'unreadable'; seen: boolean };

const HEADER_LENGTH = 77;
const HEADER = /^[A-Z]{2}\d{8}\d{7}\d{4}[0-9A-Fa-f]{16}\d{16}[A-Za-z0-9+/=]{24}$/;
const SELF_USE_LENGTH = 10;
const COLON = 0x3a;
const SPACE = 0x20;
const NUMBER = /^-?\d+(?:\.\d+)?$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const ENCODINGS = ['0', '1', '2'];
const isDigit = (byte: number) => byte >= 0x30 && byte <= 0x39;

const latin1 = (bytes: Uint8Array) => Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, index) => byte === b[index]);
/** Whether a code is a right invoice code: `**` and the rest of the items. */
export const isRight = (code: Uint8Array) => code[0] === 0x2a && code[1] === 0x2a;
/** Whether a code is a left invoice code: the fixed header, then a colon. */
export const isLeft = (code: Uint8Array) => code.length > HEADER_LENGTH && code[HEADER_LENGTH] === COLON &&
  HEADER.test(latin1(code.subarray(0, HEADER_LENGTH)));

/** The one distinct code `matches` picks out, or undefined when there is none or more than one. */
function only(codes: Uint8Array[], matches: (code: Uint8Array) => boolean) {
  const found: Uint8Array[] = [];
  for (const code of codes) if (matches(code) && !found.some((seen) => sameBytes(seen, code))) found.push(code);
  return found.length === 1 ? found[0] : found.length === 0 ? undefined : null;
}

/**
 * The recorded count, total count, encoding and the start of the item bytes in a left code, or null. Some sellers
 * leave out the colon after the encoding; it is only put back when the encoding is a lone `0`, `1` or `2` followed by
 * a byte that can start a name (not a digit, so `10:` is never read as encoding `1`, and not a control character).
 * The caller then still needs every recorded item to read cleanly.
 */
function readLeftFields(code: Uint8Array) {
  let at = HEADER_LENGTH + 1 + SELF_USE_LENGTH;
  if (code[at] !== COLON) return null;
  const counts: string[] = [];
  while (counts.length < 2) {
    const end = code.indexOf(COLON, at + 1);
    if (end < 0) return null;
    counts.push(latin1(code.subarray(at + 1, end)));
    at = end;
  }
  const [recorded, total] = counts;
  if (!/^\d+$/.test(recorded) || !/^\d+$/.test(total)) return null;
  const encoding = String.fromCharCode(code[at + 1]);
  const next = code[at + 2];
  if (!ENCODINGS.includes(encoding) || next === undefined) return null;
  if (next !== COLON && (isDigit(next) || next < 0x20 || next === 0x7f)) return null;
  return { recorded: Number(recorded), total: Number(total), encoding, itemsAt: next === COLON ? at + 3 : at + 2 };
}

function decodeText(bytes: Uint8Array, encoding: string) {
  try {
    if (encoding === '0') return new TextDecoder('big5', { fatal: true }).decode(bytes);
    if (encoding === '1') return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const text = latin1(bytes);
    if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(text), (char) => char.charCodeAt(0)));
  } catch {
    // Broken bytes: the codes were misread, so the caller falls back to AI.
    return null;
  }
}

/**
 * The item bytes of the left code followed by the right code's (after `**`). A right code may start with the colon
 * that the left code already ends on; the doubled colon could only mean an empty field, so one of them is dropped.
 */
function joinItems(leftCode: Uint8Array, itemsAt: number, rightCode: Uint8Array | undefined) {
  const itemBytes = leftCode.subarray(itemsAt);
  let tail = rightCode ? rightCode.subarray(2) : new Uint8Array();
  if (tail[0] === COLON && leftCode[leftCode.length - 1] === COLON) tail = tail.subarray(1);
  const joined = new Uint8Array(itemBytes.length + tail.length);
  joined.set(itemBytes);
  joined.set(tail, itemBytes.length);
  return joined;
}

/**
 * The item bytes without the spaces some sellers pad the last code with after the last price (#99). Only the very end
 * is trimmed, before decoding: a space is never part of a Big5 or UTF-8 multi-byte character nor of Base64 text, and
 * spaces at the end of a left code that a right code continues stay, as they belong to the items.
 */
function withoutPadding(bytes: Uint8Array) {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === SPACE) end--;
  return bytes.subarray(0, end);
}

/**
 * The invoice's food-list candidates from the raw bytes of every QR code read off one photo, in any order; codes that
 * are not e-invoice codes are ignored.
 *
 * - `ok`: every line of the invoice is recorded (recorded equals total, or the total is 0, which some sellers write
 *   when the codes hold the whole invoice).
 * - `partial`: the codes record only the first `recorded` of `total` lines; the items read are kept.
 * - `unreadable`: no single left code, a second distinct right code, more lines recorded than the total, no recorded
 *   line, an unsupported or unclear encoding, broken text, a recorded line that does not read cleanly, or no item left
 *   once discount lines are removed. `seen` tells whether any left or right invoice code was among `codes`.
 *
 * Lines with a negative price or a quantity of zero or less are discounts (or order notes) and are left out, counted
 * in `excluded`; that alone never makes an invoice partial. Nothing is left out by its name.
 */
export function parseInvoiceQr(codes: Uint8Array[]): InvoiceQrResult {
  const unreadable = { status: 'unreadable', seen: codes.some((code) => isLeft(code) || isRight(code)) } as const;
  const leftCode = only(codes, isLeft);
  const rightCode = only(codes, isRight);
  if (!leftCode || rightCode === null) return unreadable;
  const fields = readLeftFields(leftCode);
  if (!fields) return unreadable;
  const { recorded, total } = fields;
  if (recorded < 1 || (total > 0 && recorded > total)) return unreadable;

  const text = decodeText(withoutPadding(joinItems(leftCode, fields.itemsAt, rightCode)), fields.encoding);
  if (text === null) return unreadable;
  const parts = text.split(':');
  if (parts.length < recorded * 3) return unreadable;
  const items: InvoiceItem[] = [];
  for (let index = 0; index < recorded; index++) {
    const [rawName, quantity, price] = parts.slice(index * 3, index * 3 + 3);
    const name = rawName.trim();
    if (!name || CONTROL.test(name) || !NUMBER.test(quantity) || !NUMBER.test(price)) return unreadable;
    if (Number(price) < 0 || Number(quantity) <= 0) continue;
    items.push({ name, quantity: Number(quantity), unit: '份' });
  }
  if (items.length === 0) return unreadable;
  if (total > 0 && recorded < total) return { status: 'partial', items, recorded, total, excluded: recorded - items.length };
  return { status: 'ok', items };
}
