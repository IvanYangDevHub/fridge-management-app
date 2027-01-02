import { safeFood, type FoodItem, type Location, type SuggestSource } from './inventoryApi';
import { appFetch, isNetworkError } from './network';

export type RecognitionQuota = { limit: number; used: number; remaining: number; resetsAt: string };
export type RecognitionStatus = { aiAvailable: boolean; quota: RecognitionQuota };

export type RecognitionSource = 'voice' | 'image' | 'qr';
export type QrItemInput = Pick<FoodItem, 'name' | 'quantity' | 'unit'>;
export type BatchItemInput = QrItemInput & { location: Location; category: string; expiresAt: string | null };
export type RecognizedItem = BatchItemInput & {
  quantityDefaulted: boolean;
  locationSource: 'suggested' | 'spoken';
  suggestionSource: SuggestSource;
};
export type RecognitionResponse = {
  source: RecognitionSource; date: string; items: RecognizedItem[]; warnings: string[]; quota: RecognitionQuota;
};

export class RecognitionApiError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string,
    public readonly quota?: RecognitionQuota, public readonly index?: number) {
    super(message);
  }

  get isNetworkOrTimeout() { return this.status === 0; }
}

async function request<T>(householdId: string, path: string, caller?: AbortSignal,
  body?: BodyInit, contentType = 'application/json'): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  caller?.throwIfAborted();
  caller?.addEventListener('abort', cancel);
  const timer = setTimeout(cancel, 45000);
  try {
    const init = body === undefined ? { method: 'GET' } : { method: 'POST', headers: { 'content-type': contentType }, body };
    const response = await appFetch(`/api/households/${householdId}/inventory/${path}`, {
      ...init, signal: controller.signal, cache: 'no-store',
    });
    const data = await response.json().catch(error => {
      if (response.ok && isNetworkError(error)) throw error;
      return null;
    });
    controller.signal.throwIfAborted();
    if (!response.ok || !data) {
      const { status } = response;
      throw new RecognitionApiError(status, data?.code ?? `http_${status}`, data?.message ?? `伺服器錯誤 ${status}`,
        data?.quota, data?.index);
    }
    return data;
  } catch (error) {
    caller?.throwIfAborted();
    if (error instanceof RecognitionApiError) throw error;
    throw new RecognitionApiError(0, controller.signal.aborted ? 'timeout' : 'network', '連線失敗，請再試一次。');
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener('abort', cancel);
  }
}

export function getRecognitionStatus(householdId: string, signal?: AbortSignal) {
  return request<RecognitionStatus>(householdId, 'recognition/status', signal);
}

export function recognizeMedia(householdId: string, body: Blob | ArrayBuffer, contentType: 'image/jpeg' | 'audio/wav',
  signal?: AbortSignal) {
  return request<RecognitionResponse>(householdId, 'recognition', signal, body, contentType);
}

// Only 422 qr_unreadable permits the caller to fall back to the original photo.
export async function suggestQrItems(householdId: string, items: readonly QrItemInput[], signal?: AbortSignal) {
  const combined: RecognizedItem[] = [];
  const warnings: string[] = [];
  let last: RecognitionResponse;
  let offset = 0;
  do {
    const batch = items.slice(offset, offset + 50).map(({ name, quantity, unit }) => ({ name, quantity, unit }));
    last = await request<RecognitionResponse>(householdId, 'recognition/qr', signal, JSON.stringify({ items: batch }));
    combined.push(...last.items);
    warnings.push(...last.warnings);
    offset += 50;
  } while (offset < items.length);
  return { ...last, items: combined, warnings };
}

export type BatchSaveResponse = { requestId: string; createdInventoryItems: FoodItem[] };

// Allocate once per confirmed batch. Reuse the same ID and values for uncertain writes.
export const newBatchRequestId = () => crypto.randomUUID();

export async function saveInventoryBatch(householdId: string, requestId: string, items: readonly BatchItemInput[],
  signal?: AbortSignal): Promise<BatchSaveResponse> {
  const body = JSON.stringify({
    requestId,
    items: items.map(({ name, quantity, unit, location, category, expiresAt }) =>
      ({ name, quantity, unit, location, category, expiresAt: expiresAt ?? null })),
  });
  const result = await request<BatchSaveResponse>(householdId, 'batch', signal, body);
  return { requestId: result.requestId, createdInventoryItems: result.createdInventoryItems.map(safeFood) };
}
