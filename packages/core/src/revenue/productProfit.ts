import type { Ctx } from '../crm/context.js';
import type { PeriodInput } from '../insights/period.js';
import type { CreditLine } from './creditNotes.js';
import { buyingCost, soldOn } from './invoiceStock.js';
import { near } from './money.js';
import { splitByWeights } from './split.js';
import { businessPeriod } from './taxReport.js';

/**
 * Profit for each product: what it sold for before tax, less what it cost to buy. It goes by the
 * invoice date, and credit notes come off the sale they belong to.
 */
export interface ProductProfit {
  productId: string;
  name: string;
  currency: string;
  quantity: number;
  salesCents: number;
  /** Null while the buying cost isn't known for all of it. */
  costCents: number | null;
  profitCents: number | null;
  /** Profit as a share of sales, in percent. */
  marginPercent: number | null;
}

export interface ProductProfitReport {
  from: string;
  to: string;
  rows: ProductProfit[];
  /** Only products whose cost is known. */
  totals: { currency: string; salesCents: number; costCents: number; profitCents: number }[];
}

export function productProfit(ctx: Ctx, input: PeriodInput = {}): ProductProfitReport {
  const { from, to } = businessPeriod(ctx, input);
  const invoices = ctx.db
    .prepare(
      `SELECT id, currency FROM invoices
       WHERE status IN ('open', 'paid') AND issue_date BETWEEN ? AND ? ORDER BY issue_date, number`,
    )
    .all(from, to) as { id: string; currency: string }[];
  const costAt = ctx.db.prepare(
    'SELECT unit_cost_cents AS c FROM invoice_costs WHERE invoice_id = ? AND product_id = ?',
  );
  const nameOf = ctx.db.prepare('SELECT name FROM products WHERE id = ?');
  // The invoices of one payment plan are credited as one sale.
  const family = ctx.db.prepare(
    `SELECT DISTINCT i.id, i.subtotal_cents - i.discount_cents AS net FROM invoices i
     WHERE i.status IN ('open', 'paid') AND (i.id = @id OR i.id IN (
       SELECT x.invoice_id FROM payment_stages s JOIN payment_stages x
         ON x.quote_id = s.quote_id OR x.order_id = s.order_id WHERE s.invoice_id = @id))`,
  );
  const creditsOn = ctx.db.prepare(
    'SELECT lines, restocked FROM credit_notes WHERE invoice_id = ?',
  );
  const rows = new Map<string, Omit<ProductProfit, 'profitCents' | 'marginPercent'>>();
  for (const inv of invoices) {
    const sold = soldOn(ctx, inv.id);
    if (sold.length === 0) continue;
    const parts = family.all({ id: inv.id }) as { id: string; net: number }[];
    const all = parts.reduce((n, p) => n + p.net, 0);
    const other = Math.max(0, all - sold.reduce((n, s) => n + s.netCents, 0));
    /** Taken off by credits: the money, and how many came back (so they cost nothing). */
    const off = new Map(sold.map((s) => [s.productId, { net: 0, back: 0, quantity: 0 }]));
    for (const p of parts) {
      for (const c of creditsOn.all(p.id) as { lines: string; restocked: number }[]) {
        for (const l of JSON.parse(c.lines) as CreditLine[]) {
          const own = l.productId === null ? undefined : off.get(l.productId);
          if (own !== undefined) {
            own.net += l.netCents;
            own.quantity = near(own.quantity + l.quantity);
            if (c.restocked === 1) own.back = near(own.back + l.quantity);
          } else if (l.invoiceLineId === null || parts.length > 1) {
            // A plain amount comes off everything on the invoice, in proportion.
            const shares = splitByWeights(l.netCents, [...sold.map((s) => s.netCents), other]);
            sold.forEach((s, i) => {
              const o = off.get(s.productId);
              if (o !== undefined) o.net += shares[i] ?? 0;
            });
          }
        }
      }
    }
    for (const s of sold) {
      const o = off.get(s.productId) ?? { net: 0, back: 0, quantity: 0 };
      const unit =
        (costAt.get(inv.id, s.productId) as { c: number } | undefined)?.c ??
        buyingCost(ctx, s.productId, inv.currency);
      const key = `${inv.currency} ${s.productId}`;
      const r = rows.get(key) ?? {
        productId: s.productId,
        name: (nameOf.get(s.productId) as { name: string }).name,
        currency: inv.currency,
        quantity: 0,
        salesCents: 0,
        costCents: 0,
      };
      r.quantity = near(r.quantity + s.quantity - o.quantity);
      r.salesCents += s.netCents - o.net;
      r.costCents =
        unit === null || r.costCents === null
          ? null
          : r.costCents + Math.round(unit * near(s.quantity - o.back));
      rows.set(key, r);
    }
  }
  const done = [...rows.values()]
    .map((r): ProductProfit => {
      const profitCents = r.costCents === null ? null : r.salesCents - r.costCents;
      return {
        ...r,
        profitCents,
        marginPercent:
          profitCents === null || r.salesCents <= 0
            ? null
            : Math.round((profitCents / r.salesCents) * 1000) / 10,
      };
    })
    .sort(
      (a, b) =>
        a.currency.localeCompare(b.currency) ||
        (b.profitCents ?? -Infinity) - (a.profitCents ?? -Infinity) ||
        a.name.localeCompare(b.name),
    );
  const totals = new Map<string, ProductProfitReport['totals'][number]>();
  for (const r of done) {
    if (r.costCents === null) continue;
    const t = totals.get(r.currency) ?? {
      currency: r.currency,
      salesCents: 0,
      costCents: 0,
      profitCents: 0,
    };
    t.salesCents += r.salesCents;
    t.costCents += r.costCents;
    t.profitCents += r.salesCents - r.costCents;
    totals.set(r.currency, t);
  }
  return { from, to, rows: done, totals: [...totals.values()] };
}
