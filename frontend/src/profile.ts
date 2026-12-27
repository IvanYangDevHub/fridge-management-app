/** #65: the five warm food portraits the backend accepts (#64), in the order the picker shows them. */
export const AVATARS = [
  { id: 'onigiri', name: '飯糰' },
  { id: 'milk', name: '鮮奶' },
  { id: 'egg', name: '雞蛋' },
  { id: 'tomato', name: '番茄' },
  { id: 'cabbage', name: '高麗菜' },
] as const;
export type AvatarId = typeof AVATARS[number]['id'];
export const isAvatarId = (value: unknown): value is AvatarId => AVATARS.some((avatar) => avatar.id === value);

/** Lengths count Unicode code points, as the backend's EnumerateRunes() does (an emoji is one, not two UTF-16 units). */
export const codePoints = (value: string) => Array.from(value).length;

/**
 * The longest a value of `max` code points can be in UTF-16. HTML maxlength counts UTF-16 units, so it only keeps
 * pasted novels out; the real limit is checked in code points before saving, without cutting anything off.
 */
export const utf16Room = (max: number) => max * 2;

export const INVALID_CHARACTERS = '請移除換行或無效字元。';
export const DISPLAY_NAME_ERROR = '請輸入顯示名稱（1–40 字）。';
export const HOUSEHOLD_NAME_ERROR = '請輸入家庭名稱（1–100 字）。';
export const ROLE_LABEL_ERROR = '角色標籤最多 20 字。';

export type TextRule = { min: number; max: number; message: string };
export const DISPLAY_NAME: TextRule = { min: 1, max: 40, message: DISPLAY_NAME_ERROR };
export const HOUSEHOLD_NAME: TextRule = { min: 1, max: 100, message: HOUSEHOLD_NAME_ERROR };
export const ROLE_LABEL: TextRule = { min: 0, max: 20, message: ROLE_LABEL_ERROR };

/** Why a single-line value cannot be saved after trimming, or '' when it can. */
export function textError(value: string, rule: TextRule) {
  const trimmed = value.trim();
  if (/[\r\n\u0000]/.test(trimmed)) return INVALID_CHARACTERS;
  const length = codePoints(trimmed);
  return length < rule.min || length > rule.max ? rule.message : '';
}

/** A display name the backend would keep as it is. */
export const isDisplayName = (value: unknown): value is string => typeof value === 'string' && textError(value, DISPLAY_NAME) === '';
/** A household name the backend would keep as it is. */
export const isHouseholdName = (value: unknown): value is string => typeof value === 'string' && textError(value, HOUSEHOLD_NAME) === '';
/** A role label as #64 answers it: null when cleared, otherwise 0–20 code points on one line. */
export const isRoleLabel = (value: unknown): value is string | null => value === null
  || typeof value === 'string' && textError(value, ROLE_LABEL) === '';
/** A household role as the backend names it. */
export const isRole = (value: unknown): value is 'owner' | 'member' => value === 'owner' || value === 'member';
