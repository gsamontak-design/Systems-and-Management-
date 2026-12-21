import type { Settings } from '../settings/settings.js';

/**
 * Time that counts towards service targets. With business hours set, only those hours count
 * (in the business's time zone, daylight saving included), and closed days never do;
 * otherwise every minute counts, closed days too.
 */
export type BusinessHours = NonNullable<Settings['businessHours']>;

const MINUTE = 60_000;
const DAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        weekday: 'short',
        hour: 'numeric',
        minute: 'numeric',
        hourCycle: 'h23',
      });
    } catch {
      f = formatter('UTC');
    }
    formatters.set(timeZone, f);
  }
  return f;
}

/** The date, day of week and minutes since midnight, in the time zone. */
function local(date: Date, timeZone: string): { date: string; day: number; minutes: number } {
  const parts = formatter(timeZone).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '0';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    day: DAY_INDEX[get('weekday')] ?? 0,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

/** The dates the business is closed (holidays), as YYYY-MM-DD in its own time zone. */
export const closedDates = (settings: Settings | null): ReadonlySet<string> =>
  new Set(settings?.closedDays?.map((d) => d.date));

const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/**
 * Walks forward from `from`, a whole hour at most per step (time zones change on the hour),
 * calling `use` with each stretch of open time. Stops when `use` returns true.
 */
function walk(
  from: Date,
  hours: BusinessHours,
  timeZone: string,
  closed: ReadonlySet<string>,
  use: (start: number, minutes: number) => boolean,
): void {
  const open = toMinutes(hours.start);
  const close = toMinutes(hours.end);
  let t = Math.floor(from.getTime() / MINUTE) * MINUTE;
  // At most a year of steps, so bad settings can never loop forever.
  for (let i = 0; i < 366 * 48; i++) {
    const { date, day, minutes } = local(new Date(t), timeZone);
    const works = hours.days.includes(day) && !closed.has(date);
    const toHour = 60 - (minutes % 60);
    if (works && minutes >= open && minutes < close) {
      const span = Math.min(close - minutes, toHour);
      if (use(t, span)) return;
      t += span * MINUTE;
    } else if (works && minutes < open) {
      t += Math.min(open - minutes, toHour) * MINUTE;
    } else {
      t += toHour * MINUTE;
    }
  }
}

/** The moment `minutes` of working time after `from`. */
export function addWorkingMinutes(
  from: Date,
  minutes: number,
  hours: BusinessHours | undefined,
  timeZone = 'UTC',
  closed: ReadonlySet<string> = new Set(),
): Date {
  if (hours === undefined) return new Date(from.getTime() + minutes * MINUTE);
  let left = minutes;
  let result = new Date(from);
  walk(from, hours, timeZone, closed, (start, span) => {
    const take = Math.min(left, span);
    left -= take;
    result = new Date(start + take * MINUTE);
    return left <= 0;
  });
  return result;
}

/** Working minutes between two moments (0 if `to` is not after `from`). */
export function workingMinutesBetween(
  from: Date,
  to: Date,
  hours: BusinessHours | undefined,
  timeZone = 'UTC',
  closed: ReadonlySet<string> = new Set(),
): number {
  if (to <= from) return 0;
  if (hours === undefined) return Math.floor((to.getTime() - from.getTime()) / MINUTE);
  let total = 0;
  const end = to.getTime();
  walk(from, hours, timeZone, closed, (start, span) => {
    if (start >= end) return true;
    total += Math.min(span, Math.floor((end - start) / MINUTE));
    return start + span * MINUTE >= end;
  });
  return total;
}
