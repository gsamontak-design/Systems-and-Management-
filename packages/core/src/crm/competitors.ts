import { resolvePeriod, type Period, type PeriodInput } from '../insights/period.js';
import type { Ctx } from './context.js';
import { NO_REASON } from './deals.js';

/** How deals went against one competitor. */
export interface CompetitorRow {
  competitor: string;
  won: number;
  lost: number;
  /** Value of the lost deals, per currency code, in cents. */
  lostCents: Record<string, number>;
  /** Why they were lost, most common first. */
  reasons: { reason: string; count: number }[];
}

/** Deals closed in a period against each competitor, the one that took most first. */
export function competitorReport(
  ctx: Ctx,
  input: PeriodInput = {},
): { period: Period; rows: CompetitorRow[] } {
  const period = resolvePeriod(ctx, input);
  const deals = ctx.db
    .prepare(
      `SELECT d.competitor, d.currency, d.amount_cents AS cents, s.outcome,
         coalesce(d.reason, ?) AS reason
       FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id
       WHERE d.competitor IS NOT NULL AND s.outcome <> 'open' AND d.archived_at IS NULL
         AND d.closed_at >= ? AND d.closed_at < ? ORDER BY d.closed_at, d.id`,
    )
    .all(NO_REASON, period.start, period.end) as {
    competitor: string;
    currency: string;
    cents: number | null;
    outcome: 'won' | 'lost';
    reason: string;
  }[];
  // "Acme" and "acme" are the same competitor.
  const rows = new Map<string, CompetitorRow>();
  for (const d of deals) {
    const key = d.competitor.toLowerCase();
    const row = rows.get(key) ?? {
      competitor: d.competitor,
      won: 0,
      lost: 0,
      lostCents: {},
      reasons: [],
    };
    rows.set(key, row);
    row[d.outcome] += 1;
    if (d.outcome === 'won') continue;
    if (d.cents !== null) row.lostCents[d.currency] = (row.lostCents[d.currency] ?? 0) + d.cents;
    const reason = row.reasons.find((r) => r.reason === d.reason);
    if (reason === undefined) row.reasons.push({ reason: d.reason, count: 1 });
    else reason.count += 1;
  }
  for (const row of rows.values()) row.reasons.sort((a, b) => b.count - a.count);
  return {
    period,
    rows: [...rows.values()].sort(
      (a, b) => b.lost - a.lost || b.won - a.won || a.competitor.localeCompare(b.competitor),
    ),
  };
}

/** Competitors already named on deals, for suggestions while typing. */
export function competitorNames(ctx: Ctx): string[] {
  return ctx.db
    .prepare(
      `SELECT min(competitor) FROM deals WHERE competitor IS NOT NULL
       GROUP BY lower(competitor) ORDER BY count(*) DESC, 1 LIMIT 100`,
    )
    .pluck()
    .all() as string[];
}
