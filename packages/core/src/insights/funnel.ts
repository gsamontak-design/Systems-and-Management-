import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { resolvePeriod, type Period, type PeriodInput } from './period.js';

/**
 * How many people get from one step to the next, in order. It follows everyone who took the
 * first step in the period, and counts their later steps up to now. A visitor who later says
 * who they are is one person throughout.
 */
export const FUNNEL_STEPS = ['visit', 'form', 'contact', 'meeting', 'deal', 'won'] as const;
export type FunnelStep = (typeof FUNNEL_STEPS)[number];

const CONDITIONS: Record<FunnelStep, string> = {
  visit: "e.type = 'page.viewed'",
  form: "e.type = 'form.submitted'",
  contact: "e.type = 'contact.created'",
  meeting: "e.type = 'booking.created'",
  deal: "e.type = 'deal.created'",
  // A deal can also be added as already won.
  won: "(e.type = 'deal.won' OR (e.type = 'deal.created' AND json_extract(e.properties, '$.outcome') = 'won'))",
};

const stepsSchema = z
  .array(z.enum(FUNNEL_STEPS))
  .min(2)
  .max(6)
  .refine((s) => new Set(s).size === s.length, 'a step is there twice');

export interface FunnelRow {
  step: FunnelStep;
  people: number;
  /** Out of the people at the step before, as a whole percent; null for the first step. */
  fromPrevious: number | null;
  /** Out of everyone who started. */
  fromStart: number | null;
  /** The middle time from the step before, in hours; null when nobody got here. */
  medianHours: number | null;
}

export interface FunnelReport {
  period: Period;
  rows: FunnelRow[];
}

/**
 * One form entry records the new contact a moment before the answer, so steps this close
 * together count as in order.
 */
const SAME_MOMENT = 60_000;

export function median(numbers: readonly number[]): number | null {
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const high = sorted[mid];
  if (high === undefined) return null;
  return sorted.length % 2 === 1 ? high : ((sorted[mid - 1] ?? high) + high) / 2;
}

export function funnelReport(
  ctx: Ctx,
  input: { steps: FunnelStep[]; period?: PeriodInput },
): FunnelReport {
  const steps = parseInput(stepsSchema, input.steps, 'funnel');
  const period = resolvePeriod(ctx, input.period);
  // Deals are followed through the person on them.
  const find = (step: FunnelStep) =>
    ctx.db
      .prepare(
        `SELECT coalesce(e.contact_id, d.contact_id, 'visitor ' || e.anonymous_id) AS who, e.occurred_at AS at
         FROM events e LEFT JOIN deals d ON d.id = e.deal_id
         WHERE ${CONDITIONS[step]} AND e.occurred_at >= ? AND who IS NOT NULL
         ORDER BY e.occurred_at`,
      )
      .iterate(new Date(Date.parse(period.start) - SAME_MOMENT).toISOString()) as IterableIterator<{
      who: string;
      at: string;
    }>;

  /** When each person still in the funnel got to the step just counted. */
  let here = new Map<string, number>();
  const rows: FunnelRow[] = [];
  steps.forEach((step, i) => {
    const next = new Map<string, number>();
    const waits: number[] = [];
    for (const { who, at } of find(step)) {
      if (next.has(who)) continue;
      const time = Date.parse(at);
      if (i === 0) {
        if (at >= period.start && at < period.end) next.set(who, time);
        continue;
      }
      const before = here.get(who);
      if (before === undefined || time < before - SAME_MOMENT) continue;
      next.set(who, Math.max(before, time));
      waits.push(Math.max(0, time - before));
    }
    const start = rows[0]?.people ?? next.size;
    const wait = median(waits);
    const of = (n: number) => (n === 0 ? null : Math.round((next.size / n) * 100));
    rows.push({
      step,
      people: next.size,
      fromPrevious: i === 0 ? null : of(here.size),
      fromStart: of(start),
      medianHours: wait === null ? null : Math.round(wait / 360_000) / 10,
    });
    here = next;
  });
  return { period, rows };
}
