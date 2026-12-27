import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { timestamp } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { addDays, businessToday, formatDate } from '../revenue/documents.js';
import { getSettings } from '../settings/settings.js';
import { listShifts } from '../team/shifts.js';
import { getUser } from '../team/users.js';
import { blockedBetween } from './blockedTimes.js';
import { getBooking, listBookings, rescheduleBooking } from './booking.js';
import { wallTime, zonedTime } from './calendar.js';
import { getFieldJob, updateFieldJob } from './fieldJobs.js';

/** Bookings, visits, shifts, blocked times and days off of the team, side by side. */
export interface WeekItem {
  kind: 'booking' | 'visit' | 'blocked' | 'off' | 'shift';
  id: string;
  /** Null: nobody yet, or the whole business. */
  userId: string | null;
  day: string;
  /** Minutes from midnight; null for the whole day. */
  from: number | null;
  until: number | null;
  title: string;
  /** At the same time as something else of the same person. */
  clash: boolean;
}
export interface TeamWeek {
  days: string[];
  people: { id: string; name: string }[];
  items: WeekItem[];
}

const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

export function teamWeek(ctx: Ctx, from?: string, count = 7): TeamWeek {
  const first = parseInput(z.iso.date().default(businessToday(ctx)), from, 'day');
  const days = Array.from({ length: Math.min(Math.max(count, 1), 7) }, (_, i) => addDays(first, i));
  const last = days.at(-1) ?? first;
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  const at = (day: string) => {
    const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
    return zonedTime({ y, m, d, h: 0, mi: 0 }, zone);
  };
  const [begin, end] = [at(first), at(addDays(last, 1))];
  const local = (iso: string) => {
    const w = wallTime(new Date(iso), zone);
    const day = new Date(Date.UTC(w.y, w.m - 1, w.d)).toISOString().slice(0, 10);
    return { day, minute: w.h * 60 + w.mi };
  };
  const items: WeekItem[] = [];
  const visits = ctx.db
    .prepare(
      `SELECT id, user_id AS userId, day, at_time AS atTime, minutes, title, booking_id AS bookingId
       FROM field_jobs WHERE day BETWEEN ? AND ? AND status <> 'cancelled'`,
    )
    .all(first, last) as { id: string; userId: string | null; day: string; atTime: string | null; minutes: number; title: string; bookingId: string | null }[]; // prettier-ignore
  const visited = new Set(visits.map((v) => v.bookingId));
  for (const v of visits) {
    const start = v.atTime === null ? null : minutes(v.atTime);
    items.push({ kind: 'visit', id: v.id, userId: v.userId, day: v.day, from: start, until: start === null ? null : start + v.minutes, title: v.title, clash: false }); // prettier-ignore
  }
  for (const b of listBookings(ctx, { from: begin, to: end, status: 'confirmed' })) {
    // Its visit is there already.
    if (visited.has(b.id)) continue;
    const s = local(b.startsAt);
    const long = (Date.parse(b.endsAt) - Date.parse(b.startsAt)) / 60_000;
    items.push({ kind: 'booking', id: b.id, userId: b.hostId, day: s.day, from: s.minute, until: s.minute + long, title: `${b.title}: ${b.name}`, clash: false }); // prettier-ignore
  }
  const people = ctx.db
    .prepare('SELECT id, name FROM users WHERE disabled_at IS NULL ORDER BY name')
    .all() as TeamWeek['people'];
  const spread = (userId: string | null) => {
    for (const b of blockedBetween(ctx, userId, begin, end)) {
      for (const day of days) {
        const [s, e] = [local(b.start), local(b.end)];
        if (day < s.day || day > e.day || (day === e.day && e.minute === 0)) continue;
        items.push({ kind: 'blocked', id: `${userId ?? 'all'}-${b.start}-${day}`, userId, day, from: day === s.day ? s.minute : 0, until: day === e.day ? e.minute : 1440, title: 'Blocked', clash: false }); // prettier-ignore
      }
    }
  };
  spread(null);
  for (const p of people) spread(p.id);
  const off = ctx.db
    .prepare('SELECT id, user_id AS userId, from_on, until_on, note FROM days_off WHERE from_on <= ? AND until_on >= ?')
    .all(last, first) as { id: string; userId: string; from_on: string; until_on: string; note: string | null }[]; // prettier-ignore
  for (const o of off)
    for (const day of days)
      if (day >= o.from_on && day <= o.until_on)
        items.push({ kind: 'off', id: o.id, userId: o.userId, day, from: null, until: null, title: o.note ?? 'Day off', clash: false }); // prettier-ignore
  for (const week of new Set([first, last]))
    for (const s of listShifts(ctx, week))
      if (days.includes(s.day) && !items.some((i) => i.kind === 'shift' && i.id === s.id))
        items.push({ kind: 'shift', id: s.id, userId: s.userId, day: s.day, from: minutes(s.start), until: minutes(s.end), title: s.note ?? 'Shift', clash: false }); // prettier-ignore
  const busy = items.filter((i) => i.kind !== 'shift');
  for (const a of busy) {
    a.clash =
      (a.kind === 'visit' || a.kind === 'booking') &&
      a.userId !== null &&
      busy.some(
        (b) =>
          b !== a &&
          b.day === a.day &&
          (b.userId === a.userId || (b.userId === null && b.kind === 'blocked')) &&
          (b.kind === 'off' ||
            (a.from !== null &&
              b.from !== null &&
              a.from < (b.until ?? 0) &&
              b.from < (a.until ?? 0))),
      );
  }
  return { days, people, items };
}

const moveSchema = z
  .object({
    kind: z.enum(['visit', 'booking']),
    id: z.string().min(1),
    userId: z.string().min(1).nullable(),
    day: z.iso.date(),
    /** Minutes from midnight; left out keeps the time. */
    from: z.number().int().min(0).max(1439).optional(),
  })
  .strict();

/** Moves a visit or a booking to another day, time or person, and tells both people. */
export function moveOnWeek(ctx: Ctx, input: z.input<typeof moveSchema>): void {
  const v = parseInput(moveSchema, input, 'move');
  if (v.userId !== null) getUser(ctx, v.userId);
  const hhmm = (m: number) =>
    `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  let before: string | null;
  let title: string;
  if (v.kind === 'visit') {
    const j = getFieldJob(ctx, v.id);
    [before, title] = [j.userId, j.title];
    updateFieldJob(ctx, v.id, {
      userId: v.userId,
      day: v.day,
      ...(v.from === undefined ? {} : { atTime: hhmm(v.from) }),
    });
  } else {
    const b = getBooking(ctx, v.id);
    [before, title] = [b.hostId, `${b.title} with ${b.name}`];
    const zone = getSettings(ctx)?.timezone ?? 'UTC';
    const was = wallTime(new Date(b.startsAt), zone);
    const m = v.from ?? was.h * 60 + was.mi;
    const [y = 0, mo = 1, d = 1] = v.day.split('-').map(Number);
    const start = zonedTime({ y, m: mo, d, h: Math.floor(m / 60), mi: m % 60 }, zone).toISOString();
    ctx.db.transaction(() => {
      if (v.userId !== b.hostId) {
        ctx.db
          .prepare('UPDATE bookings SET host_id = ?, updated_at = ? WHERE id = ?')
          .run(v.userId, timestamp(ctx), v.id);
      }
      if (start !== b.startsAt) rescheduleBooking(ctx, v.id, start, { agreed: true });
    })();
  }
  for (const userId of new Set([before, v.userId])) {
    if (userId === null || userId === ctx.actor?.id) continue;
    recordEvent(ctx, {
      type: 'schedule.changed',
      anonymousId: `schedule:${userId}`,
      source: 'system',
      properties: {
        userId,
        says:
          userId === v.userId
            ? `“${title}” is yours on ${formatDate(v.day)}${v.from === undefined ? '' : ` at ${hhmm(v.from)}`}`
            : `“${title}” went to ${v.userId === null ? 'nobody yet' : getUser(ctx, v.userId).name}`,
      },
    });
  }
}
