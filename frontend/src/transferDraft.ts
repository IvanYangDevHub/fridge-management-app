/**
 * #59 moving bought shopping items into the inventory: the draft the family checks before anything is written, and
 * the rules that keep it right when the shopping list changes under it. Pure functions, so every rule is tested alone.
 */
import { addDays, describeDate } from './expiryDates';
import { categoryNames } from './food';
import type { FoodItem, InventorySuggestion, Location, SuggestSource } from './inventoryApi';
import type { ConvertItem, ShoppingItem } from './shoppingApi';
import type { ListToken } from './useListSync';

/** #58 takes at most this many items in one batch. */
export const MAX_TRANSFER = 50;

/** The expiry chip that is on: a number of days from the base date, "no date", another date, or nothing chosen yet. */
export type ExpiryPick = '3' | '7' | '14' | 'none' | 'custom' | null;
export type RowField = 'name' | 'quantity' | 'unit' | 'location' | 'category' | 'expiresAt';
export type DraftRow = {
  shoppingItemId: string;
  /** The version the batch is sent with; null when the shopping list never gave one (the row cannot be sent). */
  shoppingItemVersion: number | null;
  originalName: string;
  checked: boolean;
  name: string;
  /** Kept as typed and turned into a number when sent. */
  quantity: string;
  unit: string;
  location: Location;
  category: string;
  /** `YYYY-MM-DD`, or '' for none. */
  expiresAt: string;
  /** The date field holds something the browser cannot read as a date (`validity.badInput`). */
  badDate: boolean;
  /**
   * `badDate` came from a half-typed entry the browser dropped when the row was unchecked and its fields collapsed: the
   * date field shown again is empty, yet the entry stays invalid until the family sets a date.
   */
  heldDate: boolean;
  pick: ExpiryPick;
  /**
   * Where the suggestion puts the food and the date it gives (the fridge and no date for `none`, `unavailable` and
   * while loading): a row moved elsewhere drops a date it did not choose, and gets it back when moved back.
   */
  suggested: { location: Location; expiresAt: string };
  /** `unavailable`: suggestions could not be read, so no source is shown. `loading`: not answered yet. */
  source: SuggestSource | 'unavailable' | 'loading';
  /** Fields the family changed: suggestions read again never overwrite them. */
  touched: Partial<Record<RowField, true>>;
  /** 409 named this item, or the newest list has no version for it. */
  conflict: boolean;
  /** "數量與分類" is open. */
  more: boolean;
  /** Kept after a merge: glows once. */
  flash: boolean;
};

/**
 * One batch sent without a clear answer (network, 5xx, "停止等待"): it may still be written. Its items are tracked
 * until none of them is on the shopping list any more. `rechecked`: the lists have been read again since. `confirmed`: its
 * items a later 200 said were moved; the batch is still tracked, but those are no longer unsure.
 */
export type Attempt = { attempt: number; householdId: string; ids: string[]; names: string[]; rechecked: boolean; confirmed: string[] };

const picks = [['3', 3], ['7', 7], ['14', 14]] as const;
export const chipLabels: [Exclude<ExpiryPick, 'custom' | null>, string][] = [['3', '+3天'], ['7', '+7天'], ['14', '+14天'], ['none', '不設效期']];

/** The chip a date stands for: +3/+7/+14 days from the base date, another date, or none chosen yet. */
export function expiryPickFor(date: string, baseDate: string): ExpiryPick {
  if (!date) return null;
  return picks.find(([, days]) => addDays(baseDate, days) === date)?.[0] ?? 'custom';
}

export const knownCategory = (category: string) => Object.hasOwn(categoryNames, category) ? category : 'other';

/** A real `YYYY-MM-DD` between 2000 and 2099 (what the date field and #58 accept). */
export function validDate(date: string) {
  if (!/^20\d{2}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

/** The row a shopping item opens with, before any suggestion has come back. */
export function blankRow(item: ShoppingItem): DraftRow {
  return {
    shoppingItemId: item.id, shoppingItemVersion: item.version ?? null, originalName: item.name, checked: true, name: item.name,
    quantity: '1', unit: '份', location: 'fridge', category: 'other', expiresAt: '', badDate: false, heldDate: false, pick: null,
    suggested: { location: 'fridge', expiresAt: '' }, source: 'loading', touched: {}, conflict: item.version == null, more: false, flash: false,
  };
}

/**
 * Fills a row from its suggestion; `undefined` means suggestions could not be read. Fields the family already
 * changed stay as they are. `none` (and no suggestion at all) is the fridge, "other" and no date.
 */
export function prefill(row: DraftRow, suggestion: InventorySuggestion | undefined, baseDate: string): DraftRow {
  const known = suggestion && suggestion.source !== 'none' ? suggestion : null;
  const suggested = { location: known?.location ?? 'fridge', expiresAt: known?.expiresAt ?? '' };
  const next: DraftRow = { ...row, suggested, source: suggestion?.source ?? 'unavailable' };
  if (!row.touched.location) next.location = suggested.location;
  if (!row.touched.category) next.category = knownCategory(known?.category ?? 'other');
  return row.touched.expiresAt ? next : withSuggestedDate(next, baseDate);
}

/** An expiry the family did not choose: the suggested date where the suggestion puts the food, no date elsewhere. */
function withSuggestedDate(row: DraftRow, baseDate: string): DraftRow {
  const expiresAt = row.location === row.suggested.location ? row.suggested.expiresAt : '';
  return { ...row, expiresAt, pick: expiryPickFor(expiresAt, baseDate), badDate: false };
}

/**
 * The family puts the row somewhere else. A date they chose stays; the suggested date only holds where the suggestion
 * puts the food, so elsewhere the row has no date yet (the chips fill it) and moving back brings the suggestion back.
 */
export function moveRow(row: DraftRow, location: Location, baseDate: string): DraftRow {
  const next: DraftRow = { ...row, location, touched: { ...row.touched, location: true } };
  return row.touched.expiresAt ? next : withSuggestedDate(next, baseDate);
}

/**
 * The draft for these shopping items. `suggestions` follows the order of `askedFor` (the shopping item IDs the
 * suggestions were asked for, by default the rows' own order), so an answer for a list that changed meanwhile is
 * matched by item and never shifts onto the next one. A shorter answer, or a row not asked for, gets `none`.
 * `null`: suggestions could not be read.
 */
export function buildDraft(rows: DraftRow[], suggestions: InventorySuggestion[] | null, baseDate: string,
  askedFor: string[] = rows.map((row) => row.shoppingItemId)) {
  const byId = new Map(askedFor.map((id, index) => [id, suggestions?.[index]]));
  return rows.map((row) => prefill(row, suggestions ? byId.get(row.shoppingItemId) ?? noneFor(row.name) : undefined, baseDate));
}

const noneFor = (name: string): InventorySuggestion =>
  ({ name, location: 'fridge', category: 'other', shelfLifeDays: null, expiresAt: null, source: 'none' });

export const amountOf = (quantity: string) => quantity.trim() === '' ? NaN : Number(quantity);
export type RowErrors = Partial<Record<'name' | 'quantity' | 'expiresAt', string>>;

/** What has to be fixed before a checked row can be sent; unchecked rows are never checked. */
export function rowErrors(row: DraftRow): RowErrors {
  const errors: RowErrors = {};
  if (!row.checked) return errors;
  if (!row.name.trim()) errors.name = '請輸入品名';
  const amount = amountOf(row.quantity);
  if (!(Number.isFinite(amount) && amount > 0)) errors.quantity = '數量要大於 0';
  if (row.badDate || (row.expiresAt && !validDate(row.expiresAt))) errors.expiresAt = '日期無效，請重新選擇或按「不設效期」';
  return errors;
}

/** The batch exactly as the screen shows it: checked rows only, every field decided (#58 fills in nothing). */
export function toConvertItems(rows: DraftRow[]): ConvertItem[] {
  const checked = rows.filter((row) => row.checked);
  if (new Set(checked.map((row) => row.shoppingItemId)).size !== checked.length) throw new Error('duplicate shopping item');
  return checked.map((row) => {
    if (row.shoppingItemVersion == null) throw new Error('missing shopping item version');
    return {
      shoppingItemId: row.shoppingItemId, shoppingItemVersion: row.shoppingItemVersion, name: row.name.trim(),
      location: row.location, category: knownCategory(row.category),
      expiresAt: row.pick === 'none' || !row.expiresAt ? null : row.expiresAt, quantity: Number(row.quantity), unit: row.unit,
    };
  });
}

export type Removed = { id: string; name: string; pending: boolean };

/**
 * Brings the draft up to the newest shopping list, keeping every change the family made: a row still bought keeps all
 * its fields and takes the newest version (and the newest name unless the name was changed here); a row deleted or
 * set back to "to buy" leaves the draft. Items bought meanwhile are not added.
 */
export function reconcile(rows: DraftRow[], latest: ShoppingItem[], pendingIds: ReadonlySet<string>) {
  const byId = new Map(latest.map((item) => [item.id, item]));
  const removed: Removed[] = [];
  const kept: DraftRow[] = [];
  let changed = false;
  for (const row of rows) {
    const item = byId.get(row.shoppingItemId);
    if (!item?.completed) {
      removed.push({ id: row.shoppingItemId, name: labelOf(row), pending: pendingIds.has(row.shoppingItemId) });
      continue;
    }
    const version = item.version ?? null;
    const name = row.touched.name ? row.name : item.name;
    if (version !== row.shoppingItemVersion || name !== row.name) changed = true;
    kept.push({ ...row, shoppingItemVersion: version, originalName: item.name, name, conflict: version === null, flash: row.conflict });
  }
  return { rows: kept, removed, changed: changed || removed.length > 0 };
}

const present = (latest: ShoppingItem[]) => new Set(latest.map((item) => item.id));

/**
 * What the newest shopping list says about the batches sent without an answer. It only describes what is there now,
 * and what the draft will show: an item counts as still there only while it is on the list and still bought, so one
 * the family set back to "to buy" is reported like one no longer bought. `gone` none of their items is on the list any
 * more, `present` all are still bought, `partial` some are not bought any more (listed in `gone`).
 */
export function judgeRecheck(pending: Attempt[], latest: ShoppingItem[]) {
  const byId = new Map(latest.map((item) => [item.id, item]));
  // An item a later 200 already confirmed moved is not unsure any more, so it is neither missing nor still there.
  const names = new Map(pending.flatMap((attempt) => attempt.ids.map((id, index) => [id, attempt.names[index]] as const)
    .filter(([id]) => !attempt.confirmed.includes(id))));
  const ids = [...names.keys()];
  const gone = [...names].filter(([id]) => !byId.get(id)?.completed).map(([, name]) => name);
  const kind = ids.every((id) => !byId.has(id)) ? 'gone' as const : gone.length ? 'partial' as const : 'present' as const;
  return { kind, gone };
}

/** One batch is written whole or not at all: it is settled once none of its items is on the list. */
export function settlePending(pending: Attempt[], latest: ShoppingItem[]) {
  const ids = present(latest);
  return pending.filter((attempt) => attempt.ids.some((id) => ids.has(id))).map((attempt) => ({ ...attempt, rechecked: true }));
}

/**
 * Batches that a 200 answered for (every one of their items was deleted from the shopping list) end; the others keep
 * being tracked, with the items the 200 did delete marked as confirmed.
 */
export function withoutDeleted(pending: Attempt[], deleted: ReadonlySet<string>) {
  return pending.filter((attempt) => !attempt.ids.every((id) => deleted.has(id)))
    .map((attempt) => ({ ...attempt, confirmed: [...new Set([...attempt.confirmed, ...attempt.ids.filter((id) => deleted.has(id))])] }));
}

/** The items whose transfer is still unsure: sent in a batch without an answer and not confirmed moved since. */
export function unsureIdsOf(pending: Attempt[]) {
  return new Set(pending.flatMap((attempt) => attempt.ids.filter((id) => !attempt.confirmed.includes(id))));
}

const versionOf = (item: FoodItem) => typeof item.version === 'number' && Number.isFinite(item.version) ? item.version : null;

/**
 * Which of two rows with the same ID stays: the other one only replaces `kept` when both have a valid version and its
 * version is strictly higher. A tie keeps `kept`; a missing or invalid version on either side keeps `kept` too and is
 * reported as not comparable (`uncertain`), since nothing says which one is newer.
 */
function newer(kept: FoodItem, other: FoodItem) {
  const a = versionOf(kept);
  const b = versionOf(other);
  if (a === null || b === null) return { item: kept, uncertain: true };
  return { item: b > a ? other : kept, uncertain: false };
}

/**
 * Adds the food a batch created to the inventory, at the moment the change is shown: every ID appears once (duplicates
 * already in the list are merged too), an ID already listed is only replaced by a strictly newer valid version, and an
 * ID missing from a list read after the 200 (`appliedSeq` past `seqAt200`) was deleted since, so it is not put back.
 * `onUncertain` runs when versions could not be compared, so the caller reads the list again to correct it (§3.10).
 */
export function inventoryChange(created: FoodItem[], token: ListToken, seqAt200: number, onUncertain?: () => void) {
  return (current: FoodItem[]) => {
    const readSince = token.appliedSeq > seqAt200;
    let uncertain = false;
    const merge = (into: Map<string, FoodItem>, item: FoodItem) => {
      const kept = into.get(item.id);
      if (!kept) { into.set(item.id, item); return; }
      const picked = newer(kept, item);
      uncertain ||= picked.uncertain;
      into.set(item.id, picked.item);
    };
    const byId = new Map<string, FoodItem>();
    for (const item of current) merge(byId, item);
    const fresh = new Map<string, FoodItem>();
    for (const item of created) merge(fresh, item);
    const added: FoodItem[] = [];
    for (const item of fresh.values()) {
      if (byId.has(item.id)) merge(byId, item);
      else if (!readSince) added.push(item);
    }
    if (uncertain) onUncertain?.();
    return [...added, ...byId.values()];
  };
}

/** The name a row is shown and announced by: what is typed, or the shopping item's name while it is blank. */
export const labelOf = (row: DraftRow) => row.name.trim() || row.originalName;

/** "N 份 · 乳製品", shown on the folded "數量與分類" row. */
export const summaryOf = (row: DraftRow) => `${row.quantity} ${row.unit} · ${categoryNames[knownCategory(row.category)]}`;

/** Under the date field. */
export function dateText(row: DraftRow, baseDate: string) {
  if (row.pick === 'none') return '不設到期日';
  return row.expiresAt && validDate(row.expiresAt) ? describeDate(row.expiresAt, baseDate) : '還沒設定到期日';
}

/** A row the family changed, so closing asks first. */
export const edited = (row: DraftRow) => !row.checked || Object.keys(row.touched).length > 0;

/** Up to five names, then "…等 N 件". */
export const shortList = (names: string[]) => names.length > 5 ? [...names.slice(0, 5), `…等 ${names.length} 件`] : names;
export const quoted = (names: string[]) => names.map((name) => `「${name}」`).join('');
