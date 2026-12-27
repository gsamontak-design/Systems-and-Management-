import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { addDays, formatDate } from '../revenue/documents.js';
import { getUser, requireTeamManager } from './users.js';

/**
 * Who works when, planned week by week. In a week where someone has shifts, bookings and visits
 * follow those instead of their usual hours (see worksOn in workHours.ts).
 */
export interface Shift {
  id: string;
  userId: string;
  userName: string;
  day: string;
  start: string;
  end: string;
  note: string | null;
}
export interface ShiftRequest {
  id: string;
  userId: string;
  userName: string;
  /** Give a shift to somebody else, or have days off. */
  kind: 'give' | 'off';
  shift: Shift | null;
  toUserId: string | null;
  toUserName: string | null;
  from: string | null;
  until: string | null;
  note: string | null;
}

export const mondayOf = (on: string): string => {
  const day = parseInput(z.iso.date(), on, 'day');
  return addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
};

const SELECT = `SELECT s.id, s.user_id AS userId, u.name AS userName, s.day, s.start_at AS start,
  s.end_at AS "end", s.note FROM shifts s JOIN users u ON u.id = s.user_id`;

export const listShifts = (ctx: Ctx, week: string): Shift[] =>
  ctx.db
    .prepare(`${SELECT} WHERE s.day BETWEEN ? AND ? ORDER BY s.day, s.start_at, u.name`)
    .all(mondayOf(week), addDays(mondayOf(week), 6)) as Shift[];

function getShift(ctx: Ctx, id: string): Shift {
  const row = ctx.db.prepare(`${SELECT} WHERE s.id = ?`).get(id) as Shift | undefined;
  if (row === undefined) throw notFound('Shift', id);
  return row;
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const shiftSchema = z
  .object({
    userId: z.string().min(1),
    day: z.iso.date(),
    start: z.string().regex(TIME, 'a time like 09:00'),
    end: z.string().regex(TIME, 'a time like 17:00'),
    note: z.string().trim().min(1).max(200).nullish(),
  })
  .strict()
  // shortcut: a night shift is two shifts, until somebody needs them as one.
  .refine((s) => s.start < s.end, { error: 'a shift must end after it starts', path: ['end'] });

const tell = (ctx: Ctx, userId: string, says: string) =>
  recordEvent(ctx, {
    type: 'schedule.changed',
    anonymousId: `schedule:${userId}`,
    source: 'system',
    properties: { userId, says },
  });
const words = (s: Pick<Shift, 'day' | 'start' | 'end'>) =>
  `${formatDate(s.day)}, ${s.start} to ${s.end}`;

export function addShift(ctx: Ctx, input: z.input<typeof shiftSchema>, quiet = false): Shift {
  requireTeamManager(ctx);
  const v = parseInput(shiftSchema, input, 'shift');
  getUser(ctx, v.userId);
  const clash = ctx.db
    .prepare('SELECT 1 FROM shifts WHERE user_id = ? AND day = ? AND start_at < ? AND end_at > ?')
    .get(v.userId, v.day, v.end, v.start);
  if (clash !== undefined) throw new SamError('CONFLICT', 'They have a shift at that time already');
  const id = ctx.newId();
  ctx.db
    .prepare(
      'INSERT INTO shifts (id, user_id, day, start_at, end_at, note) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(id, v.userId, v.day, v.start, v.end, v.note ?? null);
  if (!quiet) tell(ctx, v.userId, `You have a new shift: ${words(v)}`);
  return getShift(ctx, id);
}

export function removeShift(ctx: Ctx, id: string): void {
  requireTeamManager(ctx);
  const s = getShift(ctx, id);
  ctx.db.prepare('DELETE FROM shifts WHERE id = ?').run(id);
  tell(ctx, s.userId, `Your shift was taken off: ${words(s)}`);
}

/** Copies the week before into this one, for whoever has no shift at that time yet. */
export function copyLastWeek(ctx: Ctx, week: string): Shift[] {
  requireTeamManager(ctx);
  const told = new Set<string>();
  ctx.db.transaction(() => {
    for (const s of listShifts(ctx, addDays(mondayOf(week), -7))) {
      try {
        addShift(ctx, { userId: s.userId, day: addDays(s.day, 7), start: s.start, end: s.end, note: s.note }, true); // prettier-ignore
        told.add(s.userId);
      } catch (e) {
        if (!(e instanceof SamError) || e.code !== 'CONFLICT') throw e;
      }
    }
    for (const id of told)
      tell(ctx, id, `Your shifts for the week of ${formatDate(mondayOf(week))} are ready`);
  })();
  return listShifts(ctx, week);
}

const requestSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('give'),
      shiftId: z.string().min(1),
      toUserId: z.string().min(1),
      note: z.string().trim().max(500).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('off'),
      from: z.iso.date(),
      until: z.iso.date(),
      note: z.string().trim().max(500).optional(),
    })
    .strict()
    .refine((v) => v.from <= v.until, 'the last day must not be before the first'),
]);

export function askShiftChange(
  ctx: Ctx,
  userId: string,
  input: z.input<typeof requestSchema>,
): void {
  const v = parseInput(requestSchema, input, 'request');
  if (v.kind === 'give') {
    if (getShift(ctx, v.shiftId).userId !== userId) {
      throw new SamError('FORBIDDEN', 'That is somebody else’s shift');
    }
    getUser(ctx, v.toUserId);
  }
  const give = v.kind === 'give' ? v : null;
  const off = v.kind === 'off' ? v : null;
  ctx.db
    .prepare(
      `INSERT INTO shift_requests (id, user_id, kind, shift_id, to_user_id, from_on, until_on, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ctx.newId(), userId, v.kind, give?.shiftId ?? null, give?.toUserId ?? null, off?.from ?? null, off?.until ?? null, v.note ?? null); // prettier-ignore
}

export function listShiftRequests(ctx: Ctx): ShiftRequest[] {
  const rows = ctx.db
    .prepare(
      `SELECT r.id, r.user_id AS userId, u.name AS userName, r.kind, r.shift_id AS shiftId,
         r.to_user_id AS toUserId, t.name AS toUserName, r.from_on AS "from", r.until_on AS until, r.note
       FROM shift_requests r JOIN users u ON u.id = r.user_id LEFT JOIN users t ON t.id = r.to_user_id
       ORDER BY r.id`,
    )
    .all() as (Omit<ShiftRequest, 'shift'> & { shiftId: string | null })[];
  return rows.map(({ shiftId, ...r }) => ({
    ...r,
    shift: shiftId === null ? null : getShift(ctx, shiftId),
  }));
}

export function decideShiftRequest(ctx: Ctx, id: string, yes: boolean): void {
  requireTeamManager(ctx);
  const r = listShiftRequests(ctx).find((x) => x.id === id);
  if (r === undefined) throw notFound('Request', id);
  ctx.db.transaction(() => {
    if (yes && r.kind === 'give' && r.shift !== null && r.toUserId !== null) {
      const { day, start, end, note } = r.shift;
      ctx.db.prepare('DELETE FROM shifts WHERE id = ?').run(r.shift.id);
      addShift(ctx, { userId: r.toUserId, day, start, end, note });
    }
    if (yes && r.kind === 'off') {
      ctx.db
        .prepare(
          'INSERT INTO days_off (id, user_id, from_on, until_on, note) VALUES (?, ?, ?, ?, ?)',
        )
        .run(ctx.newId(), r.userId, r.from, r.until, r.note);
      ctx.db
        .prepare('DELETE FROM shifts WHERE user_id = ? AND day BETWEEN ? AND ?')
        .run(r.userId, r.from, r.until);
    }
    ctx.db.prepare('DELETE FROM shift_requests WHERE id = ?').run(id);
    const what =
      r.kind === 'off'
        ? `time off from ${formatDate(r.from ?? '')} to ${formatDate(r.until ?? '')}`
        : `giving your shift to ${r.toUserName ?? 'a colleague'}`;
    tell(ctx, r.userId, `${yes ? 'Yes' : 'No'} to ${what}`);
  })();
}
