import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { commissionReport } from '../revenue/commission.js';
import { addDays } from '../revenue/documents.js';
import { wallTime, zonedTime } from '../service/calendar.js';
import { getSettings } from '../settings/settings.js';
import { csvCell } from '../util/csv.js';
import { readMeta, writeMeta } from '../util/meta.js';
import { audit } from './audit.js';
import { mondayOf } from './shifts.js';
import { getUser, requireTeamManager } from './users.js';
import { selfOrManager } from './workHours.js';

/**
 * Clocking in and out, with breaks. A time somebody forgot or got wrong is changed only with a
 * manager's yes, and the activity log keeps what it was. The payroll file adds it all up.
 */
export interface ClockEntry {
  id: string;
  userId: string;
  userName: string;
  inAt: string;
  outAt: string | null;
  breakMinutes: number;
  /** Set while on a break. */
  breakSince: string | null;
  workedMinutes: number;
  /** A change waiting for a manager's yes. */
  asked: { inAt: string; outAt: string; breakMinutes: number; reason: string } | null;
}

interface Row {
  id: string;
  user_id: string;
  user_name: string;
  in_at: string;
  out_at: string | null;
  break_minutes: number;
  break_since: string | null;
  asked: string | null;
}
const MINUTE = 60_000;
const between = (from: string, to: string) =>
  Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / MINUTE));

const fromRow = (ctx: Ctx, r: Row): ClockEntry => {
  const end = r.out_at ?? timestamp(ctx);
  const onBreak = r.break_since === null ? 0 : between(r.break_since, end);
  return {
    id: r.id,
    userId: r.user_id,
    userName: r.user_name,
    inAt: r.in_at,
    outAt: r.out_at,
    breakMinutes: r.break_minutes,
    breakSince: r.break_since,
    workedMinutes: Math.max(0, between(r.in_at, end) - r.break_minutes - onBreak),
    asked: r.asked === null ? null : (JSON.parse(r.asked) as ClockEntry['asked']),
  };
};
const SELECT =
  'SELECT c.*, u.name AS user_name FROM clock_entries c JOIN users u ON u.id = c.user_id';

export function getClockEntry(ctx: Ctx, id: string): ClockEntry {
  const row = ctx.db.prepare(`${SELECT} WHERE c.id = ?`).get(id) as Row | undefined;
  if (row === undefined) throw notFound('Clock time', id);
  return fromRow(ctx, row);
}

/** The time someone is working now, or null. */
export function clockedIn(ctx: Ctx, userId: string): ClockEntry | null {
  const row = ctx.db
    .prepare(`${SELECT} WHERE c.user_id = ? AND c.out_at IS NULL AND c.in_at <> ''`)
    .get(userId) as Row | undefined;
  return row === undefined ? null : fromRow(ctx, row);
}

const listSchema = z
  .object({ from: z.iso.date(), to: z.iso.date(), userId: z.string().min(1).optional() })
  .strict();
/** Clock times that began in a stretch of days, by the business's calendar. */
export function listClock(ctx: Ctx, filter: z.input<typeof listSchema>): ClockEntry[] {
  const v = parseInput(listSchema, filter, 'days');
  if (v.userId === undefined) requireTeamManager(ctx);
  else selfOrManager(ctx, v.userId);
  return entries(ctx, v.from, v.to, v.userId);
}
const zoneOfBusiness = (ctx: Ctx) => getSettings(ctx)?.timezone ?? 'UTC';
function midnight(ctx: Ctx, day: string): string {
  const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
  return zonedTime({ y, m, d, h: 0, mi: 0 }, zoneOfBusiness(ctx)).toISOString();
}
const entries = (ctx: Ctx, from: string, to: string, userId?: string) =>
  (
    ctx.db
      .prepare(
        `${SELECT} WHERE c.in_at >= ? AND c.in_at < ? AND (? IS NULL OR c.user_id = ?)
         ORDER BY c.in_at DESC, c.id`,
      )
      .all(
        midnight(ctx, from),
        midnight(ctx, addDays(to, 1)),
        userId ?? null,
        userId ?? null,
      ) as Row[]
  ).map((r) => fromRow(ctx, r));

/** What someone does at the clock now: start, a break, the end of it, or going home. */
export function punch(ctx: Ctx, userId: string, what: unknown): ClockEntry {
  const w = parseInput(z.enum(['in', 'break', 'back', 'out']), what, 'clock');
  const now = timestamp(ctx);
  const at = clockedIn(ctx, userId);
  if (w === 'in') {
    if (at !== null) throw new SamError('CONFLICT', 'You are clocked in already');
    const id = ctx.newId();
    ctx.db
      .prepare('INSERT INTO clock_entries (id, user_id, in_at, break_minutes) VALUES (?, ?, ?, 0)')
      .run(id, getUser(ctx, userId).id, now);
    return getClockEntry(ctx, id);
  }
  if (at === null) throw new SamError('CONFLICT', 'Clock in first');
  if (w === 'break' ? at.breakSince !== null : w === 'back' && at.breakSince === null) {
    throw new SamError(
      'CONFLICT',
      w === 'break' ? 'You are on a break already' : 'You are not on a break',
    );
  }
  const rested = at.breakSince === null ? 0 : between(at.breakSince, now);
  ctx.db
    .prepare(
      'UPDATE clock_entries SET out_at = ?, break_since = ?, break_minutes = break_minutes + ? WHERE id = ?',
    )
    .run(w === 'out' ? now : null, w === 'break' ? now : null, rested, at.id);
  return getClockEntry(ctx, at.id);
}

const changeSchema = z
  .object({
    /** Left out: a time that was never clocked. */
    id: z.string().min(1).nullish(),
    inAt: z.iso.datetime({ offset: true }),
    outAt: z.iso.datetime({ offset: true }),
    breakMinutes: z.number().int().min(0).max(1440).default(0),
    reason: z.string().trim().min(1).max(500),
  })
  .strict()
  .refine(
    (v) => {
      const long = Date.parse(v.outAt) - Date.parse(v.inAt);
      return long > v.breakMinutes * MINUTE && long <= 24 * 60 * MINUTE;
    },
    { error: 'it must end after it starts, within a day, and be longer than the break' },
  );

/** Asks for a clock time to be put right. A manager's own change counts at once. */
export function askClockChange(
  ctx: Ctx,
  userId: string,
  input: z.input<typeof changeSchema>,
): ClockEntry {
  const v = parseInput(changeSchema, input, 'clock time');
  const asked = JSON.stringify({
    inAt: new Date(v.inAt).toISOString(),
    outAt: new Date(v.outAt).toISOString(),
    breakMinutes: v.breakMinutes,
    reason: v.reason,
  });
  if (v.id == null) {
    const id = ctx.newId();
    // An empty start: nothing counts until a manager says yes.
    ctx.db
      .prepare(
        "INSERT INTO clock_entries (id, user_id, in_at, break_minutes, asked) VALUES (?, ?, '', 0, ?)",
      )
      .run(id, userId, asked);
    return getClockEntry(ctx, id);
  }
  const before = getClockEntry(ctx, v.id);
  if (before.userId !== userId) selfOrManager(ctx, before.userId);
  ctx.db.prepare('UPDATE clock_entries SET asked = ? WHERE id = ?').run(asked, v.id);
  return getClockEntry(ctx, v.id);
}

export function clockChangesAsked(ctx: Ctx): ClockEntry[] {
  requireTeamManager(ctx);
  return (ctx.db.prepare(`${SELECT} WHERE c.asked IS NOT NULL ORDER BY c.id`).all() as Row[]).map(
    (r) => fromRow(ctx, r),
  );
}

export function decideClockChange(ctx: Ctx, id: string, yes: boolean): void {
  requireTeamManager(ctx);
  const e = getClockEntry(ctx, id);
  if (e.asked === null) throw new SamError('CONFLICT', 'This was decided already');
  const { asked } = e;
  ctx.db.transaction(() => {
    if (yes) {
      ctx.db
        .prepare(
          'UPDATE clock_entries SET in_at = ?, out_at = ?, break_minutes = ?, break_since = NULL, asked = NULL WHERE id = ?',
        )
        .run(asked.inAt, asked.outAt, asked.breakMinutes, id);
    } else if (e.inAt === '') ctx.db.prepare('DELETE FROM clock_entries WHERE id = ?').run(id);
    else ctx.db.prepare('UPDATE clock_entries SET asked = NULL WHERE id = ?').run(id);
    audit(ctx, {
      action: yes ? 'clock.changed' : 'clock.refused',
      summary: `${yes ? 'Changed' : 'Did not change'} a clock time of ${e.userName}: ${asked.reason}`,
      objectType: 'user',
      objectId: e.userId,
      details: { before: { inAt: e.inAt, outAt: e.outAt, breakMinutes: e.breakMinutes }, asked },
    });
  })();
}

/** Reminds, once, whoever is still clocked in after this long. */
const TOO_LONG_HOURS = 12;
export function remindClockOut(ctx: Ctx): number {
  const since = new Date(ctx.now().getTime() - TOO_LONG_HOURS * 3_600_000).toISOString();
  const rows = ctx.db
    .prepare(
      "SELECT id, user_id FROM clock_entries WHERE out_at IS NULL AND in_at <> '' AND in_at < ? AND reminded = 0",
    )
    .all(since) as { id: string; user_id: string }[];
  for (const r of rows) {
    recordEvent(ctx, {
      type: 'clock.forgotten',
      anonymousId: `clock:${r.id}`,
      source: 'system',
      properties: { userId: r.user_id, name: getUser(ctx, r.user_id).name },
    });
    ctx.db.prepare('UPDATE clock_entries SET reminded = 1 WHERE id = ?').run(r.id);
  }
  return rows.length;
}

// ---------------------------------------------------------------- Payroll file

const KEY = 'overtime';
const overtimeSchema = z
  .object({
    /** Hours after which it is overtime; null: no such rule. */
    perDay: z.number().min(0).max(24).nullable(),
    perWeek: z.number().min(0).max(168).nullable(),
  })
  .strict();
export type OvertimeRule = z.output<typeof overtimeSchema>;
export const getOvertimeRule = (ctx: Ctx): OvertimeRule =>
  (readMeta(ctx, KEY) as OvertimeRule | null) ?? { perDay: null, perWeek: null };
export function saveOvertimeRule(ctx: Ctx, rule: unknown): OvertimeRule {
  requireTeamManager(ctx);
  const v = parseInput(overtimeSchema, rule, 'overtime');
  writeMeta(ctx, KEY, v);
  return v;
}

export interface PayrollRow {
  userId: string;
  name: string;
  email: string;
  regularMinutes: number;
  overtimeMinutes: number;
  /** Paid out beside wages, in the business's currency. */
  commissionCents: number;
  mileageCents: number;
  tipsCents: number;
  /** Clock times without an end, which are left out. */
  open: number;
}

/** What payroll needs to know for a stretch of days. SAM works out hours, never wages or tax. */
export function payroll(ctx: Ctx, from: string, to: string): PayrollRow[] {
  requireTeamManager(ctx);
  const v = parseInput(listSchema, { from, to }, 'days');
  const rule = getOvertimeRule(ctx);
  const zone = zoneOfBusiness(ctx);
  const dayOf = (iso: string) => {
    const w = wallTime(new Date(iso), zone);
    return new Date(Date.UTC(w.y, w.m - 1, w.d)).toISOString().slice(0, 10);
  };
  // Weeks start on Monday; the days before in the first week count towards its overtime.
  const monday = mondayOf;
  const worked = entries(ctx, monday(v.from), v.to);
  const people = ctx.db
    .prepare(
      'SELECT id, name, email FROM users WHERE disabled_at IS NULL OR id IN (SELECT user_id FROM clock_entries WHERE in_at >= ?) ORDER BY name',
    )
    .all(midnight(ctx, v.from)) as { id: string; name: string; email: string }[];
  const mileage = ctx.db.prepare(
    `SELECT coalesce(sum(e.amount_cents), 0) FROM expenses e JOIN mileage_claims m ON m.expense_id = e.id
     WHERE m.user_name = ? AND e.spent_on BETWEEN ? AND ?`,
  );
  const tips = ctx.db.prepare(
    'SELECT coalesce(sum(amount_cents), 0) FROM tips WHERE user_id = ? AND substr(paid_at, 1, 10) BETWEEN ? AND ?',
  );
  const earned = commissionReport(ctx, { from: v.from.slice(0, 7), to: v.to.slice(0, 7) }).lines;
  return people.map((p) => {
    const mine = worked.filter((e) => e.userId === p.id);
    const days = new Map<string, number>();
    for (const e of mine) {
      if (e.outAt === null) continue;
      days.set(dayOf(e.inAt), (days.get(dayOf(e.inAt)) ?? 0) + e.workedMinutes);
    }
    let regular = 0;
    let over = 0;
    const weeks = new Map<string, number>();
    for (const [day, minutes] of [...days].sort(([a], [b]) => a.localeCompare(b))) {
      const extra = rule.perDay === null ? 0 : Math.max(0, minutes - rule.perDay * 60);
      const normal = minutes - extra;
      const before = weeks.get(monday(day)) ?? 0;
      const past =
        rule.perWeek === null
          ? 0
          : Math.min(normal, Math.max(0, before + normal - rule.perWeek * 60));
      weeks.set(monday(day), before + normal - past);
      if (day < v.from) continue;
      regular += normal - past;
      over += extra + past;
    }
    return {
      userId: p.id,
      name: p.name,
      email: p.email,
      regularMinutes: Math.round(regular),
      overtimeMinutes: Math.round(over),
      commissionCents: earned
        .filter((l) => l.userId === p.id && l.day >= v.from && l.day <= v.to)
        .reduce((sum, l) => sum + l.cents, 0),
      mileageCents: mileage.pluck().get(p.name, v.from, v.to) as number,
      tipsCents: tips.pluck().get(p.id, v.from, v.to) as number,
      open: mine.filter((e) => e.outAt === null && dayOf(e.inAt) >= v.from).length,
    };
  });
}

/** A file with one line for each person, which Excel and the usual payroll programs can take in. */
export function payrollCsv(rows: PayrollRow[], from: string, to: string): string {
  const hours = (minutes: number) => (minutes / 60).toFixed(2);
  const money = (cents: number) => (cents / 100).toFixed(2);
  return [
    [
      'Name',
      'Email',
      'From',
      'To',
      'Regular hours',
      'Overtime hours',
      'Commission',
      'Mileage',
      'Tips',
    ],
    ...rows.map((r) => [
      r.name,
      r.email,
      from,
      to,
      hours(r.regularMinutes),
      hours(r.overtimeMinutes),
      money(r.commissionCents),
      money(r.mileageCents),
      money(r.tipsCents),
    ]),
  ]
    .map((line) => line.map(csvCell).join(','))
    .join('\r\n');
}
