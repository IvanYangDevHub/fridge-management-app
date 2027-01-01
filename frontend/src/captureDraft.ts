import { newBatchRequestId, type RecognizedItem, type BatchItemInput, type RecognitionStatus } from './recognitionApi';
import { expiryPickFor, rowErrors, type FoodDraft } from './transferDraft';

export type Availability = Partial<RecognitionStatus>;
export const limit = '今天的辨識次數已用完，請明天再用。';
export const unavailable = 'AI 辨識暫時無法使用，可改用手動新增。';
export function currentQuota({ quota }: Availability) {
  return quota && Date.parse(quota.resetsAt) > Date.now() ? quota : undefined;
}

export const aiBlock = (status: Availability) => status.aiAvailable === false ? unavailable : currentQuota(status)?.remaining === 0 ? limit : '';

export type CaptureRow = FoodDraft & {
  id: number;
  editing: boolean;
  defaulted: boolean;
  spoken: boolean;
  suggestedName: string;
  updated: boolean;
};

export function captureRow(item: RecognizedItem, id: number, date: string): CaptureRow {
  const { name, quantity, unit, location, category, quantityDefaulted, suggestionSource } = item;
  const expiresAt = item.expiresAt ?? '';
  return {
    id, name, quantity: String(quantity), unit, location, category, expiresAt, checked: true,
    suggested: { location, expiresAt }, suggestedName: name.trim(), source: suggestionSource,
    pick: expiryPickFor(expiresAt, date), badDate: false, touched: {}, updated: false,
    spoken: item.locationSource === 'spoken', defaulted: quantityDefaulted,
    editing: quantityDefaulted || name.trim().length > 100,
  };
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

export function switchMessage(home: string, done: number, left: number, uncertain: boolean, hasList: boolean) {
  const added = `「${home}」已加入 ${done} 項`;
  if (left && uncertain) return done ? `${added}；另外 ${left} 項無法確認是否已入庫，請回到該家庭查看庫存`
    : `無法確認「${home}」剛才的入庫是否完成，請回到該家庭查看庫存`;
  if (done) return left ? `${added}，剩下 ${left} 項沒有入庫` : added;
  return hasList ? '已切換家庭，剛才的清單沒有入庫' : '';
}
