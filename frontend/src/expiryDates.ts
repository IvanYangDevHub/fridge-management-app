/** Calendar arithmetic on `YYYY-MM-DD` strings (Taiwan dates; see `localDate`). */
export type QuickPick = '3d' | '1w' | '1m' | 'custom' | 'none';

const parts = (date: string) => date.split('-').map(Number) as [number, number, number];
const format = (time: number) => new Date(time).toISOString().slice(0, 10);
const utc = (date: string) => Date.UTC(parts(date)[0], parts(date)[1] - 1, parts(date)[2]);

export const addDays = (date: string, days: number) => format(utc(date) + days * 86_400_000);
export const daysBetween = (from: string, to: string) => Math.round((utc(to) - utc(from)) / 86_400_000);

/** Same day next month; months without that day use their last day (1/31 → 2/28). */
export function addMonth(date: string) {
  const [year, month, day] = parts(date);
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return format(Date.UTC(year, month, Math.min(day, lastDay)));
}

export function quickDate(pick: '3d' | '1w' | '1m', today: string) {
  return pick === '3d' ? addDays(today, 3) : pick === '1w' ? addDays(today, 7) : addMonth(today);
}

export function pickFor(date: string | null, today: string): QuickPick {
  if (!date) return 'none';
  return (['3d', '1w', '1m'] as const).find((pick) => quickDate(pick, today) === date) ?? 'custom';
}

const weekday = new Intl.DateTimeFormat('zh-TW', { timeZone: 'UTC', weekday: 'narrow' });

export function describeDate(date: string, today: string) {
  const [, month, day] = parts(date);
  const offset = daysBetween(today, date);
  const relative = offset === 0 ? '今天' : offset > 0 ? `${offset} 天後` : `已過期 ${-offset} 天`;
  return `${month}月${day}日（${weekday.format(utc(date))}），${relative}`;
}
