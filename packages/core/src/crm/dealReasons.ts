import { z } from 'zod';
import { resolvePeriod, type Period, type PeriodInput } from '../insights/period.js';
import type { Ctx } from './context.js';
import { NO_REASON } from './deals.js';
import { parseInput } from './validation.js';

/**
 * Why deals are lost (like HubSpot's and Salesforce's closed-lost reasons): the team picks a
 * reason from a short list (or types one) when a deal is lost, and a report adds them up.
 * The list is kept in workspace_meta.
 */
export const DEFAULT_LOST_REASONS = [
  'Price',
  'Went with someone else',
  'No budget',
  'Bad timing',
  'No reply',
];
const KEY = 'lost_reasons';
const listSchema = z.array(z.string().trim().min(1).max(200)).min(1).max(50);

export function getLostReasons(ctx: Ctx): string[] {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row === undefined ? DEFAULT_LOST_REASONS : (JSON.parse(row.value) as string[]);
}

export function saveLostReasons(ctx: Ctx, input: unknown): string[] {
  const reasons = [...new Set(parseInput(listSchema, input, 'reasons'))];
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(reasons));
  return reasons;
}

export interface LostReasonRow {
  reason: string;
  count: number;
  /** Value of the lost deals, per currency code, in cents. */
  amountCents: Record<string, number>;
}

/** Deals lost in a period, counted and added up per reason, most common first. */
export function lostReasonReport(
  ctx: Ctx,
  input: PeriodInput = {},
): { period: Period; rows: LostReasonRow[] } {
  const period = resolvePeriod(ctx, input);
  const found = ctx.db
    .prepare(
      `SELECT coalesce(d.reason, ?) AS reason, d.currency, COUNT(*) AS count,
         coalesce(SUM(d.amount_cents), 0) AS amount
       FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id
       WHERE s.outcome = 'lost' AND d.archived_at IS NULL AND d.closed_at >= ? AND d.closed_at < ?
       GROUP BY 1, 2`,
    )
    .all(NO_REASON, period.start, period.end) as {
    reason: string;
    currency: string;
    count: number;
    amount: number;
  }[];
  const rows = new Map<string, LostReasonRow>();
  for (const f of found) {
    const row = rows.get(f.reason) ?? { reason: f.reason, count: 0, amountCents: {} };
    row.count += f.count;
    row.amountCents[f.currency] = f.amount;
    rows.set(f.reason, row);
  }
  return {
    period,
    rows: [...rows.values()].sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
  };
}
