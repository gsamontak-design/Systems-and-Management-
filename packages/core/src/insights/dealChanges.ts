import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { toHomeCents } from '../revenue/currency.js';
import { defaultCurrency } from '../revenue/money.js';

/**
 * What changed in the pipeline lately: each deal's net change over the period, so a deal
 * moved forward and straight back again isn't counted as either.
 */
export const DEAL_CHANGES = [
  'created',
  'forward',
  'back',
  'won',
  'lost',
  'postponed',
  'amount',
] as const;
export type DealChange = (typeof DEAL_CHANGES)[number];

export interface DealChangeGroup {
  change: DealChange;
  count: number;
  /** The deals' value; for "amount", how much it went up or down in all. */
  totalCents: number;
  /** The newest-first deals behind the number, at most 50. */
  deals: { id: string; name: string; cents: number | null }[];
}

export interface DealChangeReport {
  currency: string;
  groups: DealChangeGroup[];
  /** Deals counted but not in the totals: their currency has no exchange rate. */
  unconverted: number;
}

const daysSchema = z.number().int().min(1).max(365);
const LISTED = 50;

interface Stage {
  pipeline_id: string;
  position: number;
  probability: number;
  outcome: 'open' | 'won' | 'lost';
}

/** Which way a deal went between two stages, if either. */
function direction(from: Stage, to: Stage): 'forward' | 'back' | null {
  // Within a pipeline the order of the stages says; otherwise how likely each is to win.
  const step =
    from.pipeline_id === to.pipeline_id && from.outcome === 'open'
      ? to.position - from.position
      : to.probability - from.probability;
  return step === 0 ? null : step > 0 ? 'forward' : 'back';
}

export function dealChanges(ctx: Ctx, days = 7): DealChangeReport {
  const back = parseInput(daysSchema, days, 'days');
  const since = new Date(ctx.now().getTime() - back * 86_400_000).toISOString();
  const deals = ctx.db
    .prepare(
      `SELECT id, name, amount_cents, currency, close_date, closed_at, created_at FROM deals d
       WHERE archived_at IS NULL AND (created_at >= @since
         OR id IN (SELECT deal_id FROM deal_stage_history WHERE changed_at >= @since)
         OR id IN (SELECT record_id FROM record_changes WHERE record_type = 'deal'
                   AND changed_at >= @since AND field IN ('closeDate', 'amountCents', 'currency')))
       ORDER BY updated_at DESC, id DESC`,
    )
    .all({ since }) as {
    id: string;
    name: string;
    amount_cents: number | null;
    currency: string;
    close_date: string | null;
    closed_at: string | null;
    created_at: string;
  }[];
  const stages = new Map(
    (ctx.db.prepare('SELECT * FROM pipeline_stages').all() as (Stage & { id: string })[]).map(
      (s) => [s.id, s],
    ),
  );
  const moves = ctx.db.prepare(
    `SELECT from_stage_id, to_stage_id FROM deal_stage_history
     WHERE deal_id = ? AND changed_at >= ? ORDER BY changed_at, id`,
  );
  const firstChange = ctx.db.prepare(
    `SELECT old_value FROM record_changes WHERE record_type = 'deal' AND record_id = ?
       AND field = ? AND changed_at >= ? ORDER BY changed_at, id LIMIT 1`,
  );
  const groups = new Map(
    DEAL_CHANGES.map((change): [DealChange, DealChangeGroup] => [
      change,
      { change, count: 0, totalCents: 0, deals: [] },
    ]),
  );
  const unconverted = new Set<string>();

  for (const d of deals) {
    const day = d.close_date ?? d.closed_at?.slice(0, 10) ?? d.created_at.slice(0, 10);
    const home = (cents: number | null, currency: string) =>
      cents === null ? 0 : toHomeCents(ctx, cents, currency, day);
    /** What a field held when the period began, or `now` when it hasn't changed since. */
    const before = <T>(field: string, now: T): T => {
      const row = firstChange.get(d.id, field, since) as { old_value: string } | undefined;
      return row === undefined ? now : (JSON.parse(row.old_value) as T);
    };
    const add = (change: DealChange, cents: number | null) => {
      const g = groups.get(change);
      /* v8 ignore next -- every kind of change has a group */
      if (g === undefined) return;
      g.count++;
      if (cents === null) unconverted.add(d.id);
      else g.totalCents += cents;
      if (g.deals.length < LISTED) g.deals.push({ id: d.id, name: d.name, cents });
    };
    const value = home(d.amount_cents, d.currency);
    if (d.created_at >= since) add('created', value);

    const history = moves.all(d.id, since) as {
      from_stage_id: string | null;
      to_stage_id: string;
    }[];
    const first = history[0];
    const to = stages.get(history.at(-1)?.to_stage_id ?? '');
    if (first !== undefined && to !== undefined) {
      const from = stages.get(first.from_stage_id ?? first.to_stage_id);
      const isNew = first.from_stage_id === null;
      if (to.outcome !== 'open') {
        if (isNew || from?.outcome !== to.outcome) add(to.outcome, value);
      } else if (from !== undefined) {
        const way = direction(from, to);
        if (way !== null) add(way, value);
      }
    }

    const wasDue = before('closeDate', d.close_date);
    if (wasDue !== null && d.close_date !== null && d.close_date > wasDue) add('postponed', value);

    const oldCents = before('amountCents', d.amount_cents);
    const oldCurrency = before('currency', d.currency);
    if (oldCents !== d.amount_cents || oldCurrency !== d.currency) {
      const old = home(oldCents, oldCurrency);
      add('amount', value === null || old === null ? null : value - old);
    }
  }
  return {
    currency: defaultCurrency(ctx),
    groups: [...groups.values()],
    unconverted: unconverted.size,
  };
}
