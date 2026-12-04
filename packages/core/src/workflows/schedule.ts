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

function validZone(timeZone: string | undefined): string {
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
