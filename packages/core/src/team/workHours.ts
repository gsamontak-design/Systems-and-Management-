import { z } from 'zod';
import { hot, timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { wallTime } from '../service/calendar.js';
import { getSettings } from '../settings/settings.js';
import { smallPicture } from '../util/picture.js';
import { getUser, requireTeamManager, type User } from './users.js';

/**
 * When each person works: hours for each day of the week, and days off. Bookings, visits and
 * new leads follow them. Someone without hours of their own works whenever the business does.
 */
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const span = z
  .object({
    start: z.string().regex(TIME),
    end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/),
  })
  .strict()
  .refine((h) => h.start < h.end, 'the day must end after it starts');
/** Seven days, Sunday first; null is a day they do not work. */
const weekSchema = z.array(span.nullable()).length(7);
export type WorkWeek = z.output<typeof weekSchema>;

export interface DayOff {
  id: string;
  userId: string;
  from: string;
  until: string;
  note: string | null;
}

/** People change their own; for someone else it takes a team manager. */
export function selfOrManager(ctx: Ctx, userId: string): User {
  if (ctx.actor?.kind !== 'user' || ctx.actor.id !== userId) requireTeamManager(ctx);
  return getUser(ctx, userId);
}

export function getWorkWeek(ctx: Ctx, userId: string): WorkWeek | null {
  const row = hot(ctx, 'SELECT work_hours FROM users WHERE id = ?').get(userId) as
    { work_hours: string | null } | undefined;
  return row?.work_hours == null ? null : (JSON.parse(row.work_hours) as WorkWeek);
}

export function setWorkWeek(ctx: Ctx, userId: string, week: unknown): WorkWeek | null {
  selfOrManager(ctx, userId);
  const v = parseInput(weekSchema.nullable(), week, 'working hours');
  ctx.db
    .prepare('UPDATE users SET work_hours = ?, updated_at = ? WHERE id = ?')
    .run(v === null ? null : JSON.stringify(v), timestamp(ctx), userId);
  return v;
}

const dayOffSchema = z
  .object({
    from: z.iso.date(),
    until: z.iso.date(),
    note: z.string().trim().min(1).max(200).nullish(),
  })
  .strict()
  .refine((v) => v.from <= v.until, {
    error: 'the last day off must not be before the first',
    path: ['until'],
  });

export function addDayOff(ctx: Ctx, userId: string, input: z.input<typeof dayOffSchema>): DayOff {
  selfOrManager(ctx, userId);
  const v = parseInput(dayOffSchema, input, 'days off');
  const id = ctx.newId();
  ctx.db
    .prepare('INSERT INTO days_off (id, user_id, from_on, until_on, note) VALUES (?, ?, ?, ?, ?)')
    .run(id, userId, v.from, v.until, v.note ?? null);
  return { id, userId, from: v.from, until: v.until, note: v.note ?? null };
}

export function removeDayOff(ctx: Ctx, id: string): void {
  const owner = ctx.db.prepare('SELECT user_id FROM days_off WHERE id = ?').pluck().get(id) as
    string | undefined;
  if (owner === undefined) throw notFound('Day off', id);
  selfOrManager(ctx, owner);
  ctx.db.prepare('DELETE FROM days_off WHERE id = ?').run(id);
}

/** Days off that are not over yet, soonest first. */
export function listDaysOff(ctx: Ctx, userId?: string): DayOff[] {
  return ctx.db
    .prepare(
      `SELECT id, user_id AS userId, from_on AS "from", until_on AS until, note FROM days_off
       WHERE until_on >= ? AND (? IS NULL OR user_id = ?) ORDER BY from_on, id`,
    )
    .all(timestamp(ctx).slice(0, 10), userId ?? null, userId ?? null) as DayOff[];
}

const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/**
 * Whether someone works on a day (YYYY-MM-DD), and all the way from minute `from` to minute
 * `until` of it when those are given.
 */
export function worksOn(
  ctx: Ctx,
  userId: string,
  day: string,
  at?: { from: number; until: number },
): boolean {
  const off = hot(
    ctx,
    'SELECT 1 FROM days_off WHERE user_id = ? AND from_on <= ? AND until_on >= ?',
  ).get(userId, day, day);
  if (off !== undefined) return false;
  const shifts = shiftsOn(ctx, userId, day);
  if (shifts !== null) {
    return shifts.some(
      (s) => at === undefined || (at.from >= minutes(s.start) && at.until <= minutes(s.end)),
    );
  }
  const week = getWorkWeek(ctx, userId);
  if (week === null) return true;
  const hours = week[new Date(`${day}T00:00:00Z`).getUTCDay()] ?? null;
  if (hours === null) return false;
  return at === undefined || (at.from >= minutes(hours.start) && at.until <= minutes(hours.end));
}

/** The same for two moments, in the business's time zone. */
export function worksBetween(ctx: Ctx, userId: string, start: Date, end: Date): boolean {
  const w = wallTime(start, getSettings(ctx)?.timezone ?? 'UTC');
  const day = new Date(Date.UTC(w.y, w.m - 1, w.d)).toISOString().slice(0, 10);
  const from = w.h * 60 + w.mi;
  const until = from + (end.getTime() - start.getTime()) / 60_000;
  return worksOn(ctx, userId, day, { from, until });
}

export function setPhoto(ctx: Ctx, userId: string, photo: string | null): void {
  selfOrManager(ctx, userId);
  const v = parseInput(smallPicture.nullable(), photo, 'photo');
  ctx.db
    .prepare('UPDATE users SET photo = ?, updated_at = ? WHERE id = ?')
    .run(v, timestamp(ctx), userId);
}
export const getPhoto = (ctx: Ctx, userId: string): string | null =>
  (ctx.db.prepare('SELECT photo FROM users WHERE id = ?').pluck().get(userId) as
    string | null | undefined) ?? null;

/** The shifts of a day for someone, or null in a week (from Monday) where they have none planned. */
function shiftsOn(ctx: Ctx, userId: string, day: string): { start: string; end: string }[] | null {
  const week = hot(
    ctx,
    `SELECT day, start_at AS start, end_at AS "end" FROM shifts
     WHERE user_id = ? AND day BETWEEN date(?, 'weekday 0', '-6 days') AND date(?, 'weekday 0')`,
  ).all(userId, day, day) as { day: string; start: string; end: string }[];
  return week.length === 0 ? null : week.filter((s) => s.day === day);
}
