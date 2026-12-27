import { z } from 'zod';
import { SamError } from '../errors.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import type { EmailTransport, Message } from '../channels/email.js';
import { recordEvent } from '../events/events.js';
import { cardNote } from './cardNote.js';
import {
  addDays,
  businessToday,
  formatDate,
  needSettings,
  sendDocumentEmail,
  type Paragraph,
} from './documents.js';
import {
  buildLines,
  linesForEmail,
  linesInput,
  loadLines,
  saveLines,
  totalsOf,
  type LineItem,
} from './lines.js';
import { checkParagraphs, giveCode, payPageUrl } from './documentCodes.js';
import { payWays, wayInWords } from './payDetails.js';
import { currencyInput, defaultCurrency, formatMoney, moneyInput, toCents } from './money.js';
import { chosenLines } from './choices.js';
import { returnSold, takeSold } from './invoiceStock.js';
import { getQuote, quoteLabel } from './quotes.js';
import { settleRewards } from './rewards.js';
import { getCompany } from '../crm/companies.js';
import { getDeal } from '../crm/deals.js';

/**
 * Invoices: drafts until issued, then open until paid in full (by card through the
 * business's own Stripe, or recorded by hand), or voided.
 */
export type InvoiceStatus = 'draft' | 'open' | 'paid' | 'void';

export interface Invoice {
  id: string;
  /** Shown as INV-1001. */
  number: number;
  status: InvoiceStatus;
  quoteId: string | null;
  /** Set when a subscription made it, with the billing period's start date. */
  subscriptionId: string | null;
  period: string | null;
  dealId: string | null;
  contactId: string | null;
  companyId: string | null;
  currency: string;
  issueDate: string | null;
  dueDays: number;
  dueDate: string | null;
  notes: string | null;
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
  paidCents: number;
  /** Taken off by credit notes (see creditNotes.ts). */
  creditedCents: number;
  /** What's still owed. */
  balanceCents: number;
  /** Open and past its due date. */
  overdue: boolean;
  paidAt: string | null;
  voidedAt: string | null;
  paymentLinkUrl: string | null;
  lines: LineItem[];
  sentAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface InvoiceRow {
  id: string;
  number: number;
  status: InvoiceStatus;
  quote_id: string | null;
  subscription_id: string | null;
  period: string | null;
  deal_id: string | null;
  contact_id: string | null;
  company_id: string | null;
  currency: string;
  issue_date: string | null;
  due_days: number;
  due_date: string | null;
  notes: string | null;
  subtotal_cents: number;
  discount_cents: number;
  tax_cents: number;
  total_cents: number;
  paid_cents: number;
  credited_cents: number;
  paid_at: string | null;
  overdue_at: string | null;
  voided_at: string | null;
  payment_link_id: string | null;
  payment_link_url: string | null;
  sent_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Payment {
  id: string;
  invoiceId: string;
  amountCents: number;
  method: 'stripe' | 'bank_transfer' | 'cash' | 'card' | 'other';
  reference: string | null;
  paidAt: string;
}

const fromRow = (ctx: Ctx, r: InvoiceRow): Invoice => ({
  id: r.id,
  number: r.number,
  status: r.status,
  quoteId: r.quote_id,
  subscriptionId: r.subscription_id,
  period: r.period,
  dealId: r.deal_id,
  contactId: r.contact_id,
  companyId: r.company_id,
  currency: r.currency,
  issueDate: r.issue_date,
  dueDays: r.due_days,
  dueDate: r.due_date,
  notes: r.notes,
  subtotalCents: r.subtotal_cents,
  discountCents: r.discount_cents,
  taxCents: r.tax_cents,
  totalCents: r.total_cents,
  paidCents: r.paid_cents,
  creditedCents: r.credited_cents,
  balanceCents:
    r.status === 'void' ? 0 : Math.max(0, r.total_cents - r.paid_cents - r.credited_cents),
  overdue: r.status === 'open' && r.due_date !== null && r.due_date < businessToday(ctx),
  paidAt: r.paid_at,
  voidedAt: r.voided_at,
  paymentLinkUrl: r.payment_link_url,
  lines: loadLines(ctx, { invoiceId: r.id }),
  sentAt: r.sent_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export const invoiceLabel = (i: { number: number }) => `INV-${String(i.number)}`;

const invoiceSchema = z
  .object({
    dealId: z.string().min(1).nullable().optional(),
    contactId: z.string().min(1).nullable().optional(),
    companyId: z.string().min(1).nullable().optional(),
    currency: currencyInput.optional(),
    /** Days from issue to due date. Default 14. */
    dueDays: z.number().int().min(0).max(365).optional(),
    /** E.g. bank details or a thank-you; shown under the lines. */
    notes: z.string().trim().min(1).max(5000).nullable().optional(),
    lines: linesInput,
  })
  .strict();
export type InvoiceInput = z.input<typeof invoiceSchema>;

export function getInvoice(ctx: Ctx, id: string): Invoice {
  const row = ctx.db.prepare('SELECT * FROM invoices WHERE id = ?').get(id) as
    InvoiceRow | undefined;
  if (row === undefined) throw notFound('Invoice', id);
  return fromRow(ctx, row);
}

export function findInvoiceByNumber(ctx: Ctx, number: number): Invoice | null {
  const row = ctx.db.prepare('SELECT id FROM invoices WHERE number = ?').get(number) as
    { id: string } | undefined;
  return row === undefined ? null : getInvoice(ctx, row.id);
}

/** Saves a new draft with the next number. */
export function insertInvoice(
  ctx: Ctx,
  fields: {
    quoteId: string | null;
    dealId: string | null;
    contactId: string | null;
    companyId: string | null;
    currency: string;
    dueDays: number;
    notes: string | null;
    lines: Omit<LineItem, 'id'>[];
  },
): Invoice {
  const totals = totalsOf(fields.lines);
  const id = ctx.newId();
  const now = timestamp(ctx);
  return ctx.db.transaction(() => {
    const next = (
      ctx.db.prepare('SELECT max(number) AS n FROM invoices WHERE number > 1000').get() as {
        n: number | null;
      }
    ).n;
    ctx.db
      .prepare(
        `INSERT INTO invoices (id, number, status, quote_id, deal_id, contact_id, company_id, currency, due_days, notes,
           subtotal_cents, discount_cents, tax_cents, total_cents, created_at, updated_at)
         VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        (next ?? 1000) + 1,
        fields.quoteId,
        fields.dealId,
        fields.contactId,
        fields.companyId,
        fields.currency,
        fields.dueDays,
        fields.notes,
        totals.subtotalCents,
        totals.discountCents,
        totals.taxCents,
        totals.totalCents,
        now,
        now,
      );
    saveLines(ctx, { invoiceId: id }, fields.lines);
    return getInvoice(ctx, id);
  })();
}

export function createInvoice(ctx: Ctx, input: InvoiceInput): Invoice {
  const v = parseInput(invoiceSchema, input, 'invoice');
  const deal = v.dealId == null ? null : getDeal(ctx, v.dealId);
  const contactId = v.contactId ?? deal?.contactId ?? null;
  const companyId = v.companyId ?? deal?.companyId ?? null;
  if (contactId !== null) getContact(ctx, contactId);
  if (companyId !== null) getCompany(ctx, companyId);
  const currency = v.currency ?? deal?.currency ?? defaultCurrency(ctx);
  return insertInvoice(ctx, {
    quoteId: null,
    dealId: deal?.id ?? null,
    contactId,
    companyId,
    currency,
    dueDays: v.dueDays ?? 14,
    notes: v.notes ?? null,
    lines: buildLines(ctx, v.lines, currency, { companyId, contactId }),
  });
}

/** Turns an accepted quote into a draft invoice (once; asking again gives the same one). */
export function invoiceFromQuote(
  ctx: Ctx,
  quoteId: string,
  options: { dueDays?: number; notes?: string | null } = {},
): Invoice {
  const q = getQuote(ctx, quoteId);
  if (ctx.db.prepare('SELECT 1 FROM payment_stages WHERE quote_id = ?').get(q.id)) {
    throw new SamError(
      'CONFLICT',
      `${quoteLabel(q)} is invoiced in stages; make the invoice from its stages`,
    );
  }
  const existing = ctx.db.prepare('SELECT id FROM invoices WHERE quote_id = ?').get(q.id) as
    { id: string } | undefined;
  if (existing !== undefined) return getInvoice(ctx, existing.id);
  if (q.status !== 'accepted') {
    throw new SamError('CONFLICT', `${quoteLabel(q)} hasn't been accepted`);
  }
  // An order invoices the quote's lines itself. Once it is cancelled with nothing invoiced,
  // the quote is free again.
  const order = ctx.db
    .prepare(
      `SELECT o.number FROM sales_orders o WHERE o.quote_id = ? AND (o.cancelled_at IS NULL OR EXISTS (
         SELECT 1 FROM sales_order_lines l JOIN order_line_invoices x ON x.order_line_id = l.id
         JOIN invoices i ON i.id = x.invoice_id WHERE l.order_id = o.id AND i.status <> 'void'))`,
    )
    .get(q.id) as { number: number } | undefined;
  if (order !== undefined) {
    throw new SamError(
      'CONFLICT',
      `${quoteLabel(q)} became order SO-${String(order.number)}; invoice it from there`,
    );
  }
  const o = parseInput(
    z
      .object({
        dueDays: z.number().int().min(0).max(365).optional(),
        notes: z.string().trim().min(1).max(5000).nullable().optional(),
      })
      .strict(),
    options,
    'invoice',
  );
  return insertInvoice(ctx, {
    quoteId: q.id,
    dealId: q.dealId,
    contactId: q.contactId,
    companyId: q.companyId,
    currency: q.currency,
    dueDays: o.dueDays ?? 14,
    notes: o.notes === undefined ? q.notes : o.notes,
    lines: chosenLines(q.lines),
  });
}

/**
 * A draft made from an order keeps the order's lines and quantities, so the order still knows
 * what was invoiced. Prices, wording around them and extra lines may change.
 */
function keepOrderLines(ctx: Ctx, inv: Invoice, lines: Omit<LineItem, 'id'>[]): void {
  const tracked = ctx.db
    .prepare(
      `SELECT l.name, x.quantity, o.number FROM order_line_invoices x
       JOIN sales_order_lines l ON l.id = x.order_line_id JOIN sales_orders o ON o.id = l.order_id
       WHERE x.invoice_id = ?`,
    )
    .all(inv.id) as { name: string; quantity: number; number: number }[];
  const left = [...lines];
  for (const t of tracked) {
    const at = left.findIndex((l) => l.name === t.name && l.quantity === t.quantity);
    if (at === -1) {
      throw new SamError(
        'CONFLICT',
        `This draft is from order SO-${String(t.number)}, so keep ${String(t.quantity)} × "${t.name}" on it. To invoice something else, delete the draft and make a new one from the order.`,
      );
    }
    left.splice(at, 1);
  }
}

/**
 * A draft for a payment stage keeps its amounts, so the stages still add up to the whole. Its
 * wording may change. Returns the lines to save, or null when the draft isn't for a stage.
 */
function stageLines(
  ctx: Ctx,
  inv: Invoice,
  currency: string,
  lines: Omit<LineItem, 'id'>[],
): Omit<LineItem, 'id'>[] | null {
  if (!ctx.db.prepare('SELECT 1 FROM payment_stages WHERE invoice_id = ?').get(inv.id)) return null;
  const amounts = (all: Omit<LineItem, 'id'>[]) =>
    all.map((l) => [l.quantity, l.unitPriceCents, l.discountBp, l.taxRateBp].join()).join(' ');
  if (currency !== inv.currency || amounts(lines) !== amounts(inv.lines)) {
    throw new SamError(
      'CONFLICT',
      'This draft is one stage of a payment plan, so its amounts stay as they are. To change them, delete the draft and change the stages.',
    );
  }
  return inv.lines.map((l, i) => ({
    ...l,
    name: lines[i]?.name ?? l.name,
    description: lines[i]?.description ?? null,
  }));
}

/** Changes a draft invoice. Issued invoices can't change: void and make a new one. */
export function updateInvoice(ctx: Ctx, id: string, patch: Partial<InvoiceInput>): Invoice {
  const v = parseInput(invoiceSchema.partial(), patch, 'invoice change');
  const inv = getInvoice(ctx, id);
  if (inv.status !== 'draft') {
    throw new SamError(
      'CONFLICT',
      `${invoiceLabel(inv)} was already issued; void it and make a new one`,
    );
  }
  const contactId = v.contactId === undefined ? inv.contactId : v.contactId;
  const companyId = v.companyId === undefined ? inv.companyId : v.companyId;
  const dealId = v.dealId === undefined ? inv.dealId : v.dealId;
  if (contactId !== null) getContact(ctx, contactId);
  if (companyId !== null) getCompany(ctx, companyId);
  if (dealId !== null) getDeal(ctx, dealId);
  const currency = v.currency ?? inv.currency;
  if (currency !== inv.currency && v.lines === undefined) {
    throw new SamError('VALIDATION', 'Give the lines again when changing the currency');
  }
  const asked =
    v.lines === undefined
      ? inv.lines
      : buildLines(ctx, v.lines, currency, { companyId, contactId });
  const lines = stageLines(ctx, inv, currency, asked) ?? asked;
  if (v.lines !== undefined) keepOrderLines(ctx, inv, lines);
  const totals = totalsOf(lines);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE invoices SET deal_id = ?, contact_id = ?, company_id = ?, currency = ?, due_days = ?, notes = ?,
           subtotal_cents = ?, discount_cents = ?, tax_cents = ?, total_cents = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        dealId,
        contactId,
        companyId,
        currency,
        v.dueDays ?? inv.dueDays,
        v.notes === undefined ? inv.notes : v.notes,
        totals.subtotalCents,
        totals.discountCents,
        totals.taxCents,
        totals.totalCents,
        timestamp(ctx),
        inv.id,
      );
    if (v.lines !== undefined) saveLines(ctx, { invoiceId: inv.id }, lines);
  })();
  return getInvoice(ctx, inv.id);
}

export function deleteInvoice(ctx: Ctx, id: string): void {
  const inv = getInvoice(ctx, id);
  if (inv.status !== 'draft') throw new SamError('CONFLICT', 'Only draft invoices can be deleted');
  ctx.db.prepare('DELETE FROM invoices WHERE id = ?').run(inv.id);
}

/** Issues a draft: it gets today's date and a due date, and can no longer change. */
export function issueInvoice(ctx: Ctx, id: string): Invoice {
  const inv = getInvoice(ctx, id);
  if (inv.status !== 'draft') return inv;
  if (inv.totalCents <= 0) throw new SamError('VALIDATION', 'An invoice needs something to pay');
  const today = businessToday(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        "UPDATE invoices SET status = 'open', issue_date = ?, due_date = ?, updated_at = ? WHERE id = ?",
      )
      .run(today, addDays(today, inv.dueDays), timestamp(ctx), inv.id);
    takeSold(ctx, inv.id, inv.currency);
    giveCode(ctx, 'invoice', inv.id);
    if (inv.contactId !== null) {
      recordEvent(ctx, {
        type: 'invoice.issued',
        contactId: inv.contactId,
        source: 'system',
        properties: eventProps(inv),
      });
    }
  })();
  return getInvoice(ctx, inv.id);
}

export const eventProps = (inv: Invoice) => ({
  invoiceId: inv.id,
  number: invoiceLabel(inv),
  total: inv.totalCents / 100,
  currency: inv.currency,
});

/** For an invoice that the customer's saved card pays by itself: when, and how to stop it. */
function cardParagraphs(ctx: Ctx, inv: Invoice): Paragraph[] | null {
  const card = cardNote(ctx, inv);
  if (card === null) return null;
  return [
    `You don’t have to do anything: we charge ${formatMoney(inv.balanceCents, inv.currency)} to your ${card.cardLabel} on ${formatDate(inv.dueDate ?? '')} or soon after.`,
    { label: 'Stop automatic payments', url: card.stopUrl },
  ];
}

/** The ways to pay without a card, for an email. The code to scan is on the page it links to. */
export function payParagraphs(ctx: Ctx, inv: Invoice): Paragraph[] {
  const ways = payWays(ctx, inv);
  const page = ways.length === 0 ? null : payPageUrl(ctx, inv.id);
  return [
    ...ways.flatMap((w): Paragraph[] =>
      w.url === null
        ? [wayInWords(w)]
        : [wayInWords(w), { label: `Pay with ${w.title}`, url: w.url }],
    ),
    ...(page === null ? [] : [{ label: 'See the ways to pay, with a code to scan', url: page }]),
  ];
}

/** Emails the invoice (issuing it first if it's a draft), with the pay link if there is one. */
export async function sendInvoice(
  ctx: Ctx,
  transport: EmailTransport,
  id: string,
): Promise<Message> {
  const settings = needSettings(ctx);
  const before = getInvoice(ctx, id);
  if (before.status === 'void' || before.status === 'paid') {
    throw new SamError('CONFLICT', `${invoiceLabel(before)} is ${before.status}`);
  }
  if (before.contactId === null) {
    throw new SamError('VALIDATION', 'The invoice has no contact to send it to');
  }
  const contact = getContact(ctx, before.contactId);
  const inv = issueInvoice(ctx, id);
  const money = (c: number) => formatMoney(c, inv.currency);
  const card = cardParagraphs(ctx, inv);
  const intro: Paragraph[] = [
    `Hi ${contact.firstName ?? 'there'},`,
    `Here is invoice ${invoiceLabel(inv)} from ${settings.businessName}, dated ${formatDate(inv.issueDate ?? '')}.`,
  ];
  const outro: Paragraph[] = [
    ...(inv.paidCents > 0 ? [`Already paid: ${money(inv.paidCents)}`] : []),
    ...(inv.creditedCents > 0 ? [`Taken off by credit notes: ${money(inv.creditedCents)}`] : []),
    `Amount due: ${money(inv.balanceCents)} by ${formatDate(inv.dueDate ?? '')}.`,
    ...(inv.notes === null ? [] : [inv.notes]),
    ...(card ?? [
      ...payParagraphs(ctx, inv),
      ...(inv.paymentLinkUrl === null
        ? []
        : [{ label: 'Pay now by card', url: inv.paymentLinkUrl }]),
    ]),
    ...checkParagraphs(ctx, 'invoice', inv.id),
  ];
  const message = await sendDocumentEmail(ctx, transport, {
    contactId: contact.id,
    subject: `Invoice ${invoiceLabel(inv)} from ${settings.businessName}`,
    intro,
    table: linesForEmail(inv.lines, inv, inv.currency),
    outro,
  });
  ctx.db
    .prepare('UPDATE invoices SET sent_at = ?, updated_at = ? WHERE id = ?')
    .run(timestamp(ctx), timestamp(ctx), inv.id);
  recordEvent(ctx, {
    type: 'invoice.sent',
    contactId: contact.id,
    source: 'system',
    properties: eventProps(inv),
  });
  return message;
}

/** Emails a friendly reminder for an open invoice, with the amount left and the pay link. */
export async function sendPaymentReminder(
  ctx: Ctx,
  transport: EmailTransport,
  id: string,
): Promise<Message> {
  const settings = needSettings(ctx);
  const inv = getInvoice(ctx, id);
  if (inv.status !== 'open') {
    throw new SamError(
      'CONFLICT',
      `${invoiceLabel(inv)} is ${inv.status}, so there is nothing to remind about`,
    );
  }
  if (inv.contactId === null) {
    throw new SamError('VALIDATION', 'The invoice has no contact to send it to');
  }
  const contact = getContact(ctx, inv.contactId);
  const money = (c: number) => formatMoney(c, inv.currency);
  const when = inv.overdue
    ? `was due on ${formatDate(inv.dueDate ?? '')}`
    : `is due on ${formatDate(inv.dueDate ?? '')}`;
  const message = await sendDocumentEmail(ctx, transport, {
    contactId: contact.id,
    subject: `Reminder: invoice ${invoiceLabel(inv)} from ${settings.businessName}`,
    intro: [
      `Hi ${contact.firstName ?? 'there'},`,
      `A friendly reminder that invoice ${invoiceLabel(inv)} ${when}. ${money(inv.balanceCents)} is still to pay.`,
    ],
    table: linesForEmail(inv.lines, inv, inv.currency),
    outro: [
      ...(cardParagraphs(ctx, inv) ?? [
        ...payParagraphs(ctx, inv),
        ...(inv.paymentLinkUrl === null
          ? []
          : [{ label: 'Pay now by card', url: inv.paymentLinkUrl }]),
      ]),
      ...checkParagraphs(ctx, 'invoice', inv.id),
      'If you have already paid, thank you, and please ignore this email.',
    ],
  });
  recordEvent(ctx, {
    type: 'invoice.reminded',
    contactId: contact.id,
    source: 'system',
    properties: { ...eventProps(inv), balance: inv.balanceCents / 100 },
  });
  return message;
}

const paymentSchema = z
  .object({
    amount: moneyInput.refine((n) => n > 0, 'must be more than 0'),
    method: z.enum(['stripe', 'bank_transfer', 'cash', 'card', 'other']),
    /** E.g. the bank reference or Stripe's id; a payment with the same reference counts once. */
    reference: z.string().trim().min(1).max(200).optional(),
    paidAt: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();
export type PaymentInput = z.input<typeof paymentSchema>;

/** Records money received. Paid in full, the invoice is marked paid. */
export function recordPayment(ctx: Ctx, invoiceId: string, input: PaymentInput): Invoice {
  const v = parseInput(paymentSchema, input, 'payment');
  const inv = getInvoice(ctx, invoiceId);
  if (v.reference !== undefined) {
    const seen = ctx.db
      .prepare('SELECT invoice_id FROM payments WHERE reference = ?')
      .get(v.reference) as { invoice_id: string } | undefined;
    if (seen !== undefined) return getInvoice(ctx, seen.invoice_id);
  }
  if (inv.status !== 'open') {
    throw new SamError(
      'CONFLICT',
      `${invoiceLabel(inv)} is ${inv.status}, so it can't take payments`,
    );
  }
  const cents = toCents(v.amount);
  if (cents > inv.balanceCents) {
    throw new SamError(
      'VALIDATION',
      `That's more than the ${formatMoney(inv.balanceCents, inv.currency)} still owed`,
    );
  }
  const paidAt = v.paidAt === undefined ? timestamp(ctx) : new Date(v.paidAt).toISOString();
  if (paidAt > timestamp(ctx))
    throw new SamError('VALIDATION', 'The payment date is in the future');
  const full = cents === inv.balanceCents;
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'INSERT INTO payments (id, invoice_id, amount_cents, method, reference, paid_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(ctx.newId(), inv.id, cents, v.method, v.reference ?? null, paidAt, timestamp(ctx));
    ctx.db
      .prepare(
        `UPDATE invoices SET paid_cents = paid_cents + ?, status = ?, paid_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(cents, full ? 'paid' : 'open', full ? paidAt : null, timestamp(ctx), inv.id);
    if (full) settleRewards(ctx, inv.id);
    if (inv.contactId !== null) {
      recordEvent(ctx, {
        type: 'payment.received',
        contactId: inv.contactId,
        source: 'system',
        occurredAt: paidAt,
        properties: { ...eventProps(inv), amount: cents / 100, method: v.method },
      });
      if (full) {
        recordEvent(ctx, {
          type: 'invoice.paid',
          contactId: inv.contactId,
          source: 'system',
          occurredAt: paidAt,
          properties: eventProps(inv),
        });
      }
    }
  })();
  return getInvoice(ctx, inv.id);
}

export function listPayments(ctx: Ctx, invoiceId: string): Payment[] {
  return (
    ctx.db
      .prepare('SELECT * FROM payments WHERE invoice_id = ? ORDER BY paid_at, created_at')
      .all(invoiceId) as {
      id: string;
      invoice_id: string;
      amount_cents: number;
      method: Payment['method'];
      reference: string | null;
      paid_at: string;
    }[]
  ).map((r) => ({
    id: r.id,
    invoiceId: r.invoice_id,
    amountCents: r.amount_cents,
    method: r.method,
    reference: r.reference,
    paidAt: r.paid_at,
  }));
}

/** Cancels an issued invoice that nothing was paid on. */
export function voidInvoice(ctx: Ctx, id: string): Invoice {
  const inv = getInvoice(ctx, id);
  if (inv.status === 'void') return inv;
  if (inv.paidCents > 0) {
    throw new SamError('CONFLICT', `${invoiceLabel(inv)} has payments, so it can't be voided`);
  }
  if (inv.creditedCents > 0) {
    throw new SamError(
      'CONFLICT',
      `${invoiceLabel(inv)} has credit notes, so it can't be voided; credit the rest instead`,
    );
  }
  if (inv.status === 'draft')
    throw new SamError('CONFLICT', 'Delete a draft instead of voiding it');
  const now = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare("UPDATE invoices SET status = 'void', voided_at = ?, updated_at = ? WHERE id = ?")
      .run(now, now, inv.id);
    returnSold(ctx, inv.id);
  })();
  return getInvoice(ctx, inv.id);
}

/** Records `invoice.overdue` once for each open invoice past its due date. Returns how many. */
export function checkOverdueInvoices(ctx: Ctx): number {
  const rows = ctx.db
    .prepare(
      // One whose bank payment is on its way is not chased.
      `SELECT id FROM invoices WHERE status = 'open' AND due_date < ? AND overdue_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM payments_on_way w WHERE w.invoice_id = invoices.id)`,
    )
    .all(businessToday(ctx)) as { id: string }[];
  for (const { id } of rows) {
    const inv = getInvoice(ctx, id);
    ctx.db.transaction(() => {
      ctx.db.prepare('UPDATE invoices SET overdue_at = ? WHERE id = ?').run(timestamp(ctx), id);
      if (inv.contactId !== null) {
        recordEvent(ctx, {
          type: 'invoice.overdue',
          contactId: inv.contactId,
          source: 'system',
          properties: { ...eventProps(inv), balance: inv.balanceCents / 100 },
        });
      }
    })();
  }
  return rows.length;
}

export function listInvoices(
  ctx: Ctx,
  options: {
    status?: InvoiceStatus;
    contactId?: string;
    dealId?: string;
    overdue?: boolean;
    /** Only this many, the newest first. */
    latest?: number;
  } = {},
): Invoice[] {
  const invoices = (
    ctx.db
      .prepare(
        `SELECT * FROM invoices WHERE (? IS NULL OR status = ?) AND (? IS NULL OR contact_id = ?)
           AND (? IS NULL OR deal_id = ?) ORDER BY number DESC LIMIT ?`,
      )
      .all(
        options.status ?? null,
        options.status ?? null,
        options.contactId ?? null,
        options.contactId ?? null,
        options.dealId ?? null,
        options.dealId ?? null,
        options.overdue === undefined ? (options.latest ?? -1) : -1,
      ) as InvoiceRow[]
  ).map((r) => fromRow(ctx, r));
  return options.overdue === undefined
    ? invoices
    : invoices.filter((i) => i.overdue === options.overdue).slice(0, options.latest);
}

/** Money owed to the business right now, per currency: open, and how much of it is overdue. */
export function receivables(
  ctx: Ctx,
): { currency: string; openCents: number; overdueCents: number }[] {
  const byCurrency = new Map<string, { openCents: number; overdueCents: number }>();
  for (const inv of listInvoices(ctx, { status: 'open' })) {
    const t = byCurrency.get(inv.currency) ?? { openCents: 0, overdueCents: 0 };
    t.openCents += inv.balanceCents;
    if (inv.overdue) t.overdueCents += inv.balanceCents;
    byCurrency.set(inv.currency, t);
  }
  return [...byCurrency]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, t]) => ({ currency, ...t }));
}

/** Saves the payment link made for an invoice (see stripe.ts). */
export function setPaymentLink(
  ctx: Ctx,
  id: string,
  /** `cents`: what it asks for, so a portal never offers a link for another amount. */
  link: { id: string; url: string; cents?: number } | null,
): void {
  ctx.db
    .prepare(
      'UPDATE invoices SET payment_link_id = ?, payment_link_url = ?, payment_link_cents = ?, updated_at = ? WHERE id = ?',
    )
    .run(link?.id ?? null, link?.url ?? null, link?.cents ?? null, timestamp(ctx), id);
}

/** The pay link to offer for an invoice: only one that asks for exactly what is owed now. */
export function rightPaymentLink(ctx: Ctx, inv: Invoice): string | null {
  const cents = ctx.db
    .prepare('SELECT payment_link_cents FROM invoices WHERE id = ?')
    .pluck()
    .get(inv.id) as number | null;
  return inv.status === 'open' && inv.balanceCents > 0 && cents === inv.balanceCents
    ? inv.paymentLinkUrl
    : null;
}

/** The Stripe payment link id behind an invoice's pay link, if any. */
export function paymentLinkId(ctx: Ctx, id: string): string | null {
  const row = ctx.db.prepare('SELECT payment_link_id FROM invoices WHERE id = ?').get(id) as
    { payment_link_id: string | null } | undefined;
  return row?.payment_link_id ?? null;
}

/** What the public API's description is made from. */
export const invoiceSchemas = {
  create: invoiceSchema,
  update: invoiceSchema.partial(),
  payment: paymentSchema,
};
