import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { allDealSplits, shareOfCents } from '../crm/dealSplits.js';
import { checkOwner } from '../crm/owners.js';
import { notFound, parseInput } from '../crm/validation.js';
import { DEAL_DAY, convertedSql } from '../revenue/currency.js';
import { defaultCurrency } from '../revenue/money.js';

/**
 * Monthly sales goals in the home currency, for the whole team and for each person, and how
 * far along they are. A deal counts for its owner, or is shared as its credit split says, in the month the forecast puts it in: its
 * close date, or the day it was closed when it has none.
 */
const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'use YYYY-MM');
const goalSchema = z
  .object({
    /** Null is the whole team's goal. */
    userId: z.string().min(1).nullable(),
    month: monthSchema,
    /** In whole currency units, like a deal's amount. */
    amount: z.number().positive().max(1e13),
  })
  .strict();
export type GoalInput = z.input<typeof goalSchema>;

export interface GoalProgress {
  /** Null when no goal is set. */
  goalId: string | null;
  userId: string | null;
  name: string;
  goalCents: number | null;
  wonCents: number;
  /** Won so far as a whole percent of the goal; can pass 100. */
  percent: number | null;
  /** What is still to be won; 0 once the goal is reached. */
  neededCents: number | null;
  /** Open deals due to close in the month, and their value weighted by stage. */
  openDeals: number;
  weightedCents: number;
}

export interface GoalReport {
  month: string;
  currency: string;
  team: GoalProgress;
  people: GoalProgress[];
  /** Deals left out because their currency has no exchange rate. */
  unconverted: number;
}

const thisMonth = (ctx: Ctx) => timestamp(ctx).slice(0, 7);
const monthBefore = (month: string) =>
  new Date(Date.parse(`${month}-01`) - 86_400_000).toISOString().slice(0, 7);

/** Sets a goal, replacing the one already there for that person (or the team) and month. */
export function saveGoal(ctx: Ctx, input: GoalInput): void {
  const v = parseInput(goalSchema, input, 'goal');
  checkOwner(ctx, v.userId);
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO sales_goals (id, user_id, month, amount_cents, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (coalesce(user_id, ''), month)
       DO UPDATE SET amount_cents = excluded.amount_cents, updated_at = excluded.updated_at`,
    )
    .run(ctx.newId(), v.userId, v.month, Math.round(v.amount * 100), at, at);
}

export function deleteGoal(ctx: Ctx, id: string): void {
  const res = ctx.db.prepare('DELETE FROM sales_goals WHERE id = ?').run(id);
  if (res.changes === 0) throw notFound('Goal', id);
}

/** Copies last month's goals into `month`, keeping any already set and skipping people who left. */
export function copyLastGoals(ctx: Ctx, month: string): { copied: number } {
  const to = parseInput(monthSchema, month, 'month');
  const goals = ctx.db
    .prepare(
      `SELECT g.user_id, g.amount_cents FROM sales_goals g LEFT JOIN users u ON u.id = g.user_id
       WHERE g.month = ? AND u.disabled_at IS NULL`,
    )
    .all(monthBefore(to)) as { user_id: string | null; amount_cents: number }[];
  if (goals.length === 0) throw new SamError('VALIDATION', 'There are no goals last month to copy');
  const at = timestamp(ctx);
  const add = ctx.db.prepare(
    `INSERT INTO sales_goals (id, user_id, month, amount_cents, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  );
  return ctx.db.transaction(() => ({
    copied: goals.reduce(
      (n, g) => n + add.run(ctx.newId(), g.user_id, to, g.amount_cents, at, at).changes,
      0,
    ),
  }))();
}

/** Every goal for a month (default this one) with its progress, the team first. */
export function salesGoals(ctx: Ctx, month?: string): GoalReport {
  const m = month === undefined ? thisMonth(ctx) : parseInput(monthSchema, month, 'month');
  const deals = ctx.db
    .prepare(
      `SELECT d.id, d.owner_id, s.outcome, s.probability,
         ${convertedSql(ctx, 'd.amount_cents', 'd.currency', DEAL_DAY('d'))} AS cents
       FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id
       WHERE d.archived_at IS NULL AND d.amount_cents IS NOT NULL AND s.outcome <> 'lost'
         AND substr(coalesce(d.close_date, d.closed_at), 1, 7) = ?`,
    )
    .all(m) as {
    id: string;
    owner_id: string | null;
    outcome: 'open' | 'won';
    probability: number;
    cents: number | null;
  }[];
  const goals = ctx.db
    .prepare('SELECT id, user_id, amount_cents FROM sales_goals WHERE month = ?')
    .all(m) as { id: string; user_id: string | null; amount_cents: number }[];
  const splits = allDealSplits(ctx);
  /** What a deal counts for one person (null: the whole team), or null when it isn't theirs. */
  const creditFor = (d: (typeof deals)[number], userId: string | null): number | null => {
    if (d.cents === null) return null;
    const cents = Math.round(d.cents);
    if (userId === null) return cents;
    const split = splits.get(d.id);
    if (split === undefined) return d.owner_id === userId ? cents : null;
    return split.some((s) => s.userId === userId) ? shareOfCents(cents, split, userId) : null;
  };
  const progress = (userId: string | null, name: string): GoalProgress => {
    const goal = goals.find((g) => g.user_id === userId);
    let wonCents = 0;
    let weightedCents = 0;
    let openDeals = 0;
    for (const d of deals) {
      const cents = creditFor(d, userId);
      if (cents === null) continue;
      if (d.outcome === 'won') wonCents += cents;
      else {
        openDeals++;
        weightedCents += Math.round(cents * d.probability);
      }
    }
    return {
      goalId: goal?.id ?? null,
      userId,
      name,
      goalCents: goal?.amount_cents ?? null,
      wonCents,
      // Rounded down, so 100% always means the goal was reached.
      percent:
        goal === undefined || goal.amount_cents === 0
          ? null
          : Math.floor((wonCents / goal.amount_cents) * 100),
      neededCents: goal === undefined ? null : Math.max(0, goal.amount_cents - wonCents),
      openDeals,
      weightedCents,
    };
  };
  // Everyone who can sign in, plus anyone who left but still has a goal this month.
  const people = ctx.db
    .prepare(
      `SELECT id, name FROM users u WHERE disabled_at IS NULL
         OR EXISTS (SELECT 1 FROM sales_goals g WHERE g.user_id = u.id AND g.month = ?)
       ORDER BY lower(name), id`,
    )
    .all(m) as { id: string; name: string }[];
  return {
    month: m,
    currency: defaultCurrency(ctx),
    team: progress(null, 'Whole team'),
    people: people.map((p) => progress(p.id, p.name)),
    unconverted: deals.filter((d) => d.cents === null).length,
  };
}
