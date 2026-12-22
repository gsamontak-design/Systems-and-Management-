import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { businessToday } from './documents.js';
import { eventProps, getInvoice, invoiceLabel, type Invoice } from './invoices.js';
import { settleRewards } from './rewards.js';
import { totalsOf, type NewLine, type Totals } from './lines.js';
import { returnSold, soldOn } from './invoiceStock.js';
import { formatMoney, lineTotals, moneyInput, near, toCents } from './money.js';

/**
 * Credit notes take money off an issued invoice, fully or in part. The invoice itself never
 * changes; what is owed goes down. It moves no money: when the customer had already paid, the
 * credit note says how much is due back. A card payment can be sent back from SAM (refunds.ts).
 */
export interface CreditNote extends Totals {
  id: string;
  /** Shown as CN-1001. */
  number: number;
  invoiceId: string;
  /** The label of the invoice it belongs to, e.g. INV-1001. */
  invoice: string;
  reason: string | null;
  currency: string;
  issueDate: string;
  lines: CreditLine[];
  /** The part the customer had already paid, so it is due back to them. */
  refundCents: number;
  /** The credited items went back into stock. */
  restocked: boolean;
  createdAt: string;
}

/** A credited line, with the invoice line it takes from (null for a plain amount). */
export type CreditLine = NewLine & { invoiceLineId: string | null };

interface Row {
  id: string;
  number: number;
  invoice_id: string;
  invoice_number: number;
  reason: string | null;
  currency: string;
  issue_date: string;
  lines: string;
  subtotal_cents: number;
  discount_cents: number;
  tax_cents: number;
  total_cents: number;
  refund_cents: number;
  restocked: number;
  created_at: string;
}

const fromRow = (r: Row): CreditNote => ({
  id: r.id,
  number: r.number,
  invoiceId: r.invoice_id,
  invoice: invoiceLabel({ number: r.invoice_number }),
  reason: r.reason,
  currency: r.currency,
  issueDate: r.issue_date,
  lines: JSON.parse(r.lines) as CreditLine[],
  subtotalCents: r.subtotal_cents,
  discountCents: r.discount_cents,
  taxCents: r.tax_cents,
  totalCents: r.total_cents,
  refundCents: r.refund_cents,
  restocked: r.restocked === 1,
  createdAt: r.created_at,
});

export const creditNoteLabel = (c: { number: number }) => `CN-${String(c.number)}`;

const SELECT = `SELECT n.*, i.number AS invoice_number FROM credit_notes n
  JOIN invoices i ON i.id = n.invoice_id`;

export function getCreditNote(ctx: Ctx, id: string): CreditNote {
  const row = ctx.db.prepare(`${SELECT} WHERE n.id = ?`).get(id) as Row | undefined;
  if (row === undefined) throw notFound('Credit note', id);
  return fromRow(row);
}

/** Newest first; only one invoice's when it is named. */
export function listCreditNotes(ctx: Ctx, options: { invoiceId?: string } = {}): CreditNote[] {
  const id = options.invoiceId ?? null;
  return (
    ctx.db
      .prepare(`${SELECT} WHERE ? IS NULL OR n.invoice_id = ? ORDER BY n.number DESC`)
      .all(id, id) as Row[]
  ).map(fromRow);
}

const creditSchema = z
  .object({
    reason: z.string().trim().min(1).max(1000).nullable().optional(),
    /** How many of which invoice lines. */
    lines: z
      .array(z.object({ lineId: z.string().min(1), quantity: z.number().positive() }).strict())
      .min(1)
      .max(200)
      .optional(),
    /** Or a plain amount, tax included. With neither, everything that is left. */
    amount: moneyInput.refine((n) => n > 0, 'must be more than 0').optional(),
    /** Put the credited items back in stock (default). Off when they are lost or damaged. */
    restock: z.boolean().default(true),
  })
  .strict()
  .refine((v) => v.lines === undefined || v.amount === undefined, 'give lines or an amount');
export type CreditNoteInput = z.input<typeof creditSchema>;

/** How many of each invoice line earlier credit notes already took. */
function creditedQuantities(notes: CreditNote[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const l of notes.flatMap((n) => n.lines)) {
    if (l.invoiceLineId === null) continue;
    out.set(l.invoiceLineId, near((out.get(l.invoiceLineId) ?? 0) + l.quantity));
  }
  return out;
}

/** One line for a plain amount; its tax is the invoice's own share of tax. */
function amountLine(inv: Invoice, notes: CreditNote[], total: number): CreditLine {
  const taxLeft = inv.taxCents - notes.reduce((n, c) => n + c.taxCents, 0);
  const left = inv.totalCents - inv.creditedCents;
  const share = Math.round((total * inv.taxCents) / inv.totalCents);
  // Taking the last of it takes exactly the tax that is left, so the notes add up to the invoice.
  const tax = total === left ? taxLeft : Math.max(0, Math.min(share, taxLeft, total));
  const rates = new Set(inv.lines.map((l) => l.taxRateBp));
  return {
    invoiceLineId: null,
    productId: null,
    name: `Credit on invoice ${invoiceLabel(inv)}`,
    description: null,
    quantity: 1,
    unitPriceCents: total - tax,
    discountBp: 0,
    taxRateBp: rates.size === 1 ? (inv.lines[0]?.taxRateBp ?? 0) : 0,
    netCents: total - tax,
    taxCents: tax,
  };
}

/** Puts credited items back in stock, but only those from credit notes that said to. */
function restock(ctx: Ctx, inv: Invoice): void {
  const kept = new Map(soldOn(ctx, inv.id).map((s) => [s.productId, s.quantity]));
  const notes = listCreditNotes(ctx, { invoiceId: inv.id });
  const quantities = (list: CreditNote[], change: (productId: string, q: number) => void) => {
    for (const l of list.flatMap((n) => n.lines)) {
      if (l.productId !== null) change(l.productId, l.quantity);
    }
  };
  if (inv.creditedCents >= inv.totalCents) {
    // Nothing is sold any more, except what an earlier credit note left out of stock.
    kept.clear();
    quantities(
      notes.filter((n) => !n.restocked),
      (id, q) => kept.set(id, near((kept.get(id) ?? 0) + q)),
    );
  } else {
    quantities(
      notes.filter((n) => n.restocked),
      (id, q) => kept.set(id, near((kept.get(id) ?? 0) - q)),
    );
  }
  returnSold(ctx, inv.id, kept);
}

/** Makes a credit note for an issued or paid invoice. It can't be changed or deleted after. */
export function createCreditNote(
  ctx: Ctx,
  invoiceId: string,
  input: CreditNoteInput = {},
): CreditNote {
  const v = parseInput(creditSchema, input, 'credit note');
  return ctx.db.transaction(() => {
    const inv = getInvoice(ctx, invoiceId);
    if (inv.status === 'draft' || inv.status === 'void') {
      throw new SamError(
        'CONFLICT',
        inv.status === 'draft'
          ? `${invoiceLabel(inv)} hasn't been issued yet, so just change it`
          : `${invoiceLabel(inv)} is void, so there is nothing to credit`,
      );
    }
    const left = inv.totalCents - inv.creditedCents;
    if (left <= 0) {
      throw new SamError('CONFLICT', `${invoiceLabel(inv)} has already been credited in full`);
    }
    const notes = listCreditNotes(ctx, { invoiceId: inv.id });
    let lines: CreditLine[];
    if (v.lines !== undefined) {
      const taken = creditedQuantities(notes);
      lines = v.lines.map(({ lineId, quantity }) => {
        const line = inv.lines.find((l) => l.id === lineId);
        if (line === undefined) throw notFound('Invoice line', lineId);
        const { id, ...rest } = line;
        const most = near(line.quantity - (taken.get(id) ?? 0));
        if (near(quantity) > most) {
          throw new SamError(
            'VALIDATION',
            `Only ${String(most)} of "${line.name}" is left to credit`,
          );
        }
        taken.set(id, near((taken.get(id) ?? 0) + quantity));
        return {
          ...rest,
          invoiceLineId: id,
          quantity: near(quantity),
          // A whole line is credited to its own cents, which a payment stage may have rounded.
          ...(near(quantity) === line.quantity
            ? { netCents: line.netCents, taxCents: line.taxCents }
            : lineTotals(near(quantity), line.unitPriceCents, line.discountBp, line.taxRateBp)),
        };
      });
    } else if (v.amount === undefined && notes.length === 0) {
      lines = inv.lines.map(({ id, ...l }) => ({ ...l, invoiceLineId: id }));
    } else {
      const total = v.amount === undefined ? left : toCents(v.amount);
      if (total > left) refuseTooMuch(inv, left);
      lines = [amountLine(inv, notes, total)];
    }
    const totals = totalsOf(lines);
    if (totals.totalCents <= 0) {
      throw new SamError('VALIDATION', 'A credit note needs an amount to take off');
    }
    if (totals.totalCents > left) refuseTooMuch(inv, left);
    const over = (credited: number) => Math.max(0, inv.paidCents + credited - inv.totalCents);
    const credited = inv.creditedCents + totals.totalCents;
    const refund = over(credited) - over(inv.creditedCents);
    const settled = inv.status === 'open' && inv.paidCents + credited >= inv.totalCents;
    const id = ctx.newId();
    const now = timestamp(ctx);
    ctx.db
      .prepare(
        `INSERT INTO credit_notes (id, number, invoice_id, reason, currency, issue_date, lines,
           subtotal_cents, discount_cents, tax_cents, total_cents, refund_cents, restocked, created_at)
         VALUES (?, (SELECT coalesce(max(number), 1000) + 1 FROM credit_notes), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        inv.id,
        v.reason ?? null,
        inv.currency,
        businessToday(ctx),
        JSON.stringify(lines),
        totals.subtotalCents,
        totals.discountCents,
        totals.taxCents,
        totals.totalCents,
        refund,
        v.restock ? 1 : 0,
        now,
      );
    // An old pay link asks for the old amount, so it is no longer shown or emailed. Its id stays,
    // so a payment already made on it is still found.
    ctx.db
      .prepare(
        `UPDATE invoices SET credited_cents = ?, payment_link_url = NULL, updated_at = ?,
           status = CASE WHEN ? THEN 'paid' ELSE status END,
           paid_at = CASE WHEN ? THEN ? ELSE paid_at END
         WHERE id = ?`,
      )
      .run(credited, now, settled ? 1 : 0, settled ? 1 : 0, now, inv.id);
    if (v.restock) restock(ctx, getInvoice(ctx, inv.id));
    settleRewards(ctx, inv.id);
    const note = getCreditNote(ctx, id);
    if (inv.contactId !== null) {
      recordEvent(ctx, {
        type: 'invoice.credited',
        contactId: inv.contactId,
        source: 'system',
        properties: {
          ...eventProps(inv),
          creditNote: creditNoteLabel(note),
          credited: note.totalCents / 100,
        },
      });
    }
    return note;
  })();
}

function refuseTooMuch(inv: Invoice, left: number): never {
  throw new SamError(
    'VALIDATION',
    `That's more than the ${formatMoney(left, inv.currency)} left on ${invoiceLabel(inv)}`,
  );
}
