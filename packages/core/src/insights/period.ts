import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';

/** Named date ranges that reports, attribution and dashboards understand. */
export const PERIODS = [
  'today',
  'last_7_days',
  'last_30_days',
  'last_90_days',
  'this_month',
  'last_month',
  'this_quarter',
  'this_year',
  'last_year',
  'all_time',
] as const;
export type PeriodName = (typeof PERIODS)[number];

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const periodSchema = z
  .object({
    period: z.enum(PERIODS).optional(),
    from: z.string().regex(DAY_PATTERN, 'use YYYY-MM-DD').optional(),
    to: z.string().regex(DAY_PATTERN, 'use YYYY-MM-DD').optional(),
  })
  .strict()
  .refine((v) => v.period === undefined || (v.from === undefined && v.to === undefined), {
    error: 'give a period or from/to dates, not both',
  })
  .refine((v) => v.from === undefined || v.to === undefined || v.from <= v.to, {
    error: 'from must not be after to',
  });

export type PeriodInput = z.input<typeof periodSchema>;

export interface Period {
  /** Inclusive start, as an ISO timestamp. */
  start: string;
  /** Exclusive end, as an ISO timestamp. */
  end: string;
  label: string;
}

const day = (d: Date) => d.toISOString().slice(0, 10);
const utc = (y: number, m: number, dd = 1) => new Date(Date.UTC(y, m, dd));

/**
 * The period to put next to one that ends today or earlier: the calendar one before it (as far
 * into it as this one has got), or as many days just before. Null for all time.
 */
export function periodBefore(input: PeriodInput, now: Period): Period | null {
  const name = input.period;
  if (name === 'all_time' || (name === undefined && input.from === undefined)) return null;
  const start = new Date(now.start);
  const y = start.getUTCFullYear();
  const m = start.getUTCMonth();
  const months: Partial<Record<PeriodName, number>> = {
    this_month: 1,
    last_month: 1,
    this_quarter: 3,
    this_year: 12,
    last_year: 12,
  };
  const length = Date.parse(now.end) - start.getTime();
  const back = name === undefined ? undefined : months[name];
  const from = back === undefined ? new Date(start.getTime() - length) : utc(y, m - back);
  const whole = name === 'last_month' || name === 'last_year';
  const to = whole ? start : new Date(Math.min(from.getTime() + length, start.getTime()));
  return {
    start: from.toISOString(),
    end: to.toISOString(),
    label: `${day(from)} to ${day(new Date(to.getTime() - 86_400_000))}`,
  };
}

/** Turns a named period or from/to days (both inclusive) into exact start and end times. */
export function resolvePeriod(
  ctx: Ctx,
  input: PeriodInput = {},
  fallback: PeriodName = 'last_30_days',
): Period {
  const v = parseInput(periodSchema, input, 'period');
  const now = ctx.now();
  const today = utc(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const tomorrow = new Date(today.getTime() + 86_400_000);
  if (v.from !== undefined || v.to !== undefined) {
    const start = v.from ?? '2000-01-01';
    const endDay =
      v.to === undefined ? tomorrow : new Date(Date.parse(`${v.to}T00:00:00Z`) + 86_400_000);
    return {
      start: `${start}T00:00:00.000Z`,
      end: endDay.toISOString(),
      label: `${start} to ${v.to ?? day(today)}`,
    };
  }
  const name = v.period ?? fallback;
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  const back = (days: number) => new Date(tomorrow.getTime() - days * 86_400_000);
  const ranges: Record<PeriodName, [Date, Date]> = {
    today: [today, tomorrow],
    last_7_days: [back(7), tomorrow],
    last_30_days: [back(30), tomorrow],
    last_90_days: [back(90), tomorrow],
    this_month: [utc(y, m), tomorrow],
    last_month: [utc(y, m - 1), utc(y, m)],
    this_quarter: [utc(y, m - (m % 3)), tomorrow],
    this_year: [utc(y, 0), tomorrow],
    last_year: [utc(y - 1, 0), utc(y, 0)],
    all_time: [new Date(Date.UTC(2000, 0, 1)), tomorrow],
  };
  const [start, end] = ranges[name];
  return { start: start.toISOString(), end: end.toISOString(), label: name.replaceAll('_', ' ') };
}
