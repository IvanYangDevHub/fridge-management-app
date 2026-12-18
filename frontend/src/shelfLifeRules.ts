import type { Location } from './inventoryApi';

/** A shelf-life hint for food whose name contains one of the rule's words. */
export type ShelfLifeRule = { words: string[]; days: number; category: string; location: Location };
export type Suggestion = { word: string; days: number; category: string; location: Location };

/** Checked in order; the first rule with a word inside the food name wins. */
export const shelfLifeRules: ShelfLifeRule[] = [
  { words: ['牛奶', '鮮奶', '優格'], days: 7, category: 'dairy', location: 'fridge' },
  { words: ['雞蛋', '蛋'], days: 21, category: 'protein', location: 'fridge' },
  { words: ['青江菜', '菠菜', '青菜', '高麗菜'], days: 3, category: 'vegetable', location: 'fridge' },
  { words: ['雞肉', '豬肉', '魚', '豆腐'], days: 2, category: 'protein', location: 'fridge' },
];

export function suggestFor(name: string): Suggestion | null {
  for (const { words, days, category, location } of shelfLifeRules) {
    const word = words.find((entry) => name.includes(entry));
    if (word) return { word, days, category, location };
  }
  return null;
}
