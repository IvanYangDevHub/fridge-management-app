import { newBatchRequestId, type RecognizedItem, type BatchItemInput, type RecognitionQuota, type RecognitionResponse,
  type RecognitionStatus } from './recognitionApi';
import { expiryPickFor, rowErrors, type FoodDraft } from './transferDraft';

export type Availability = Partial<RecognitionStatus>;
export const limit = '今天的辨識次數已用完，請明天再用。';
export const unavailable = 'AI 辨識暫時無法使用，可改用手動新增。';
export function currentQuota({ quota }: Availability) {
  return quota && Date.parse(quota.resetsAt) > Date.now() ? quota : undefined;
}

export const aiBlock = (status: Availability) => status.aiAvailable === false ? unavailable : currentQuota(status)?.remaining === 0 ? limit : '';

/** The list a confirmation shows. Built from an API response, or on the device when suggestions were refused (#99). */
export type CaptureResult = Omit<RecognitionResponse, 'quota'> & { quota?: RecognitionQuota };
export type RowOrigin = 'qr' | 'ai' | 'manual' | 'image' | 'voice';

export type CaptureRow = FoodDraft & {
  id: number;
  /** The name the row was created with, trimmed; a supplement never adds it again, even after a rename. */
  initialName: string;
  origin: RowOrigin;
  editing: boolean;
  defaulted: boolean;
  spoken: boolean;
  suggestedName: string;
  updated: boolean;
};

export function captureRow(item: RecognizedItem, id: number, date: string, origin: RowOrigin): CaptureRow {
  const { name, quantity, unit, location, category, quantityDefaulted, suggestionSource } = item;
  const expiresAt = item.expiresAt ?? '';
  return {
    id, origin, initialName: name.trim(), name, quantity: String(quantity), unit, location, category, expiresAt, checked: true,
    suggested: { location, expiresAt }, suggestedName: name.trim(), source: suggestionSource,
    pick: expiryPickFor(expiresAt, date), badDate: false, touched: {}, updated: false,
    spoken: item.locationSource === 'spoken', defaulted: quantityDefaulted,
    editing: quantityDefaulted || name.trim().length > 100,
  };
}

/** An empty row the family fills in, with the defaults of the manual food form. */
export function manualRow(id: number): CaptureRow {
  return {
    id, origin: 'manual', initialName: '', name: '', quantity: '1', unit: '份', location: 'fridge', category: 'other',
    expiresAt: '', checked: true, suggested: { location: 'fridge', expiresAt: '' }, suggestedName: '', source: 'none',
    pick: null, badDate: false, touched: {}, updated: false, spoken: false, defaulted: false, editing: true,
  };
}

/**
 * Appends the supplement's items after the rows. A name already on the list (current or original name, deleted rows
 * included) or earlier in the same response is skipped; names match only exactly, after trimming. Rows are kept as
 * they are, in order. New rows take ids from `nextId` on.
 */
export function mergeSupplement(rows: CaptureRow[], items: RecognizedItem[], date: string, nextId: number) {
  const seen = new Set(rows.flatMap(row => [row.name.trim(), row.initialName]));
  const added: CaptureRow[] = [];
  for (const item of items) {
    const key = item.name.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    added.push(captureRow(item, nextId + added.length, date, 'ai'));
  }
  return { rows: added.length ? [...rows, ...added] : rows, added: added.length, skipped: items.length - added.length };
}

export function captureErrors(row: CaptureRow) {
  const errors = rowErrors(row);
  if (row.checked && row.name.trim().length > 100) errors.name = '品名超過 100 字，請縮短後再入庫';
  return errors;
}

export const invalid = (row: CaptureRow) => Object.keys(captureErrors(row)).length > 0;

export type Batch = { requestId: string; items: BatchItemInput[]; uncertain: boolean };

// Sequential writes leave at most one attempted batch. Later rows have never had a request ID.
export function nextBatch(rows: CaptureRow[], previous?: Batch): Batch {
  if (previous?.uncertain) return previous;
  const items = rows.slice(0, 50).map(({ name, quantity, unit, location, category, expiresAt }) =>
    ({ name: name.trim(), quantity: Number(quantity), unit, location, category, expiresAt: expiresAt || null }));
  if (previous && JSON.stringify(previous.items) === JSON.stringify(items)) return previous;
  return { requestId: newBatchRequestId(), items, uncertain: false };
}

/** An AI request that failed after the server may already have counted it; its error carries no quota. */
export const spent = (error: { code: string }) => ['ai_failed', 'ai_timeout', 'timeout'].includes(error.code);

export function switchMessage(home: string, done: number, left: number, uncertain: boolean, hasList: boolean) {
  const added = `「${home}」已加入 ${done} 項`;
  if (left && uncertain) return done ? `${added}；另外 ${left} 項無法確認是否已入庫，請回到該家庭查看庫存`
    : `無法確認「${home}」剛才的入庫是否完成，請回到該家庭查看庫存`;
  if (done) return left ? `${added}，剩下 ${left} 項沒有入庫` : added;
  return hasList ? '已切換家庭，剛才的清單沒有入庫' : '';
}
