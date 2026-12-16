import { expect, test } from 'vitest';
import { shelfLifeRules, suggestFor } from './shelfLifeRules';

test.each([
  ['鮮奶', { word: '鮮奶', days: 7, category: 'dairy', location: 'fridge' }],
  ['雞蛋', { word: '雞蛋', days: 21, category: 'protein', location: 'fridge' }],
  ['有機菠菜', { word: '菠菜', days: 3, category: 'vegetable', location: 'fridge' }],
  ['板豆腐', { word: '豆腐', days: 2, category: 'protein', location: 'fridge' }],
])('%s gets the suggestion of the rule that contains it', (name, suggestion) => {
  expect(suggestFor(name)).toEqual(suggestion);
});

test('names without a keyword and empty names get no suggestion', () => {
  expect(suggestFor('白米')).toBeNull();
  expect(suggestFor('')).toBeNull();
});

test('a name that matches several rules takes the first rule', () => {
  // 「鮮奶蛋糕」 contains both 鮮奶 (dairy, first rule) and 蛋 (protein, second rule).
  expect(suggestFor('鮮奶蛋糕')).toMatchObject({ word: '鮮奶', category: 'dairy', days: 7 });
});

test('every rule keeps food in the fridge and no rule suggests a unit', () => {
  expect(shelfLifeRules).toHaveLength(4);
  for (const rule of shelfLifeRules) {
    expect(rule.location).toBe('fridge');
    expect(rule).not.toHaveProperty('unit');
  }
});
