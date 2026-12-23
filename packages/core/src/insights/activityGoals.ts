import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { businessDays } from '../crm/filters.js';
import { checkOwner } from '../crm/owners.js';
import { notFound, parseInput } from '../crm/validation.js';
import { addDays, businessToday } from '../revenue/documents.js';
import { salesGoals } from './goals.js';

/** Monthly goals for things done: calls and meetings logged, and tickets solved. */
export const ACTIVITY_KINDS = ['calls', 'meetings', 'tickets'] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];
export type ActivityTotals = Record<ActivityKind, number>;

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'use YYYY-MM');
const goalSchema = z
  .object({
    /** Null is the whole team's goal. */
    userId: z.string().min(1).nullable(),
    month: monthSchema,
    kind: z.enum(ACTIVITY_KINDS),
    target: z.number().int().min(1).max(1_000_000),
  })
  .strict();
export type ActivityGoalInput = z.input<typeof goalSchema>;

/** Sets a goal, replacing the one already there for that person (or the team) and month. */
export function saveActivityGoal(ctx: Ctx, input: ActivityGoalInput): void {
  const v = parseInput(goalSchema, input, 'goal');
  checkOwner(ctx, v.userId);
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO activity_goals (id, user_id, month, kind, target, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (coalesce(user_id, ''), month, kind)
       DO UPDATE SET target = excluded.target, updated_at = excluded.updated_at`,
    )
    .run(ctx.newId(), v.userId, v.month, v.kind, v.target, at, at);
}

export function deleteActivityGoal(ctx: Ctx, id: string): void {
  const res = ctx.db.prepare('DELETE FROM activity_goals WHERE id = ?').run(id);
  if (res.changes === 0) throw notFound('Goal', id);
}

interface Person {
  id: string;
  name: string;
}

/**
 * What everyone did in a month (where the business is). A meeting counts when it took place,
 * a ticket when it was solved, for the person it is given to.
 */
function monthTotals(
  ctx: Ctx,
  month: string,
): { all: ActivityTotals; of: (p: Person) => ActivityTotals } {
  const [start, end] = businessDays(ctx, `${month}-01`, addDays(`${nextMonth(month)}-01`, -1));
  const logged = ctx.db
    .prepare(
      `SELECT json_extract(properties, '$.byId') AS id, json_extract(properties, '$.by') AS name,
         sum(type = 'call.logged') AS calls,
         sum(type = 'meeting.logged' AND json_extract(properties, '$.outcome') = 'completed') AS meetings
       FROM events WHERE type IN ('call.logged', 'meeting.logged')
         AND occurred_at >= ? AND occurred_at < ? GROUP BY 1, 2`,
    )
    .all(start, end) as {
    id: string | null;
    name: string | null;
    calls: number;
    meetings: number;
  }[];
  const solved = ctx.db
    .prepare(
      `SELECT lower(coalesce(assignee, '')) AS name, count(*) AS tickets FROM tickets
       WHERE solved_at >= ? AND solved_at < ? GROUP BY 1`,
    )
    .all(start, end) as { name: string; tickets: number }[];
  const add = (rows: { calls: number; meetings: number }[], tickets: { tickets: number }[]) => ({
    calls: rows.reduce((n, r) => n + r.calls, 0),
    meetings: rows.reduce((n, r) => n + r.meetings, 0),
    tickets: tickets.reduce((n, r) => n + r.tickets, 0),
  });
  return {
    all: add(logged, solved),
    // Older log entries and all tickets know people only by name.
    of: (p) =>
      add(
        logged.filter((r) => (r.id === null ? r.name === p.name : r.id === p.id)),
        solved.filter((r) => r.name === p.name.toLowerCase()),
      ),
  };
}

const nextMonth = (month: string) => addDays(`${month}-28`, 4).slice(0, 7);
const monthOr = (ctx: Ctx, month: string | undefined) =>
  month === undefined ? businessToday(ctx).slice(0, 7) : parseInput(monthSchema, month, 'month');
const people = (ctx: Ctx) =>
  ctx.db
    .prepare('SELECT id, name FROM users WHERE disabled_at IS NULL ORDER BY lower(name), id')
    .all() as Person[];

export interface ActivityGoal {
  id: string;
  /** Null is the whole team. */
  userId: string | null;
  name: string;
  kind: ActivityKind;
  target: number;
  done: number;
  /** Whole percent, rounded down; can pass 100. */
  percent: number;
}

/** The goals set for a month (default this one) with how far along each is, the team first. */
export function activityGoals(ctx: Ctx, month?: string): { month: string; goals: ActivityGoal[] } {
  const m = monthOr(ctx, month);
  const totals = monthTotals(ctx, m);
  const goals = ctx.db
    .prepare(
      `SELECT g.id, g.user_id AS userId, u.name, g.kind, g.target
       FROM activity_goals g LEFT JOIN users u ON u.id = g.user_id WHERE g.month = ?
       ORDER BY g.user_id IS NOT NULL, lower(u.name), g.user_id, g.kind`,
    )
    .all(m) as (Omit<ActivityGoal, 'name' | 'done' | 'percent'> & { name: string | null })[];
  return {
    month: m,
    goals: goals.map((g) => {
      const name = g.name ?? 'Whole team';
      const done = (g.userId === null ? totals.all : totals.of({ id: g.userId, name }))[g.kind];
      return { ...g, name, done, percent: Math.floor((done / g.target) * 100) };
    }),
  };
}

export interface LeaderboardRow extends ActivityTotals {
  userId: string;
  name: string;
  wonCents: number;
  dealsWon: number;
}

/** Everyone's month side by side, most money won first. */
export function leaderboard(
  ctx: Ctx,
  month?: string,
): { month: string; currency: string; rows: LeaderboardRow[]; unconverted: number } {
  const m = monthOr(ctx, month);
  const sales = salesGoals(ctx, m);
  const totals = monthTotals(ctx, m);
  const won = new Map(
    ctx.db
      .prepare(
        `SELECT d.owner_id, count(*) FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id
         WHERE d.archived_at IS NULL AND s.outcome = 'won' AND d.owner_id IS NOT NULL
           AND substr(coalesce(d.close_date, d.closed_at), 1, 7) = ? GROUP BY 1`,
      )
      .raw()
      .all(m) as [string, number][],
  );
  const rows = people(ctx).map((p) => ({
    userId: p.id,
    name: p.name,
    wonCents: sales.people.find((x) => x.userId === p.id)?.wonCents ?? 0,
    dealsWon: won.get(p.id) ?? 0,
    ...totals.of(p),
  }));
  rows.sort(
    (a, b) =>
      b.wonCents - a.wonCents ||
      b.dealsWon - a.dealsWon ||
      b.meetings + b.calls - (a.meetings + a.calls) ||
      a.name.localeCompare(b.name),
  );
  return { month: m, currency: sales.currency, rows, unconverted: sales.unconverted };
}
