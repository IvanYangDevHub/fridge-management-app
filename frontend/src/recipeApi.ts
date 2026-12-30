import { safeExpiry } from './inventoryApi';
import { ListRequestError } from './listRequest';
import { appFetch } from './network';
import type { ShoppingItem } from './shoppingApi';

export type RecipeMode = 'expiring' | 'pantry' | 'fallback' | 'none';
export type RecipeUse = { inventoryId: string; name: string; expiresAt: string | null };
/** `key` is the dictionary code (a whole category for some), `name` what goes on the shopping list and is shown. */
export type RecipeMissing = { key: string; name: string; shoppingIds: string[] };
export type Recipe = { id: string; title: string; steps: string[]; uses: RecipeUse[]; missing: RecipeMissing[]; seasonings: string[] };
/** #77: what the household can cook tonight, worked out for the Taipei date `date`. */
export type Recommendations = { mode: RecipeMode; date: string; recipes: Recipe[] };

const modes: RecipeMode[] = ['expiring', 'pantry', 'fallback', 'none'];
const isString = (value: unknown): value is string => typeof value === 'string';
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
/** A list of which every entry passes `read`, or null; `limit` keeps only the first ones. */
function listOf<T>(value: unknown, read: (entry: unknown) => T | null, limit = Infinity): T[] | null {
  if (!Array.isArray(value)) return null;
  const entries = value.slice(0, limit).map(read);
  return entries.every((entry) => entry !== null) ? entries as T[] : null;
}
const text = (value: unknown) => isString(value) ? value : null;

function readUse(value: unknown): RecipeUse | null {
  if (!isObject(value) || !isString(value.inventoryId) || !isString(value.name)) return null;
  if (value.expiresAt !== null && safeExpiry(value.expiresAt) === null) return null;
  return { inventoryId: value.inventoryId, name: value.name, expiresAt: value.expiresAt as string | null };
}

function readMissing(value: unknown): RecipeMissing | null {
  if (!isObject(value) || !isString(value.key) || !isString(value.name)) return null;
  const shoppingIds = listOf(value.shoppingIds, text);
  return shoppingIds && { key: value.key, name: value.name, shoppingIds };
}

function readRecipe(value: unknown): Recipe | null {
  if (!isObject(value) || !isString(value.id) || !isString(value.title)) return null;
  const steps = listOf(value.steps, text);
  const uses = listOf(value.uses, readUse);
  const missing = listOf(value.missing, readMissing, 2);
  const seasonings = listOf(value.seasonings, text);
  return steps && uses && missing && seasonings && { id: value.id, title: value.title, steps, uses, missing, seasonings };
}

/**
 * The recommendations in `value`, or null when anything in it is not what the contract says: at most the first three
 * recipes and the first two missing ingredients of each are kept. A mode that found no recipe is shown as `none`.
 * Also checks a cached copy, which may come from an older version of the app.
 */
export function parseRecommendations(value: unknown): Recommendations | null {
  if (!isObject(value) || !modes.includes(value.mode as RecipeMode) || !isString(value.date) || safeExpiry(value.date) === null) return null;
  const recipes = listOf(value.recipes, readRecipe, 3);
  if (!recipes) return null;
  const mode = value.mode === 'none' || !recipes.length ? 'none' : value.mode as RecipeMode;
  return { mode, date: value.date, recipes: mode === 'none' ? [] : recipes };
}

/** GET the household's recommendations (#77). Any answer but 2xx throws `ListRequestError`, as does one of the wrong shape. */
export async function readRecommendations(householdId: string, signal: AbortSignal): Promise<Recommendations> {
  const response = await appFetch(`/api/households/${householdId}/recipes/recommendations`, { signal });
  if (!response.ok) throw new ListRequestError(response.status, `伺服器錯誤 ${response.status}`);
  const data = parseRecommendations(await response.json().catch(() => null));
  if (!data) throw new ListRequestError(response.status, '推薦的格式不正確');
  return data;
}

/** The trimmed name of every shopping list entry, by ID, that a recommendation was worked out with. */
export type ShoppingBasis = ReadonlyMap<string, string>;

/** The basis stored with cached recommendations (`basis` next to them), or an empty one when it is not there or not valid. */
export function readBasis(value: unknown): ShoppingBasis {
  const basis = isObject(value) && isObject(value.basis) ? value.basis : {};
  return new Map(Object.entries(basis).filter((entry): entry is [string, string] => isString(entry[1])));
}

/**
 * §4.3: the shopping list entry, not bought yet, that already covers `missing`: one the server matched, as long as it
 * is still named as in `basis` (the list the recommendation was worked out with), or one of the same name.
 */
export const listedAs = (missing: RecipeMissing, list: ShoppingItem[], basis: ShoppingBasis) => list.find((entry) => !entry.completed
  && ((missing.shoppingIds.includes(entry.id) && basis.get(entry.id) === entry.name.trim()) || entry.name.trim() === missing.name.trim()));
