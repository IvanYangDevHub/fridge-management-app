import { safeFood, type FoodItem, type Location } from './inventoryApi';
import { listRequest, ListRequestError, type ListScope } from './listRequest';
import { appFetch, isNetworkError } from './network';

export type ShoppingItem = { id: string; name: string; completed: boolean; version?: number };

export function readShopping(scope: ListScope, signal: AbortSignal, current?: () => boolean) {
  return listRequest<ShoppingItem[]>(scope, 'shopping', 'GET', undefined, signal, undefined, current);
}

export async function saveShopping(scope: ListScope, previous: ShoppingItem[], next: ShoppingItem[],
  signal?: AbortSignal): Promise<ShoppingItem[]> {
  if (!scope.householdId) {
    await listRequest<void>(scope, 'shopping', 'PUT', next, signal);
    return next;
  }

  const previousById = new Map(previous.map((item) => [item.id, item]));
  const saved: ShoppingItem[] = [];
  for (const item of next) {
    const current = previousById.get(item.id);
    previousById.delete(item.id);

    if (current === item) {
      saved.push(item);
      continue;
    }

    const data = { name: item.name, completed: item.completed };
    const committed = current
      ? await listRequest<ShoppingItem>(scope, 'shopping', 'PUT', { ...data, version: current.version }, signal, { id: item.id })
      : await listRequest<ShoppingItem>(scope, 'shopping', 'POST', data, signal);
    saved.push(committed);
  }

  for (const removed of previousById.values()) {
    await listRequest<void>(scope, 'shopping', 'DELETE', undefined, signal, { id: removed.id, version: removed.version });
  }
  return saved;
}

/** One bought item to move into the inventory, with every field already decided (#58 `suggestMissing: false`). */
export type ConvertItem = {
  shoppingItemId: string; shoppingItemVersion: number;
  name: string; location: Location; category: string; expiresAt: string | null; quantity: number; unit: string;
};
export type ConvertResult = { createdInventoryItems: FoodItem[]; deletedShoppingItemIds: string[] };

/** 409: nothing was written (#58 rolls the whole batch back); `shoppingItemIds` is null when the body did not say which. */
export class ConvertConflict extends Error {
  constructor(public readonly shoppingItemIds: string[] | null) { super('conflict'); }
}
/** No network or a server error: the batch may or may not have been written (#58 commits before answering). */
export class ConvertUnknown extends Error {
  constructor(public readonly network: boolean) { super(network ? 'network' : 'server'); }
}

const strings = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string') ? value : null;

/**
 * POST shopping/convert-to-inventory (#58). 400, 401 and 403 throw `ListRequestError`; 409 throws `ConvertConflict`;
 * a lost network or any other answer throws `ConvertUnknown`. An abort is rethrown as it is.
 */
export async function convertToInventory(householdId: string, items: ConvertItem[], signal?: AbortSignal): Promise<ConvertResult> {
  let response: Response;
  try {
    response = await appFetch(`/api/households/${householdId}/shopping/convert-to-inventory`, {
      method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items }),
    });
  } catch (error) {
    throw isNetworkError(error) ? new ConvertUnknown(true) : error;
  }
  const body = await response.json().catch(() => null) as Partial<ConvertResult & { shoppingItemIds: unknown }> | null;
  if (response.status === 409) throw new ConvertConflict(strings(body?.shoppingItemIds));
  if ([400, 401, 403].includes(response.status)) throw new ListRequestError(response.status, `伺服器錯誤 ${response.status}`);
  if (response.status !== 200) throw new ConvertUnknown(false);
  // The batch is written all or nothing, so an answer without its lists still means every item moved.
  return {
    createdInventoryItems: Array.isArray(body?.createdInventoryItems) ? body.createdInventoryItems.map(safeFood) : [],
    deletedShoppingItemIds: strings(body?.deletedShoppingItemIds) ?? items.map((item) => item.shoppingItemId),
  };
}
