import type { ReactNode } from 'react';
import { safeFood, type FoodItem, type Location } from './inventoryApi';
import type { Lists } from './Shell';

export const locationNames: Record<Location, string> = { fridge: '冷藏', freezer: '冷凍', pantry: '常溫' };
export const units = ['份', '個', '包', '瓶', '盒', '公克'];
export const categoryNames: Record<string, string> = { other: '其他', vegetable: '蔬菜', fruit: '水果', protein: '肉蛋豆', dairy: '乳製品', staple: '主食', seasoning: '調味料' };
export const shelfLife = [
  { words: ['牛奶', '鮮奶', '優格'], days: 7, category: 'dairy' },
  { words: ['雞蛋', '蛋'], days: 21, category: 'protein' },
  { words: ['青江菜', '菠菜', '青菜', '高麗菜'], days: 3, category: 'vegetable' },
  { words: ['雞肉', '豬肉', '魚', '豆腐'], days: 2, category: 'protein' },
];
export const localDate = (date = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
const dayOffset = (date: string) => Math.round((Date.parse(`${date}T00:00:00+08:00`) - Date.parse(`${localDate()}T00:00:00+08:00`)) / 86400000);

export function expiry(item: FoodItem) {
  if (!item.expiresAt) return { label: '正常', rank: 4, className: '' };
  const days = dayOffset(item.expiresAt);
  if (days < 0) return { label: '已過期', rank: 0, className: 'expired' };
  if (days === 0) return { label: '今天到期', rank: 1, className: 'today' };
  if (days <= 3) return { label: '3 天內到期', rank: 2, className: 'soon' };
  return { label: '正常', rank: 3, className: '' };
}

/** Active food, most urgent first (then by expiry date). */
export const activeFood = (items: FoodItem[]) => items.filter((item) => item.status !== 'consumed').map(safeFood)
  .sort((a, b) => expiry(a).rank - expiry(b).rank || (a.expiresAt || '9999').localeCompare(b.expiresAt || '9999'));

export function suggestRecipe(active: FoodItem[], urgent: FoodItem[]) {
  const recipe = active.some((item) => item.name.includes('蛋')) && active.some((item) => item.category === 'vegetable')
    ? { title: '快手蔬菜烘蛋', missing: ['鹽', '食用油'] }
    : active.some((item) => item.category === 'dairy') ? { title: '鮮奶食材濃湯', missing: ['洋蔥', '鹽'] } : { title: '冰箱清爽快炒', missing: ['蒜頭', '食用油'] };
  return {
    title: recipe.title,
    use: (urgent.length ? urgent : active).slice(0, 3).map((item) => item.name).join('、'),
    missing: recipe.missing.filter((ingredient) => !active.some((item) => item.name === ingredient)),
  };
}

export function FoodRow({ item, className, children }: { item: FoodItem; className: string; children: ReactNode }) {
  const status = expiry(item);
  return <li className={className}>
    <div className="body">
      <div className="name"><strong>{item.name}</strong><span className={`status ${status.className}`}>{status.label}</span></div>
      <p className="meta">{item.quantity} {item.unit} · {locationNames[item.location]} · {Object.hasOwn(categoryNames, item.category) ? categoryNames[item.category] : '其他'} · {item.expiresAt ? <span className="nowrap">{item.expiresAt}</span> : '未設定到期日'}</p>
    </div>
    {children}
  </li>;
}

export function ConsumeButton({ lists, item }: { lists: Lists; item: FoodItem }) {
  const { entries, pending, update } = lists.inventory;
  return <button className="btn secondary" disabled={pending} aria-label={`已用完 ${item.name}`}
    onClick={() => void update(entries.map((entry) => entry.id === item.id ? { ...entry, status: 'consumed' } : entry))}>已用完</button>;
}
