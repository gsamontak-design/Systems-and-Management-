import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { defaultCurrency, formatMoney } from '../revenue/money.js';
import { convertCents } from '../revenue/currency.js';
import { listRecurringInvoices, periodDate } from '../revenue/recurring.js';

/**
 * A sales forecast for the coming months: money already promised by recurring invoices,
 * plus open deals by their expected close date, weighted by how likely their stage is to
 * win ("weighted") and at full value ("best case").
 */
const optionsSchema = z
  .object({
    months: z.number().int().min(1).max(24).optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    pipelineId: z.string().min(1).optional(),
  })
  .strict();

export type ForecastOptions = z.input<typeof optionsSchema>;

export interface ForecastMonth {
  /** YYYY-MM */
  month: string;
  recurringCents: number;
  weightedCents: number;
  bestCaseCents: number;
  /** Deals already won with a close in this month. */
  wonCents: number;
  /** Open deals expected to close this month. */
  openDeals: number;
  /** recurring + won + weighted, as text. */
  expected: string;
}

export interface Forecast {
  currency: string;
  months: ForecastMonth[];
  /** Open deals whose close date has passed: they need a new date or closing. */
  overdue: { deals: number; weightedCents: number; bestCaseCents: number };
  /** Open deals with no close date, which the forecast can't place. */
  undated: { deals: number; weightedCents: number; bestCaseCents: number };
  totalExpectedCents: number;
  /** Deals or recurring invoices in currencies with no exchange rate, left out. */
  otherCurrency: number;
}

const monthOf = (isoDay: string) => isoDay.slice(0, 7);

export function forecast(ctx: Ctx, options: ForecastOptions = {}): Forecast {
  const o = parseInput(optionsSchema, options, 'forecast options');
  const currency = o.currency ?? defaultCurrency(ctx);
  const now = ctx.now();
  const today = now.toISOString().slice(0, 10);
  const count = o.months ?? 3;
  const months: ForecastMonth[] = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
    months.push({
      month: d.toISOString().slice(0, 7),
      recurringCents: 0,
      weightedCents: 0,
      bestCaseCents: 0,
      wonCents: 0,
      openDeals: 0,
      expected: '',
    });
  }
  const byMonth = new Map(months.map((m) => [m.month, m]));
  const lastMonth = months.at(-1)?.month ?? monthOf(today);
  let other = 0;

  for (const r of listRecurringInvoices(ctx, { status: 'active' })) {
    // Other currencies are converted at today's rate; without a rate they are counted apart.
    const amountCents = convertCents(ctx, r.amountCents, r.currency, currency);
    if (amountCents === null) {
      other++;
      continue;
    }
    if (r.nextDate === null) continue;
    for (let k = 0; k < 2000; k++) {
      const date = periodDate(r.startDate, r.unit, r.every, k);
      if (date < r.nextDate) continue;
      if (monthOf(date) > lastMonth || (r.endDate !== null && date > r.endDate)) break;
      const m = byMonth.get(monthOf(date));
      if (m !== undefined) m.recurringCents += amountCents;
    }
  }

  const deals = ctx.db
    .prepare(
      `SELECT d.amount_cents, d.currency, d.close_date, d.closed_at, s.outcome, s.probability
       FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id
       WHERE d.archived_at IS NULL AND d.amount_cents IS NOT NULL
         AND (? IS NULL OR d.pipeline_id = ?)`,
    )
    .all(o.pipelineId ?? null, o.pipelineId ?? null) as {
    amount_cents: number;
    currency: string;
    close_date: string | null;
    closed_at: string | null;
    outcome: 'open' | 'won' | 'lost';
    probability: number;
  }[];
  const overdue = { deals: 0, weightedCents: 0, bestCaseCents: 0 };
  const undated = { deals: 0, weightedCents: 0, bestCaseCents: 0 };
  for (const d of deals) {
    if (d.outcome === 'lost') continue;
    // Each deal converts at the rate on its close date (Salesforce's dated rates).
    const amount = convertCents(
      ctx,
      d.amount_cents,
      d.currency,
      currency,
      d.close_date ?? d.closed_at?.slice(0, 10),
    );
    if (amount === null) {
      other++;
      continue;
    }
    if (d.outcome === 'won') {
      const when = d.close_date ?? d.closed_at?.slice(0, 10) ?? null;
      const m = when === null ? undefined : byMonth.get(monthOf(when));
      if (m !== undefined) m.wonCents += amount;
      continue;
    }
    const weighted = Math.round(amount * d.probability);
    const bucket =
      d.close_date === null
        ? undated
        : d.close_date < today
          ? overdue
          : byMonth.get(monthOf(d.close_date));
    if (bucket === undefined) continue;
    if ('deals' in bucket) {
      bucket.deals++;
      bucket.weightedCents += weighted;
      bucket.bestCaseCents += amount;
    } else {
      bucket.openDeals++;
      bucket.weightedCents += weighted;
      bucket.bestCaseCents += amount;
    }
  }
  let total = 0;
  for (const m of months) {
    const expected = m.recurringCents + m.wonCents + m.weightedCents;
    m.expected = formatMoney(expected, currency);
    total += expected;
  }
  return { currency, months, overdue, undated, totalExpectedCents: total, otherCurrency: other };
}
