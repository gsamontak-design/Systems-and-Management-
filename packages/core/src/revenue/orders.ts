import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { insertInvoice, type Invoice, type InvoiceStatus } from './invoices.js';
import { totalsOf, type NewLine, type Totals } from './lines.js';
import { chosenLines } from './choices.js';
import { lineTotals, near } from './money.js';
import { getQuote, quoteLabel } from './quotes.js';

/**
 * Sales orders: what a customer ordered by accepting a quote. Each line keeps how much was
 * delivered and how much is on invoices, so an order can be delivered and invoiced in parts
 * without ever invoicing the same thing twice.
 */
export type OrderStatus = 'open' | 'part_delivered' | 'delivered' | 'cancelled';

export type OrderLine = NewLine & {
  id: string;
  delivered: number;
  /** On invoices that aren't void, drafts included. */
  invoiced: number;
};

export interface SalesOrder extends Totals {
  id: string;
  /** Shown as SO-1001. */
  number: number;
  status: OrderStatus;
  quoteId: string;
  dealId: string | null;
  contactId: string | null;
  companyId: string | null;
  currency: string;
  notes: string | null;
  cancelledAt: string | null;
  lines: OrderLine[];
  invoices: { id: string; number: number; status: InvoiceStatus }[];
  createdAt: string;
}

interface Row {
  id: string;
  number: number;
  quote_id: string;
  deal_id: string | null;
  contact_id: string | null;
  company_id: string | null;
  currency: string;
  notes: string | null;
  cancelled_at: string | null;
  created_at: string;
}
interface LineRow {
  id: string;
  product_id: string | null;
  name: string;
  description: string | null;
  quantity: number;
  delivered: number;
  unit_price_cents: number;
  discount_bp: number;
  tax_rate_bp: number;
  invoiced: number;
}

export const orderLabel = (o: { number: number }) => `SO-${String(o.number)}`;

function fromRow(ctx: Ctx, r: Row): SalesOrder {
  const lines = (
    ctx.db
      .prepare(
        `SELECT l.*, (SELECT coalesce(sum(x.quantity), 0) FROM order_line_invoices x
             JOIN invoices i ON i.id = x.invoice_id
             WHERE x.order_line_id = l.id AND i.status <> 'void') AS invoiced
         FROM sales_order_lines l WHERE l.order_id = ? ORDER BY l.position`,
      )
      .all(r.id) as LineRow[]
  ).map((l): OrderLine => ({
    id: l.id,
    productId: l.product_id,
    name: l.name,
    description: l.description,
    quantity: l.quantity,
    delivered: l.delivered,
    invoiced: near(l.invoiced),
    unitPriceCents: l.unit_price_cents,
    discountBp: l.discount_bp,
    taxRateBp: l.tax_rate_bp,
    ...lineTotals(l.quantity, l.unit_price_cents, l.discount_bp, l.tax_rate_bp),
  }));
  const status: OrderStatus =
    r.cancelled_at !== null
      ? 'cancelled'
      : lines.every((l) => l.delivered >= l.quantity)
        ? 'delivered'
        : lines.some((l) => l.delivered > 0)
          ? 'part_delivered'
          : 'open';
  return {
    id: r.id,
    number: r.number,
    status,
    quoteId: r.quote_id,
    dealId: r.deal_id,
    contactId: r.contact_id,
    companyId: r.company_id,
    currency: r.currency,
    notes: r.notes,
    cancelledAt: r.cancelled_at,
    lines,
    ...totalsOf(lines),
    invoices: ctx.db
      .prepare(
        `SELECT DISTINCT i.id, i.number, i.status FROM order_line_invoices x
         JOIN sales_order_lines l ON l.id = x.order_line_id JOIN invoices i ON i.id = x.invoice_id
         WHERE l.order_id = ? ORDER BY i.number`,
      )
      .all(r.id) as SalesOrder['invoices'],
    createdAt: r.created_at,
  };
}

export function getOrder(ctx: Ctx, id: string): SalesOrder {
  const row = ctx.db.prepare('SELECT * FROM sales_orders WHERE id = ?').get(id) as Row | undefined;
  if (row === undefined) throw notFound('Order', id);
  return fromRow(ctx, row);
}

/** Newest first. */
export function listOrders(
  ctx: Ctx,
  options: { status?: OrderStatus; quoteId?: string } = {},
): SalesOrder[] {
  const quote = options.quoteId ?? null;
  const all = (
    ctx.db
      .prepare('SELECT * FROM sales_orders WHERE ? IS NULL OR quote_id = ? ORDER BY number DESC')
      .all(quote, quote) as Row[]
  ).map((r) => fromRow(ctx, r));
  return options.status === undefined ? all : all.filter((o) => o.status === options.status);
}

/** Turns an accepted quote into an order (once; asking again gives the same one). */
export function orderFromQuote(ctx: Ctx, quoteId: string): SalesOrder {
  return ctx.db.transaction(() => {
    const q = getQuote(ctx, quoteId);
    const existing = ctx.db.prepare('SELECT id FROM sales_orders WHERE quote_id = ?').get(q.id) as
      { id: string } | undefined;
    if (existing !== undefined) return getOrder(ctx, existing.id);
    const staged = ctx.db
      .prepare(
        `SELECT i.number FROM payment_stages s JOIN invoices i ON i.id = s.invoice_id
         WHERE s.quote_id = ? AND i.status <> 'void'`,
      )
      .get(q.id) as { number: number } | undefined;
    if (staged !== undefined) {
      throw new SamError(
        'CONFLICT',
        `${quoteLabel(q)} is already being invoiced in stages (INV-${String(staged.number)}), so an order would invoice it twice`,
      );
    }
    if (q.status !== 'accepted') {
      throw new SamError('CONFLICT', `${quoteLabel(q)} hasn't been accepted`);
    }
    const invoiced = ctx.db
      .prepare("SELECT number FROM invoices WHERE quote_id = ? AND status <> 'void'")
      .get(q.id) as { number: number } | undefined;
    if (invoiced !== undefined) {
      throw new SamError(
        'CONFLICT',
        `${quoteLabel(q)} is already on invoice INV-${String(invoiced.number)}, so an order would invoice it twice`,
      );
    }
    const id = ctx.newId();
    const now = timestamp(ctx);
    ctx.db
      .prepare(
        `INSERT INTO sales_orders (id, number, quote_id, deal_id, contact_id, company_id, currency, notes, created_at, updated_at)
         VALUES (?, (SELECT coalesce(max(number), 1000) + 1 FROM sales_orders), ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, q.id, q.dealId, q.contactId, q.companyId, q.currency, q.notes, now, now);
    const add = ctx.db.prepare(
      `INSERT INTO sales_order_lines (id, order_id, position, product_id, name, description, quantity,
         unit_price_cents, discount_bp, tax_rate_bp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    chosenLines(q.lines).forEach((l, i) => {
      add.run(
        ctx.newId(),
        id,
        i,
        l.productId,
        l.name,
        l.description,
        l.quantity,
        l.unitPriceCents,
        l.discountBp,
        l.taxRateBp,
      );
    });
    // The stages agreed on the quote are now the order's.
    ctx.db
      .prepare('UPDATE payment_stages SET quote_id = NULL, order_id = ? WHERE quote_id = ?')
      .run(id, q.id);
    const order = getOrder(ctx, id);
    if (order.contactId !== null) {
      recordEvent(ctx, {
        type: 'order.created',
        contactId: order.contactId,
        source: 'system',
        properties: {
          orderId: id,
          number: orderLabel(order),
          total: order.totalCents / 100,
          currency: order.currency,
        },
      });
    }
    return order;
  })();
}

const quantity = z
  .number()
  .min(0)
  .max(1_000_000)
  .refine((n) => Math.abs(near(n) - n) < 1e-9, 'at most 3 decimal places');
const linesSchema = z
  .array(z.object({ lineId: z.string().min(1), quantity }).strict())
  .min(1)
  .max(200)
  .refine((l) => new Set(l.map((x) => x.lineId)).size === l.length, 'a line is there twice');
export type OrderQuantities = z.input<typeof linesSchema>;

function lineOf(order: SalesOrder, lineId: string): OrderLine {
  const line = order.lines.find((l) => l.id === lineId);
  if (line === undefined) throw notFound('Order line', lineId);
  return line;
}

function openOrder(ctx: Ctx, id: string): SalesOrder {
  const order = getOrder(ctx, id);
  if (order.status === 'cancelled') {
    throw new SamError('CONFLICT', `${orderLabel(order)} was cancelled`);
  }
  return order;
}

/** Sets how much of each line has been delivered in all (not how much was added today). */
export function setDelivered(ctx: Ctx, id: string, lines: OrderQuantities): SalesOrder {
  const v = parseInput(linesSchema, lines, 'delivery');
  return ctx.db.transaction(() => {
    const order = openOrder(ctx, id);
    const set = ctx.db.prepare('UPDATE sales_order_lines SET delivered = ? WHERE id = ?');
    for (const l of v) {
      const line = lineOf(order, l.lineId);
      if (l.quantity > line.quantity) {
        throw new SamError(
          'VALIDATION',
          `Only ${String(line.quantity)} of "${line.name}" was ordered`,
        );
      }
      set.run(near(l.quantity), line.id);
    }
    touch(ctx, order.id);
    return getOrder(ctx, order.id);
  })();
}

const touch = (ctx: Ctx, id: string) =>
  ctx.db.prepare('UPDATE sales_orders SET updated_at = ? WHERE id = ?').run(timestamp(ctx), id);

/** Stops an order for good. Invoices already made from it stay as they are. */
export function cancelOrder(ctx: Ctx, id: string): SalesOrder {
  const order = getOrder(ctx, id);
  if (order.status === 'cancelled') return order;
  if (order.status === 'delivered') {
    throw new SamError('CONFLICT', `${orderLabel(order)} was already delivered`);
  }
  ctx.db
    .prepare('UPDATE sales_orders SET cancelled_at = ?, updated_at = ? WHERE id = ?')
    .run(timestamp(ctx), timestamp(ctx), order.id);
  return getOrder(ctx, order.id);
}

/**
 * Makes a draft invoice for part of an order, or for everything not yet invoiced when no lines
 * are given. Deleting the draft or voiding the invoice makes its quantities free again.
 */
export function invoiceOrder(
  ctx: Ctx,
  id: string,
  options: { lines?: OrderQuantities; dueDays?: number } = {},
): Invoice {
  const v = parseInput(
    z
      .object({
        lines: linesSchema.optional(),
        dueDays: z.number().int().min(0).max(365).default(14),
      })
      .strict(),
    options,
    'invoice',
  );
  return ctx.db.transaction(() => {
    const order = openOrder(ctx, id);
    if (ctx.db.prepare('SELECT 1 FROM payment_stages WHERE order_id = ?').get(order.id)) {
      throw new SamError(
        'CONFLICT',
        `${orderLabel(order)} is invoiced in stages; make the invoice from its stages`,
      );
    }
    const wanted = (
      v.lines?.map((l) => ({ line: lineOf(order, l.lineId), quantity: near(l.quantity) })) ??
      order.lines.map((line) => ({ line, quantity: near(line.quantity - line.invoiced) }))
    ).filter((w) => w.quantity > 0);
    if (wanted.length === 0) {
      throw new SamError(
        'CONFLICT',
        v.lines === undefined
          ? `Everything on ${orderLabel(order)} is already invoiced`
          : 'Say how much of something to invoice',
      );
    }
    for (const { line, quantity: q } of wanted) {
      const left = near(line.quantity - line.invoiced);
      if (q > left) {
        throw new SamError(
          'VALIDATION',
          `Only ${String(left)} of "${line.name}" is left to invoice`,
        );
      }
    }
    const invoice = insertInvoice(ctx, {
      quoteId: null,
      dealId: order.dealId,
      contactId: order.contactId,
      companyId: order.companyId,
      currency: order.currency,
      dueDays: v.dueDays,
      notes: order.notes,
      lines: wanted.map(({ line, quantity: q }) => ({
        productId: line.productId,
        name: line.name,
        description: line.description,
        quantity: q,
        unitPriceCents: line.unitPriceCents,
        discountBp: line.discountBp,
        taxRateBp: line.taxRateBp,
        ...lineTotals(q, line.unitPriceCents, line.discountBp, line.taxRateBp),
      })),
    });
    const link = ctx.db.prepare('INSERT INTO order_line_invoices VALUES (?, ?, ?)');
    for (const { line, quantity: q } of wanted) link.run(line.id, invoice.id, q);
    touch(ctx, order.id);
    return invoice;
  })();
}
