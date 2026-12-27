import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { toHomeCents } from '../revenue/currency.js';
import { defaultCurrency, moneyInput, toCents } from '../revenue/money.js';
import { requireTeamManager } from '../team/users.js';

/**
 * What a visit, project or deal earned: what the customer pays before tax, less people's hours
 * at what each costs, parts at buying price, and expenses.
 */
export const JOB_KINDS = ['visit', 'project', 'deal'] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export interface JobProfit {
  kind: JobKind;
  id: string;
  name: string;
  currency: string;
  /** What was agreed: the accepted quote, the visit's lines or the deal's amount. */
  plannedCents: number | null;
  /** On invoices so far, before tax. */
  invoicedCents: number;
  timeMinutes: number;
  timeCents: number;
  partsCents: number;
  expensesCents: number;
  costCents: number;
  profitCents: number;
  /** Costs are more than was agreed. */
  overPlan: boolean;
  /** People or parts whose cost nobody filled in, so the profit looks too good. */
  missing: string[];
}

export function setHourCost(ctx: Ctx, userId: string, cost: unknown): void {
  requireTeamManager(ctx);
  const v = parseInput(moneyInput.nullable(), cost, 'cost of an hour');
  const done = ctx.db
    .prepare('UPDATE users SET hour_cost_cents = ? WHERE id = ?')
    .run(v === null ? null : toCents(v), userId);
  if (done.changes === 0) throw notFound('Person', userId);
}
export const hourCosts = (ctx: Ctx): { userId: string; name: string; cents: number | null }[] =>
  ctx.db
    .prepare(
      'SELECT id AS userId, name, hour_cost_cents AS cents FROM users WHERE disabled_at IS NULL ORDER BY name',
    )
    .all() as { userId: string; name: string; cents: number | null }[];

const TABLE = { visit: 'field_jobs', project: 'projects', deal: 'deals' } as const;

export function jobProfit(ctx: Ctx, kind: unknown, id: string): JobProfit {
  const k = parseInput(z.enum(JOB_KINDS), kind, 'kind of job');
  const row = ctx.db.prepare(`SELECT * FROM ${TABLE[k]} WHERE id = ?`).get(id) as
    Record<string, unknown> | undefined;
  if (row === undefined) throw notFound('Job', id);
  const deal = k === 'deal' ? id : ((row.deal_id as string | null | undefined) ?? null);
  const at = { id, deal };
  const missing = new Set<string>();
  const home = (cents: number, currency: string) => toHomeCents(ctx, cents, currency) ?? 0;

  // A finished visit took as long as it was planned for; deals and projects have timers.
  const time = ctx.db
    .prepare(
      k === 'visit'
        ? `SELECT u.name, u.hour_cost_cents AS cost, j.minutes FROM field_jobs j
           JOIN users u ON u.id = j.user_id WHERE j.id = @id AND j.status = 'done'`
        : `SELECT u.name, u.hour_cost_cents AS cost, sum(x.minutes) AS minutes
           FROM time_entries x JOIN users u ON u.id = x.user_id WHERE x.deal_id = @deal GROUP BY u.id`,
    )
    .all(at) as { name: string; cost: number | null; minutes: number }[];
  let timeCents = 0;
  for (const t of time) {
    if (t.cost === null) missing.add(t.name);
    timeCents += Math.round(((t.cost ?? 0) * t.minutes) / 60);
  }

  const expenses = ctx.db
    .prepare(
      k === 'visit'
        ? 'SELECT amount_cents AS cents, currency FROM expenses WHERE job_id = @id'
        : k === 'project'
          ? 'SELECT amount_cents AS cents, currency FROM expenses WHERE project_id = @id'
          : `SELECT amount_cents AS cents, currency FROM expenses
             WHERE project_id IN (SELECT id FROM projects WHERE deal_id = @deal)`,
    )
    .all(at) as { cents: number; currency: string }[];
  const expensesCents = expenses.reduce((sum, e) => sum + home(e.cents, e.currency), 0);

  const invoices = ctx.db
    .prepare(
      `SELECT id, currency, total_cents - tax_cents AS cents FROM invoices
       WHERE status <> 'void' AND ${k === 'visit' ? 'id = @invoice' : 'deal_id = @deal'}`,
    )
    .all({ deal, invoice: (row.invoice_id as string | null | undefined) ?? null }) as {
    id: string;
    currency: string;
    cents: number;
  }[];
  const lines =
    k === 'visit'
      ? (JSON.parse(row.lines as string) as {
          productId?: string;
          quantity: number;
          unitPrice?: number;
        }[])
      : [];
  // Parts: what is on the invoices, or on the visit while it has none.
  const parts = (
    invoices.length > 0
      ? (ctx.db
          .prepare(
            `SELECT p.name, l.quantity, p.cost_cents AS cost, p.currency FROM line_items l
             JOIN products p ON p.id = l.product_id
             WHERE l.invoice_id IN (SELECT value FROM json_each(?))`,
          )
          .all(JSON.stringify(invoices.map((i) => i.id))) as Part[])
      : lines.flatMap((l) => {
          const p = l.productId === undefined ? undefined : productCost(ctx, l.productId);
          return p === undefined ? [] : [{ ...p, quantity: l.quantity }];
        })
  ).map((p) => {
    if (p.cost === null) missing.add(p.name);
    return home(Math.round((p.cost ?? 0) * p.quantity), p.currency);
  });
  const partsCents = parts.reduce((a, b) => a + b, 0);

  const quote = ctx.db
    .prepare(
      `SELECT currency, sum(total_cents - tax_cents) AS cents FROM quotes
       WHERE status = 'accepted' AND deal_id = ? GROUP BY currency`,
    )
    .get(deal) as { currency: string; cents: number } | undefined;
  const own =
    k === 'visit' && lines.length > 0
      ? lines.reduce((sum, l) => {
          const price =
            l.unitPrice === undefined
              ? (productCost(ctx, l.productId ?? '')?.price ?? 0)
              : toCents(l.unitPrice);
          return sum + Math.round(price * l.quantity);
        }, 0)
      : k === 'deal' && row.amount_cents !== null
        ? home(row.amount_cents as number, row.currency as string)
        : null;
  const plannedCents =
    k !== 'visit' && quote !== undefined ? home(quote.cents, quote.currency) : own;

  const invoicedCents = invoices.reduce((sum, i) => sum + home(i.cents, i.currency), 0);
  const costCents = timeCents + partsCents + expensesCents;
  return {
    kind: k,
    id,
    name: (row.name ?? row.title) as string,
    currency: defaultCurrency(ctx),
    plannedCents,
    invoicedCents,
    timeMinutes: time.reduce((sum, t) => sum + t.minutes, 0),
    timeCents,
    partsCents,
    expensesCents,
    costCents,
    profitCents: (invoices.length > 0 ? invoicedCents : (plannedCents ?? 0)) - costCents,
    overPlan: plannedCents !== null && costCents > plannedCents,
    missing: [...missing],
  };
}

interface Part {
  name: string;
  quantity: number;
  cost: number | null;
  currency: string;
}
const productCost = (ctx: Ctx, id: string) =>
  ctx.db
    .prepare(
      'SELECT name, cost_cents AS cost, currency, unit_price_cents AS price FROM products WHERE id = ?',
    )
    .get(id) as (Omit<Part, 'quantity'> & { price: number }) | undefined;

/** The jobs of a kind finished or worked on lately, the worst profit first. */
export function jobProfits(ctx: Ctx, kind: unknown): JobProfit[] {
  const k = parseInput(z.enum(JOB_KINDS), kind, 'kind of job');
  const since = new Date(ctx.now().getTime() - 90 * 86_400_000).toISOString();
  const ids = ctx.db
    .prepare(
      `SELECT id FROM ${TABLE[k]} WHERE updated_at >= ? ${k === 'visit' ? "AND status = 'done'" : k === 'deal' ? 'AND archived_at IS NULL' : ''}
       ORDER BY updated_at DESC LIMIT 200`,
    )
    .pluck()
    .all(since) as string[];
  return ids
    .map((id) => jobProfit(ctx, k, id))
    .filter((j) => j.costCents > 0 || j.invoicedCents > 0 || j.timeMinutes > 0)
    .sort((a, b) => a.profitCents - b.profitCents);
}
