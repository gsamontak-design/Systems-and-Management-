/** Named stretches of days, for "closes next month" and the like. */
export const DATE_RANGES = [
  'last_week',
  'this_week',
  'next_week',
  'last_month',
  'this_month',
  'next_month',
  'last_quarter',
  'this_quarter',
  'next_quarter',
  'last_year',
  'this_year',
  'next_year',
] as const;
export type DateRangeName = (typeof DATE_RANGES)[number];

const MONTHS: Record<string, number> = { month: 1, quarter: 3, year: 12 };

/** The first and last day ("YYYY-MM-DD") of a named range around `today`. Weeks start on Monday. */
export function dateRange(name: DateRangeName, today: string): { from: string; to: string } {
  const [which = '', unit = ''] = name.split('_');
  const step = which === 'last' ? -1 : which === 'next' ? 1 : 0;
  const now = new Date(`${today}T00:00:00Z`);
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const day = (month: number, d: number) =>
    new Date(Date.UTC(y, month, d)).toISOString().slice(0, 10);
  const size = MONTHS[unit];
  if (size === undefined) {
    const monday = now.getUTCDate() - ((now.getUTCDay() + 6) % 7) + 7 * step;
    return { from: day(m, monday), to: day(m, monday + 6) };
  }
  const first = m - (m % size) + size * step;
  return { from: day(first, 1), to: day(first + size, 0) };
}
