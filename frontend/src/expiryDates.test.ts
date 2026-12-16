import { expect, test } from 'vitest';
import { addDays, addMonth, describeDate, pickFor, quickDate } from './expiryDates';

test('quick picks count from the given Taiwan date', () => {
  expect(quickDate('3d', '2026-12-17')).toBe('2026-12-20');
  expect(quickDate('1w', '2026-12-29')).toBe('2027-01-05');
  expect(quickDate('1m', '2026-12-17')).toBe('2027-01-17');
});

test('one month after the 31st lands on the last day of a shorter month', () => {
  expect(addMonth('2027-01-31')).toBe('2027-02-28');
  expect(addMonth('2028-01-31')).toBe('2028-02-29');
  expect(addMonth('2026-03-31')).toBe('2026-04-30');
  expect(addMonth('2026-12-31')).toBe('2027-01-31');
});

test('adding days crosses month and leap-year boundaries', () => {
  expect(addDays('2028-02-27', 3)).toBe('2028-03-01');
  expect(addDays('2026-11-22', 21)).toBe('2026-12-13');
});

test('a date selects the quick pick it equals, otherwise custom, and no date selects none', () => {
  const today = '2027-01-31';
  expect(pickFor('2027-02-03', today)).toBe('3d');
  expect(pickFor('2027-02-07', today)).toBe('1w');
  expect(pickFor('2027-02-28', today)).toBe('1m');
  expect(pickFor('2027-02-02', today)).toBe('custom');
  expect(pickFor(null, today)).toBe('none');
});

test('the date description says the weekday and how far away it is', () => {
  expect(describeDate('2026-12-24', '2026-12-17')).toBe('12月24日（四），7 天後');
  expect(describeDate('2026-12-17', '2026-12-17')).toBe('12月17日（四），今天');
  expect(describeDate('2026-12-15', '2026-12-17')).toBe('12月15日（二），已過期 2 天');
});
