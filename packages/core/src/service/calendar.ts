/**
 * Reading calendars in the iCalendar (.ics) format that Google Calendar, Outlook and iCloud
 * all publish as a private link. SAM only needs to know when the business is busy, so
 * this turns events (including repeating ones) into busy time ranges. It also writes the
 * invitations SAM emails for bookings.
 */
export interface BusyBlock {
  start: Date;
  end: Date;
}

interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
}

/** Splits iCalendar text into properties, joining folded lines. */
function properties(text: string): Prop[] {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .replace(/\n[ \t]/g, '')
    .split('\n');
  const out: Prop[] = [];
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const [name = '', ...rawParams] = line.slice(0, colon).split(';');
    const params: Record<string, string> = {};
    for (const p of rawParams) {
      const eq = p.indexOf('=');
      if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '');
    }
    out.push({ name: name.toUpperCase(), params, value: line.slice(colon + 1) });
  }
  return out;
}

const offsetFormatters = new Map<string, Intl.DateTimeFormat>();

/** The time zone's offset from UTC (in minutes) at a moment. Unknown zones count as UTC. */
function offsetMinutes(date: Date, timeZone: string): number {
  let f = offsetFormatters.get(timeZone);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      });
    } catch {
      return 0;
    }
    offsetFormatters.set(timeZone, f);
  }
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
    Number(p.second),
  );
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60_000);
}

export interface WallTime {
  y: number;
  m: number;
  d: number;
  h: number;
  mi: number;
}

/** A wall-clock time in a time zone, as a real moment (daylight saving included). */
export function zonedTime(t: WallTime, timeZone: string): Date {
  const guess = Date.UTC(t.y, t.m - 1, t.d, t.h, t.mi);
  let utc = guess - offsetMinutes(new Date(guess), timeZone) * 60_000;
  // Once more, in case the guess was on the other side of a clock change.
  utc = guess - offsetMinutes(new Date(utc), timeZone) * 60_000;
  return new Date(utc);
}

/** The wall-clock time of a moment in a time zone. */
export function wallTime(date: Date, timeZone: string): WallTime {
  const local = new Date(date.getTime() + offsetMinutes(date, timeZone) * 60_000);
  return {
    y: local.getUTCFullYear(),
    m: local.getUTCMonth() + 1,
    d: local.getUTCDate(),
    h: local.getUTCHours(),
    mi: local.getUTCMinutes(),
  };
}

interface Stamp {
  wall: WallTime;
  /** 'utc', a time zone name, or 'date' for all-day. */
  zone: string;
}

function parseStamp(p: Prop | undefined, fallbackZone: string): Stamp | null {
  if (p === undefined) return null;
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?$/.exec(p.value.trim());
  if (m === null) return null;
  const wall = {
    y: Number(m[1]),
    m: Number(m[2]),
    d: Number(m[3]),
    h: Number(m[4] ?? 0),
    mi: Number(m[5] ?? 0),
  };
  if (m[4] === undefined) return { wall, zone: 'date' };
  if (m[7] === 'Z') return { wall, zone: 'utc' };
  return { wall, zone: p.params.TZID ?? fallbackZone };
}

function toDate(s: Stamp, businessZone: string): Date {
  if (s.zone === 'utc')
    return new Date(Date.UTC(s.wall.y, s.wall.m - 1, s.wall.d, s.wall.h, s.wall.mi));
  // All-day events are days in the business's own time zone.
  return zonedTime(s.wall, s.zone === 'date' ? businessZone : s.zone);
}

/** "PT1H30M", "P1D" and the like, in minutes. */
function durationMinutes(value: string): number | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
    value.trim(),
  );
  if (m === null) return null;
  const mins =
    Number(m[2] ?? 0) * 7 * 1440 +
    Number(m[3] ?? 0) * 1440 +
    Number(m[4] ?? 0) * 60 +
    Number(m[5] ?? 0) +
    Math.floor(Number(m[6] ?? 0) / 60);
  return m[1] === '-' ? -mins : mins;
}

const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

function addDays(w: WallTime, n: number): WallTime {
  const t = new Date(Date.UTC(w.y, w.m - 1, w.d + n, w.h, w.mi));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), h: w.h, mi: w.mi };
}

const dayOfWeek = (w: WallTime) => new Date(Date.UTC(w.y, w.m - 1, w.d)).getUTCDay();

/** The start times of an event's repeats (wall clock, in the event's own zone). */
function* repeats(
  start: WallTime,
  rule: string,
  window: { from: Date; to: Date; zone: string },
  toMoment: (w: WallTime) => Date,
): Generator<WallTime> {
  const untilLimit = window.to;
  const r = Object.fromEntries(
    rule.split(';').map((kv) => {
      const [k = '', v = ''] = kv.split('=');
      return [k.toUpperCase(), v];
    }),
  );
  const interval = Math.max(1, Number(r.INTERVAL ?? 1) || 1);
  const count = r.COUNT === undefined ? Infinity : Number(r.COUNT);
  const untilStamp =
    r.UNTIL === undefined
      ? null
      : parseStamp({ name: 'UNTIL', params: {}, value: r.UNTIL }, window.zone);
  const until =
    untilStamp === null
      ? untilLimit
      : new Date(
          Math.min(
            untilLimit.getTime(),
            toDate(untilStamp, window.zone).getTime() +
              (untilStamp.zone === 'date' ? 86_399_000 : 0),
          ),
        );
  const byDay = (r.BYDAY ?? '')
    .split(',')
    .map((d) => DAYS.indexOf(d.slice(-2)))
    .filter((d) => d >= 0);
  let produced = 0;
  // Without a COUNT, old repeats don't matter: jump close to the window instead of
  // walking every day since the event began.
  const ago = window.from.getTime() - toMoment(start).getTime();
  const skipDays = count === Infinity && ago > 0 ? Math.floor(ago / 86_400_000) - 1 : 0;
  const emit = function* (w: WallTime): Generator<WallTime, boolean> {
    if (produced >= count || toMoment(w) > until) return false;
    produced++;
    yield w;
    return true;
  };
  if (r.FREQ === 'DAILY') {
    for (let i = Math.max(0, Math.floor(skipDays / interval)); ; i++) {
      if (!(yield* emit(addDays(start, i * interval)))) return;
    }
  } else if (r.FREQ === 'WEEKLY') {
    const days = byDay.length === 0 ? [dayOfWeek(start)] : byDay.sort((a, b) => a - b);
    const weekStart = addDays(start, -dayOfWeek(start));
    for (let week = Math.max(0, Math.floor(skipDays / 7 / interval)); ; week++) {
      for (const day of days) {
        const w = addDays(weekStart, week * 7 * interval + day);
        if (toMoment(w) < toMoment(start)) continue;
        if (!(yield* emit(w))) return;
      }
    }
  } else if (r.FREQ === 'MONTHLY' || r.FREQ === 'YEARLY') {
    const step = r.FREQ === 'MONTHLY' ? interval : interval * 12;
    for (let i = Math.max(0, Math.floor(skipDays / 31 / step)); i < 100_000; i++) {
      const t = new Date(Date.UTC(start.y, start.m - 1 + i * step, start.d, start.h, start.mi));
      // Skip months without that day (e.g. the 31st), as calendars do.
      if (t.getUTCDate() !== start.d) continue;
      const w = {
        y: t.getUTCFullYear(),
        m: t.getUTCMonth() + 1,
        d: start.d,
        h: start.h,
        mi: start.mi,
      };
      if (!(yield* emit(w))) return;
    }
  } else {
    yield* emit(start);
  }
}

/** A time in a calendar, with the event it belongs to. */
export interface CalendarBlock extends BusyBlock {
  uid: string;
  /** Marked as free ("transparent") in the calendar. */
  free: boolean;
}

/**
 * The busy times in an .ics calendar between `from` and `to`. Free ("transparent") and
 * cancelled events don't count; repeats, exceptions and moved repeats do. Nor do the events in
 * `own`, which SAM wrote there itself.
 */
export function busyTimes(
  ics: string,
  from: Date,
  to: Date,
  businessZone = 'UTC',
  own: ReadonlySet<string> = new Set(),
): BusyBlock[] {
  return calendarBlocks(ics, from, to, businessZone)
    .filter((b) => !b.free && !own.has(b.uid))
    .map(({ start, end }) => ({ start, end }));
}

/** Every time in an .ics calendar between `from` and `to`, except cancelled ones. */
export function calendarBlocks(
  ics: string,
  from: Date,
  to: Date,
  businessZone = 'UTC',
): CalendarBlock[] {
  const props = properties(ics);
  const events: Prop[][] = [];
  let current: Prop[] | null = null;
  for (const p of props) {
    if (p.name === 'BEGIN' && p.value.toUpperCase() === 'VEVENT') current = [];
    else if (p.name === 'END' && p.value.toUpperCase() === 'VEVENT') {
      if (current !== null) events.push(current);
      current = null;
    } else if (current !== null) current.push(p);
  }
  const get = (e: Prop[], name: string) => e.find((p) => p.name === name);
  // Repeats that were moved or changed are listed separately with a RECURRENCE-ID.
  const moved = new Set<string>();
  for (const e of events) {
    const rid = parseStamp(get(e, 'RECURRENCE-ID'), businessZone);
    if (rid !== null)
      moved.add(`${get(e, 'UID')?.value ?? ''}|${String(toDate(rid, businessZone).getTime())}`);
  }
  const blocks: CalendarBlock[] = [];
  for (const e of events) {
    if (get(e, 'STATUS')?.value.toUpperCase() === 'CANCELLED') continue;
    const free = get(e, 'TRANSP')?.value.toUpperCase() === 'TRANSPARENT';
    const start = parseStamp(get(e, 'DTSTART'), businessZone);
    if (start === null) continue;
    const zone = start.zone === 'date' ? businessZone : start.zone;
    const toMoment = (w: WallTime) => toDate({ wall: w, zone: start.zone }, businessZone);
    const startAt = toMoment(start.wall);
    const end = parseStamp(get(e, 'DTEND'), businessZone);
    const dur = durationMinutes(get(e, 'DURATION')?.value ?? '');
    const lengthMs =
      end !== null
        ? toDate(end, businessZone).getTime() - startAt.getTime()
        : dur !== null
          ? dur * 60_000
          : start.zone === 'date'
            ? 86_400_000
            : 0;
    if (lengthMs <= 0) continue;
    const uid = get(e, 'UID')?.value ?? '';
    const isOverride = get(e, 'RECURRENCE-ID') !== undefined;
    const excluded = new Set<number>();
    for (const ex of e.filter((p) => p.name === 'EXDATE')) {
      for (const v of ex.value.split(',')) {
        const s = parseStamp({ ...ex, value: v }, zone);
        if (s !== null) excluded.add(toDate(s, businessZone).getTime());
      }
    }
    const rule = get(e, 'RRULE')?.value;
    const starts =
      rule === undefined || isOverride
        ? [start.wall]
        : repeats(start.wall, rule, { from, to, zone }, toMoment);
    for (const w of starts) {
      const s = toMoment(w);
      if (excluded.has(s.getTime())) continue;
      if (!isOverride && rule !== undefined && moved.has(`${uid}|${String(s.getTime())}`)) continue;
      const finish = new Date(s.getTime() + lengthMs);
      if (finish > from && s < to) blocks.push({ start: s, end: finish, uid, free });
    }
  }
  return blocks.sort((a, b) => a.start.getTime() - b.start.getTime());
}

/** Escapes text for an iCalendar property value. */
function icsText(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

const icsDate = (d: Date) =>
  d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');

/** Folds long lines at 75 bytes, as the format requires. */
function fold(line: string): string {
  const out: string[] = [];
  let rest = line;
  while (Buffer.byteLength(rest) > 75) {
    let cut = 75;
    while (Buffer.byteLength(rest.slice(0, cut)) > 75) cut--;
    out.push(rest.slice(0, cut));
    rest = ` ${rest.slice(cut)}`;
  }
  out.push(rest);
  return out.join('\r\n');
}

/** One plain event to put in the business's own calendar: nobody is invited by it. */
export function calendarEvent(input: {
  uid: string;
  start: Date;
  end: Date;
  summary: string;
  description?: string;
  location?: string;
  stamp: Date;
}): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//SAM//Bookings//EN',
    'BEGIN:VEVENT',
    `UID:${input.uid}`,
    `DTSTAMP:${icsDate(input.stamp)}`,
    `DTSTART:${icsDate(input.start)}`,
    `DTEND:${icsDate(input.end)}`,
    `SUMMARY:${icsText(input.summary)}`,
    ...(input.description === undefined ? [] : [`DESCRIPTION:${icsText(input.description)}`]),
    ...(input.location === undefined ? [] : [`LOCATION:${icsText(input.location)}`]),
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.map(fold).join('\r\n')}\r\n`;
}

/** A calendar invitation (or cancellation) that mail and calendar apps understand. */
export function invitation(input: {
  method: 'REQUEST' | 'CANCEL';
  uid: string;
  sequence: number;
  start: Date;
  end: Date;
  summary: string;
  description?: string;
  location?: string;
  organizer: { name: string; email: string };
  attendee: { name: string; email: string };
  stamp: Date;
}): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//SAM//Bookings//EN',
    `METHOD:${input.method}`,
    'BEGIN:VEVENT',
    `UID:${input.uid}`,
    `SEQUENCE:${String(input.sequence)}`,
    `DTSTAMP:${icsDate(input.stamp)}`,
    `DTSTART:${icsDate(input.start)}`,
    `DTEND:${icsDate(input.end)}`,
    `SUMMARY:${icsText(input.summary)}`,
    ...(input.description === undefined ? [] : [`DESCRIPTION:${icsText(input.description)}`]),
    ...(input.location === undefined ? [] : [`LOCATION:${icsText(input.location)}`]),
    `ORGANIZER;CN=${icsText(input.organizer.name).replace(/:/g, '')}:mailto:${input.organizer.email}`,
    `ATTENDEE;CN=${icsText(input.attendee.name).replace(/:/g, '')};ROLE=REQ-PARTICIPANT;RSVP=FALSE:mailto:${input.attendee.email}`,
    `STATUS:${input.method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.map(fold).join('\r\n')}\r\n`;
}
