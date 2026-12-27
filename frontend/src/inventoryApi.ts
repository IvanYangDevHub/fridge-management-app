import { listRequest, ListRequestError, type ListScope } from './listRequest';
import { appFetch } from './network';

export type Location = 'fridge' | 'freezer' | 'pantry';
export type FoodItem = {
  id: string;
  name: string;
  quantity: number;
  unit: string;
  location: Location;
  category: string;
  expiresAt: string | null;
  createdAt: string;
  status: 'active' | 'consumed';
  version?: number;
};

export function safeExpiry(value: unknown): string | null {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
}

export function safeFood(item: FoodItem): FoodItem {
  const { quantity, unit, category, location, expiresAt, status, createdAt } = item;
  return {
    ...item,
    quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : 1,
    unit: typeof unit === 'string' ? unit : '份',
    category: typeof category === 'string' ? category : 'other',
    location: location === 'freezer' || location === 'pantry' ? location : 'fridge',
    expiresAt: safeExpiry(expiresAt),
    status: status === 'consumed' ? 'consumed' : 'active',
    createdAt: typeof createdAt === 'string' ? createdAt : '',
  };
}

export function readInventory(scope: ListScope, signal: AbortSignal, current?: () => boolean) {
  return listRequest<FoodItem[]>(scope, 'inventory', 'GET', undefined, signal, undefined, current);
}

export async function saveInventory(scope: ListScope, previous: FoodItem[], next: FoodItem[], signal: AbortSignal) {
  if (!scope.householdId) {
    await listRequest<void>(scope, 'inventory', 'PUT', next, signal);
    return next;
  }

  // A list update is identified by stable IDs and values, not by object identity.
  // Callers may preserve an item's reference while rebuilding the surrounding list.
  const edited = next.find((item) => {
    const old = previous.find((entry) => entry.id === item.id);
    return old !== undefined && JSON.stringify(old) !== JSON.stringify(item);
  }) ?? next.find((item) => !previous.some((entry) => entry.id === item.id));
  if (edited) {
    const saved = edited.version === undefined
      ? await listRequest<FoodItem>(scope, 'inventory', 'POST', edited, signal)
      : await listRequest<FoodItem>(scope, 'inventory', 'PUT', safeFood(edited), signal, { id: edited.id });
    return next.map((item) => item === edited ? saved : item);
  }

  const deleted = previous.find((item) => !next.some((entry) => entry.id === item.id));
  if (!deleted) return next;
  await listRequest<void>(scope, 'inventory', 'DELETE', undefined, signal, { id: deleted.id, version: deleted.version });
  return next;
}

export type SuggestSource = 'history' | 'preset' | 'none';
/** #58: what the household's own history or the preset table expects for one food name. */
export type InventorySuggestion = {
  name: string; location: Location; category: string;
  shelfLifeDays: number | null; expiresAt: string | null; source: SuggestSource;
};

const sources: SuggestSource[] = ['history', 'preset', 'none'];
/** Unexpected values never reach a form: they fall back to what `none` means (fridge, other, no date). */
function safeSuggestion(value: Partial<InventorySuggestion> | null, name: string): InventorySuggestion {
  const source = sources.find((entry) => entry === value?.source) ?? 'none';
  if (source === 'none') return { name, location: 'fridge', category: 'other', shelfLifeDays: null, expiresAt: null, source };
  const { location, category, shelfLifeDays, expiresAt } = value!;
  return {
    name,
    location: location === 'freezer' || location === 'pantry' ? location : 'fridge',
    category: typeof category === 'string' ? category : 'other',
    shelfLifeDays: Number.isInteger(shelfLifeDays) ? shelfLifeDays! : null,
    expiresAt: safeExpiry(expiresAt),
    source,
  };
}

/**
 * POST inventory/suggestions (#58): one suggestion per name, in the order asked. Any answer but 200 throws, and an
 * answer of the wrong shape throws too, so every caller simply goes on without suggestions.
 */
export async function suggestInventory(householdId: string, names: string[], baseDate: string, signal?: AbortSignal) {
  const response = await appFetch(`/api/households/${householdId}/inventory/suggestions`, {
    method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ names, baseDate }),
  });
  if (!response.ok) throw new ListRequestError(response.status, `伺服器錯誤 ${response.status}`);
  const data: unknown = await response.json();
  if (!Array.isArray(data)) throw new ListRequestError(response.status, '建議的格式不正確');
  return names.map((name, index) => safeSuggestion(data[index] as Partial<InventorySuggestion> | null, name));
}
