import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { chosenLines } from './choices.js';
import { getInvoice, insertInvoice, type Invoice, type InvoiceStatus } from './invoices.js';
import type { NewLine } from './lines.js';
import { percentInput, toBasisPoints } from './money.js';
import { getOrder, orderLabel } from './orders.js';
import { getQuote, quoteLabel } from './quotes.js';
import { splitByWeights } from './split.js';

/**
 * Payment stages: a quote or an order invoiced in parts, such as 30% now and 70% on completion.
 * Each stage makes one invoice. Tax is split rate by rate, and the stages always add up to the
 * exact total.
 */
export type StageOwner = { quoteId: string } | { orderId: string };

export interface PaymentStage {
  id: string;
  name: string;
  percent: number;
  netCents: number;
  taxCents: number;
  totalCents: number;
  /** Its invoice; null when none was made yet, or it was deleted or voided. */
  invoice: { id: string; number: number; status: InvoiceStatus } | null;
}

interface Row {
  id: string;
  quote_id: string | null;
  order_id: string | null;
  name: string;
  share_bp: number;
  invoice_id: string | null;
  number: number | null;
  status: InvoiceStatus | null;
}

const stagesSchema = z
  .array(
    z
      .object({
        name: z.string().trim().min(1).max(100),
        percent: percentInput.refine((n) => n > 0, 'must be more than 0'),
      })
      .strict(),
  )
  .max(24)
  .refine((s) => s.length !== 1, 'give at least two stages')
  .refine(
    (s) => s.length === 0 || s.reduce((n, x) => n + toBasisPoints(x.percent), 0) === 10_000,
    'the stages must add up to 100%',
  );
export type StagesInput = z.input<typeof stagesSchema>;

/** The whole that is being split. */
function whole(ctx: Ctx, owner: StageOwner) {
  if ('orderId' in owner) {
    const o = getOrder(ctx, owner.orderId);
    return { ...o, label: orderLabel(o), ready: o.cancelledAt === null };
  }
  const q = getQuote(ctx, owner.quoteId);
  return {
    ...q,
    lines: chosenLines(q.lines),
    label: quoteLabel(q),
    ready: q.status === 'accepted',
  };
}

const rowsOf = (ctx: Ctx, owner: StageOwner): Row[] => {
  const [column, id] =
    'orderId' in owner ? ['order_id', owner.orderId] : ['quote_id', owner.quoteId];
  return ctx.db
    .prepare(
      `SELECT s.*, i.number, i.status FROM payment_stages s
       LEFT JOIN invoices i ON i.id = s.invoice_id WHERE s.${column} = ? ORDER BY s.position`,
    )
    .all(id) as Row[];
};

/** Each stage's part of every tax rate. */
function parts(lines: NewLine[], shares: number[]) {
  const rates = new Map<number, { net: number; tax: number }>();
  for (const l of lines) {
    const r = rates.get(l.taxRateBp) ?? { net: 0, tax: 0 };
    r.net += l.netCents;
    r.tax += l.taxCents;
    rates.set(l.taxRateBp, r);
  }
  const split = [...rates]
    .sort(([a], [b]) => b - a)
    .map(([taxRateBp, r]) => ({
      taxRateBp,
      net: splitByWeights(r.net, shares),
      tax: splitByWeights(r.tax, shares),
    }));
  return shares.map((_, i) =>
    split
      .map((s) => ({ taxRateBp: s.taxRateBp, netCents: s.net[i] ?? 0, taxCents: s.tax[i] ?? 0 }))
      .filter((s) => s.netCents + s.taxCents > 0),
  );
}

const live = (r: Row) => r.invoice_id !== null && r.status !== null && r.status !== 'void';

/** The stages in order, with their amounts now; empty when there is no plan. */
export function listStages(ctx: Ctx, owner: StageOwner): PaymentStage[] {
  const rows = rowsOf(ctx, owner);
  const amounts = parts(
    whole(ctx, owner).lines,
    rows.map((r) => r.share_bp),
  );
  return rows.map((r, i) => {
    const netCents = (amounts[i] ?? []).reduce((n, a) => n + a.netCents, 0);
    const taxCents = (amounts[i] ?? []).reduce((n, a) => n + a.taxCents, 0);
    return {
      id: r.id,
      name: r.name,
      percent: r.share_bp / 100,
      netCents,
      taxCents,
      totalCents: netCents + taxCents,
      invoice: live(r)
        ? { id: r.invoice_id ?? '', number: r.number ?? 0, status: r.status ?? 'draft' }
        : null,
    };
  });
}

/** Sets the stages; an empty list goes back to one invoice for everything. */
export function saveStages(ctx: Ctx, owner: StageOwner, input: StagesInput): PaymentStage[] {
  const v = parseInput(stagesSchema, input, 'payment stages');
  return ctx.db.transaction(() => {
    const w = whole(ctx, owner);
    if (rowsOf(ctx, owner).some(live)) {
      throw new SamError(
        'CONFLICT',
        `A stage of ${w.label} is already invoiced, so the stages can't change. Delete or void that invoice first.`,
      );
    }
    const other =
      'orderId' in owner
        ? getOrder(ctx, owner.orderId).invoices.find((i) => i.status !== 'void')
        : (ctx.db
            .prepare(
              `SELECT number FROM invoices WHERE quote_id = @id AND status <> 'void'
               UNION ALL SELECT number FROM sales_orders WHERE quote_id = @id AND cancelled_at IS NULL`,
            )
            .get({ id: owner.quoteId }) as { number: number } | undefined);
    if (v.length > 0 && other !== undefined) {
      throw new SamError(
        'CONFLICT',
        `${w.label} already has an invoice or an order, so it can't be split into stages here`,
      );
    }
    const [column, id] =
      'orderId' in owner ? ['order_id', owner.orderId] : ['quote_id', owner.quoteId];
    ctx.db.prepare(`DELETE FROM payment_stages WHERE ${column} = ?`).run(id);
    const add = ctx.db.prepare(
      `INSERT INTO payment_stages (id, ${column}, position, name, share_bp, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    v.forEach((s, i) => {
      add.run(ctx.newId(), id, i, s.name, toBasisPoints(s.percent), timestamp(ctx));
    });
    return listStages(ctx, owner);
  })();
}

/** Makes the draft invoice of one stage (once; asking again gives the same one). */
export function invoiceStage(ctx: Ctx, stageId: string): Invoice {
  return ctx.db.transaction(() => {
    const row = ctx.db
      .prepare('SELECT quote_id, order_id FROM payment_stages WHERE id = ?')
      .get(stageId) as { quote_id: string | null; order_id: string | null } | undefined;
    if (row === undefined) throw notFound('Payment stage', stageId);
    const owner: StageOwner =
      row.order_id === null ? { quoteId: row.quote_id ?? '' } : { orderId: row.order_id };
    const rows = rowsOf(ctx, owner);
    const at = rows.findIndex((r) => r.id === stageId);
    const stage = rows[at];
    if (stage !== undefined && live(stage)) return getInvoice(ctx, stage.invoice_id ?? '');
    const w = whole(ctx, owner);
    if (!w.ready) {
      throw new SamError(
        'CONFLICT',
        'orderId' in owner ? `${w.label} was cancelled` : `${w.label} hasn't been accepted`,
      );
    }
    const amounts =
      parts(
        w.lines,
        rows.map((r) => r.share_bp),
      )[at] ?? [];
    const share = `${String((stage?.share_bp ?? 0) / 100)}% of ${w.label}`;
    if (amounts.length === 0) {
      throw new SamError('CONFLICT', `There is nothing to pay for ${share}`);
    }
    const invoice = insertInvoice(ctx, {
      quoteId: null,
      dealId: w.dealId,
      contactId: w.contactId,
      companyId: w.companyId,
      currency: w.currency,
      dueDays: 14,
      notes: w.notes,
      lines: amounts.map((a) => ({
        productId: null,
        name: `${stage?.name ?? ''}: ${share}`,
        description:
          amounts.length === 1 ? null : `The part with ${String(a.taxRateBp / 100)}% tax`,
        quantity: 1,
        unitPriceCents: a.netCents,
        discountBp: 0,
        ...a,
      })),
    });
    ctx.db
      .prepare('UPDATE payment_stages SET invoice_id = ? WHERE id = ?')
      .run(invoice.id, stageId);
    return invoice;
  })();
}

/** "30% Deposit, then 70% On completion", for the customer; null without a plan. */
export function stagesInWords(ctx: Ctx, quoteId: string): string | null {
  const rows = rowsOf(ctx, { quoteId });
  if (rows.length === 0) return null;
  const words = rows.map((r) => `${String(r.share_bp / 100)}% ${r.name}`);
  return `Payment in stages: ${words.join(', then ')}.`;
}
