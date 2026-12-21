import { z } from 'zod';
import { wallTime, zonedTime } from '../service/calendar.js';

/**
 * When a scheduled automation runs (like n8n's Schedule Trigger): every hour, day, week or
 * month at a time of day, in the business's own time zone. Each run starts everyone in a
 * list.
 */
export const SCHEDULE_EVERY = ['hour', 'day', 'week', 'month'] as const;

export const scheduleTrigger = z
  .object({
    type: z.literal('schedule'),
    every: z.enum(SCHEDULE_EVERY),
    /** Time of day, "HH:MM" (24 hours). For "hour", only the minutes count. Default 09:00. */
    at: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'a time like 09:00')
      .optional(),
    /** For "week": 0 is Sunday … 6 is Saturday. Default Monday. */
    weekday: z.number().int().min(0).max(6).optional(),
    /** For "month": the day, 1 to 28 so it happens every month. Default 1. */
    dayOfMonth: z.number().int().min(1).max(28).optional(),
    /** The list whose people each run starts. */
    segmentId: z.string().min(1),
  })
  .strict();
export type ScheduleTrigger = z.infer<typeof scheduleTrigger>;

/** The zone, or UTC when it is missing or not a real one. */
export function validZone(timeZone: string | undefined): string {
  if (timeZone === undefined) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return timeZone;
  } catch {
    return 'UTC';
  }
}

/** The first time the schedule runs after `after`. */
export function nextRun(trigger: ScheduleTrigger, after: Date, timeZoneSetting?: string): Date {
  const timeZone = validZone(timeZoneSetting);
  const [hh, mm] = (trigger.at ?? '09:00').split(':').map(Number) as [number, number];
  const now = wallTime(after, timeZone);
  if (trigger.every === 'hour') {
    // This hour at the minutes asked for, or the next hour.
    const candidate = zonedTime({ ...now, mi: mm }, timeZone);
    return candidate > after ? candidate : new Date(candidate.getTime() + 3_600_000);
  }
  // Walk forward day by day (at most about two months) to the first matching day.
  for (let i = 0; i < 70; i += 1) {
    const day = new Date(Date.UTC(now.y, now.m - 1, now.d + i));
    const y = day.getUTCFullYear();
    const m = day.getUTCMonth() + 1;
    const d = day.getUTCDate();
    const weekday = day.getUTCDay();
    const matches =
      trigger.every === 'day' ||
      (trigger.every === 'week' && weekday === (trigger.weekday ?? 1)) ||
      (trigger.every === 'month' && d === (trigger.dayOfMonth ?? 1));
    if (!matches) continue;
    const at = zonedTime({ y, m, d, h: hh, mi: mm }, timeZone);
    if (at > after) return at;
  }
  /* v8 ignore next -- every schedule matches within 70 days */
  throw new Error('no next run found');
}

/** Plain words for a schedule, e.g. "every Monday at 09:00". */
export function describeSchedule(trigger: ScheduleTrigger): string {
  const at = trigger.at ?? '09:00';
  switch (trigger.every) {
    case 'hour':
      return `every hour at ${at.slice(3)} past`;
    case 'day':
      return `every day at ${at}`;
    case 'week':
      return `every ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][trigger.weekday ?? 1] ?? 'Monday'} at ${at}`;
    case 'month':
      return `on day ${String(trigger.dayOfMonth ?? 1)} of every month at ${at}`;
  }
}

/**
 * A date in each person's record (like HubSpot's date-based workflows and Salesforce's
 * scheduled paths): starts each person on the day their date field comes round, or a
 * number of days before or after it, at a time of day. With `yearly`, the year is ignored
 * (birthdays, anniversaries, yearly renewals).
 */
export const dateTrigger = z
  .object({
    type: z.literal('date'),
    /** A custom date field on contacts, e.g. "custom.renewal_date". */
    field: z.string().regex(/^custom\.[a-z][a-z0-9_]{0,62}$/, 'a custom date field'),
    /** Days before the date (negative: days after). 0 is on the day. */
    daysBefore: z.number().int().min(-365).max(365).optional(),
    yearly: z.boolean().optional(),
    at: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'a time like 09:00')
      .optional(),
  })
  .strict();
export type DateTrigger = z.infer<typeof dateTrigger>;

/**
 * The "Wait until a date" step: a fixed date or a date field, moved by some days, at a time
 * of day in the business's time zone. `ifPassed` is what happens when that moment is already
 * over, or the field is empty: carry on with the next step, or leave the automation.
 */
export const waitUntilSettings = {
  date: z.iso.date('a date like 2027-01-31').optional(),
  field: dateTrigger.shape.field.optional(),
  /** Days after the date (negative: before). */
  offsetDays: z.number().int().min(-365).max(365).optional(),
  at: dateTrigger.shape.at,
  ifPassed: z.enum(['continue', 'leave']),
};
export interface WaitUntil {
  date?: string | undefined;
  field?: string | undefined;
  offsetDays?: number | undefined;
  at?: string | undefined;
}

/** The moment to wait for, or null when the person's date field is empty. */
export function waitUntilMoment(
  w: WaitUntil,
  custom: Record<string, unknown>,
  timeZoneSetting?: string,
): Date | null {
  const date = w.date ?? custom[(w.field ?? '').slice(7)];
  if (typeof date !== 'string') return null;
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const day = new Date(Date.UTC(y, m - 1, d + (w.offsetDays ?? 0)));
  const [h, mi] = (w.at ?? '09:00').split(':').map(Number) as [number, number];
  return zonedTime(
    { y: day.getUTCFullYear(), m: day.getUTCMonth() + 1, d: day.getUTCDate(), h, mi },
    validZone(timeZoneSetting),
  );
}

/** The day's check runs daily at the trigger's time. */
export const dateCheckSchedule = (t: DateTrigger): ScheduleTrigger => ({
  type: 'schedule',
  every: 'day',
  at: t.at ?? '09:00',
  segmentId: '-',
});

/**
 * The date field values ("YYYY-MM-DD", or "MM-DD" when yearly) that are due on `when`. In a
 * year without 29 February, those dates come round on the 28th.
 */
export function dueDateKeys(t: DateTrigger, when: Date, timeZoneSetting?: string): string[] {
  const now = wallTime(when, validZone(timeZoneSetting));
  const d = new Date(Date.UTC(now.y, now.m - 1, now.d + (t.daysBefore ?? 0)));
  const iso = d.toISOString().slice(0, 10);
  if (t.yearly !== true) return [iso];
  const leap = new Date(Date.UTC(d.getUTCFullYear(), 1, 29)).getUTCMonth() === 1;
  return iso.slice(5) === '02-28' && !leap ? ['02-28', '02-29'] : [iso.slice(5)];
}

/** Plain words, e.g. "3 days before each person's Renewal date, at 09:00, every year". */
export function describeDateTrigger(t: DateTrigger, fieldLabel?: string): string {
  const n = t.daysBefore ?? 0;
  const days = (k: number) => `${String(k)} day${k === 1 ? '' : 's'}`;
  const when = n === 0 ? 'on' : n > 0 ? `${days(n)} before` : `${days(-n)} after`;
  return `${when} each person's ${fieldLabel ?? t.field.slice(7)}, at ${t.at ?? '09:00'}${
    t.yearly === true ? ', every year' : ''
  }`;
}
