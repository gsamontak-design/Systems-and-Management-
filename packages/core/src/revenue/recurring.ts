import { z } from 'zod';
import { SamError } from '../errors.js';
import { createTask } from '../crm/activities.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { getDeal } from '../crm/deals.js';
import { notFound, parseInput } from '../crm/validation.js';
import type { EmailTransport } from '../channels/email.js';
import { recordEvent } from '../events/events.js';
import { addDays, businessToday, formatDate } from './documents.js';
import {
  createInvoice,
  invoiceLabel,
  issueInvoice,
  sendInvoice,
  type Invoice,
} from './invoices.js';
import { buildLines, linesInput, totalsOf } from './lines.js';
import { currencyInput, defaultCurrency, formatMoney } from './money.js';

/**
 * Subscriptions (recurring invoices): "bill Ann £40 every month". Each period SAM makes the
 * invoice, issues it and, if asked, emails it with its pay link. Prices come from the
 * products each time, so a price change applies from the next invoice.
 */
export type RecurringStatus = 'active' | 'paused' | 'cancelled' | 'ended';
export type BillingUnit = 'week' | 'month' | 'year';

export interface RecurringInvoice {
  id: string;
  name: string;
  status: RecurringStatus;
  contactId: string;
  dealId: string | null;
  currency: string;
  lines: z.output<typeof linesInput>;
  unit: BillingUnit;
  every: number;
  /** The first billing date; later dates keep its day of the month. */
  startDate: string;
  /** The next date it bills, or null once it has stopped. */
  nextDate: string | null;
  endDate: string | null;
  dueDays: number;
  autoSend: boolean;
  notes: string | null;
  /** What one period costs now, and that cost per month. */
  amountCents: number;
  monthlyCents: number;
  /** "£40.00 every month" */
  description: string;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string;
  name: string;
  status: RecurringStatus;
  contact_id: string;
  deal_id: string | null;
  currency: string;
  lines: string;
  unit: BillingUnit;
  every: number;
  anchor_date: string;
  next_period: number;
  next_date: string | null;
  end_date: string | null;
  due_days: number;
  auto_send: number;
  notes: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

const isoDate = z.iso.date();

const subscriptionSchema = z
  .object({
    contactId: z.string().min(1),
    name: z.string().trim().min(1).max(200).optional(),
    dealId: z.string().min(1).nullable().optional(),
    currency: currencyInput.optional(),
    lines: linesInput,
    unit: z.enum(['week', 'month', 'year']),
    /** Every 1 month, every 3 months, ... */
    every: z.number().int().min(1).max(52).optional(),
    /** The first billing date. Default today. */
    startDate: isoDate.optional(),
    /** The last date it may bill on. */
    endDate: isoDate.nullable().optional(),
    dueDays: z.number().int().min(0).max(365).optional(),
    /** Email each invoice as soon as it's made. Default true. */
    autoSend: z.boolean().optional(),
    notes: z.string().trim().min(1).max(5000).nullable().optional(),
  })
  .strict();
export type RecurringInvoiceInput = z.input<typeof subscriptionSchema>;

const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** The date of period `k` (0 = the start date). Month ends stay month ends: 31 Jan, 28 Feb, 31 Mar. */
export function periodDate(start: string, unit: BillingUnit, every: number, k: number): string {
  if (unit === 'week') return addDays(start, 7 * every * k);
  const [y = 0, m = 1, d = 1] = start.split('-').map(Number);
  const months = m - 1 + (unit === 'year' ? 12 : 1) * every * k;
  const year = y + Math.floor(months / 12);
  const month = (months % 12) + 1;
  const day = Math.min(d, daysInMonth(year, month));
  return `${String(year)}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export const MONTHS_PER: Record<BillingUnit, number> = { week: 12 / 52, month: 1, year: 12 };

function describe(amountCents: number, currency: string, unit: BillingUnit, every: number) {
  return `${formatMoney(amountCents, currency)} every ${every === 1 ? unit : `${String(every)} ${unit}s`}`;
}

function fromRow(ctx: Ctx, r: Row): RecurringInvoice {
  const lines = JSON.parse(r.lines) as z.output<typeof linesInput>;
  let amountCents = 0;
  try {
    amountCents = totalsOf(
      buildLines(ctx, lines, r.currency, { contactId: r.contact_id }),
    ).totalCents;
  } catch {
    // A product on it was deleted or changed currency; billing will say so.
  }
  return {
    id: r.id,
    name: r.name,
    status: r.status,
    contactId: r.contact_id,
    dealId: r.deal_id,
    currency: r.currency,
    lines,
    unit: r.unit,
    every: r.every,
    startDate: r.anchor_date,
    nextDate: r.next_date,
    endDate: r.end_date,
    dueDays: r.due_days,
    autoSend: r.auto_send === 1,
    notes: r.notes,
    amountCents,
    monthlyCents: Math.round(amountCents / (MONTHS_PER[r.unit] * r.every)),
    description: describe(amountCents, r.currency, r.unit, r.every),
    cancelledAt: r.cancelled_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function getRecurringInvoice(ctx: Ctx, id: string): RecurringInvoice {
  const row = ctx.db.prepare('SELECT * FROM recurring_invoices WHERE id = ?').get(id) as
    Row | undefined;
  if (row === undefined) throw notFound('Subscription', id);
  return fromRow(ctx, row);
}

export function listRecurringInvoices(
  ctx: Ctx,
  options: { status?: RecurringStatus; contactId?: string } = {},
): RecurringInvoice[] {
  return (
    ctx.db
      .prepare(
        `SELECT * FROM recurring_invoices WHERE (? IS NULL OR status = ?) AND (? IS NULL OR contact_id = ?)
         ORDER BY created_at, id`,
      )
      .all(
        options.status ?? null,
        options.status ?? null,
        options.contactId ?? null,
        options.contactId ?? null,
      ) as Row[]
  ).map((r) => fromRow(ctx, r));
}

/** The next period on or after `from`, before or on the end date (else null). */
function nextFrom(
  r: Pick<Row, 'anchor_date' | 'unit' | 'every' | 'end_date'>,
  k: number,
  from: string,
): { k: number; date: string | null } {
  let date = periodDate(r.anchor_date, r.unit, r.every, k);
  while (date < from) {
    k++;
    date = periodDate(r.anchor_date, r.unit, r.every, k);
  }
  return { k, date: r.end_date !== null && date > r.end_date ? null : date };
}

export function createRecurringInvoice(ctx: Ctx, input: RecurringInvoiceInput): RecurringInvoice {
  const v = parseInput(subscriptionSchema, input, 'subscription');
  const contact = getContact(ctx, v.contactId);
  const deal = v.dealId == null ? null : getDeal(ctx, v.dealId);
  const currency = v.currency ?? deal?.currency ?? defaultCurrency(ctx);
  const totals = totalsOf(buildLines(ctx, v.lines, currency, { contactId: contact.id }));
  if (totals.totalCents <= 0)
    throw new SamError('VALIDATION', 'A subscription needs something to pay');
  const today = businessToday(ctx);
  const start = v.startDate ?? today;
  if (start < today) throw new SamError('VALIDATION', 'The start date is in the past');
  if (v.endDate != null && v.endDate < start) {
    throw new SamError('VALIDATION', 'The end date is before the start date');
  }
  const every = v.every ?? 1;
  const name =
    v.name ??
    (v.lines.length === 1 && v.lines[0]?.name !== undefined ? v.lines[0].name : 'Subscription');
  const id = ctx.newId();
  const now = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO recurring_invoices (id, name, status, contact_id, deal_id, currency, lines, unit, every,
           anchor_date, next_period, next_date, end_date, due_days, auto_send, notes, created_at, updated_at)
         VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        name,
        contact.id,
        deal?.id ?? null,
        currency,
        JSON.stringify(v.lines),
        v.unit,
        every,
        start,
        start,
        v.endDate ?? null,
        v.dueDays ?? 7,
        v.autoSend === false ? 0 : 1,
        v.notes ?? null,
        now,
        now,
      );
    recordEvent(ctx, {
      type: 'subscription.created',
      contactId: contact.id,
      source: 'system',
      properties: {
        subscriptionId: id,
        name,
        amount: totals.totalCents / 100,
        currency,
        every: `${String(every)} ${v.unit}`,
      },
    });
  })();
  return getRecurringInvoice(ctx, id);
}

const changeSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    lines: linesInput.optional(),
    endDate: isoDate.nullable().optional(),
    dueDays: z.number().int().min(0).max(365).optional(),
    autoSend: z.boolean().optional(),
    notes: z.string().trim().min(1).max(5000).nullable().optional(),
  })
  .strict();

/** Changes what future invoices hold; invoices already made stay as they are. */
export function updateRecurringInvoice(
  ctx: Ctx,
  id: string,
  patch: z.input<typeof changeSchema>,
): RecurringInvoice {
  const v = parseInput(changeSchema, patch, 'subscription');
  const sub = getRecurringInvoice(ctx, id);
  if (sub.status === 'cancelled' || sub.status === 'ended') {
    throw new SamError(
      'CONFLICT',
      `This subscription has ${sub.status === 'ended' ? 'ended' : 'been cancelled'}`,
    );
  }
  if (
    v.lines !== undefined &&
    totalsOf(buildLines(ctx, v.lines, sub.currency, { contactId: sub.contactId })).totalCents <= 0
  ) {
    throw new SamError('VALIDATION', 'A subscription needs something to pay');
  }
  const endDate = v.endDate === undefined ? sub.endDate : v.endDate;
  if (endDate !== null && endDate < sub.startDate) {
    throw new SamError('VALIDATION', 'The end date is before the start date');
  }
  const row = ctx.db.prepare('SELECT * FROM recurring_invoices WHERE id = ?').get(id) as Row;
  const next =
    sub.status === 'active' ? nextFrom({ ...row, end_date: endDate }, row.next_period, '') : null;
  ctx.db
    .prepare(
      `UPDATE recurring_invoices SET name = ?, lines = ?, end_date = ?, due_days = ?, auto_send = ?, notes = ?,
         next_date = ?, status = ?, updated_at = ? WHERE id = ?`,
    )
    .run(
      v.name ?? sub.name,
      v.lines === undefined ? row.lines : JSON.stringify(v.lines),
      endDate,
      v.dueDays ?? sub.dueDays,
      v.autoSend === undefined ? row.auto_send : v.autoSend ? 1 : 0,
      v.notes === undefined ? sub.notes : v.notes,
      sub.status === 'active' ? (next?.date ?? null) : row.next_date,
      sub.status === 'active' && next?.date === null ? 'ended' : sub.status,
      timestamp(ctx),
      id,
    );
  return getRecurringInvoice(ctx, id);
}

/** Stops billing for now; resuming skips the periods missed while paused. */
export function pauseRecurringInvoice(ctx: Ctx, id: string): RecurringInvoice {
  const sub = getRecurringInvoice(ctx, id);
  if (sub.status !== 'active' && sub.status !== 'paused') {
    throw new SamError('CONFLICT', `Only an active subscription can be paused`);
  }
  ctx.db
    .prepare("UPDATE recurring_invoices SET status = 'paused', updated_at = ? WHERE id = ?")
    .run(timestamp(ctx), id);
  return getRecurringInvoice(ctx, id);
}

export function resumeRecurringInvoice(ctx: Ctx, id: string): RecurringInvoice {
  const sub = getRecurringInvoice(ctx, id);
  if (sub.status !== 'paused' && sub.status !== 'active') {
    throw new SamError('CONFLICT', `Only a paused subscription can be resumed`);
  }
  const row = ctx.db.prepare('SELECT * FROM recurring_invoices WHERE id = ?').get(id) as Row;
  const next = nextFrom(row, row.next_period, businessToday(ctx));
  ctx.db
    .prepare(
      'UPDATE recurring_invoices SET status = ?, next_period = ?, next_date = ?, updated_at = ? WHERE id = ?',
    )
    .run(next.date === null ? 'ended' : 'active', next.k, next.date, timestamp(ctx), id);
  return getRecurringInvoice(ctx, id);
}

export function cancelRecurringInvoice(ctx: Ctx, id: string): RecurringInvoice {
  const sub = getRecurringInvoice(ctx, id);
  if (sub.status === 'cancelled' || sub.status === 'ended') return sub;
  const now = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        "UPDATE recurring_invoices SET status = 'cancelled', next_date = NULL, cancelled_at = ?, updated_at = ? WHERE id = ?",
      )
      .run(now, now, id);
    recordEvent(ctx, {
      type: 'subscription.cancelled',
      contactId: sub.contactId,
      source: 'system',
      properties: { subscriptionId: sub.id, name: sub.name },
    });
  })();
  return getRecurringInvoice(ctx, id);
}

export interface BillingRun {
  /** Invoices made in this run. */
  billed: Invoice[];
  /** Invoices made but not emailed, and subscriptions that could not bill (now paused). */
  problems: { subscriptionId: string; message: string }[];
}

const MAX_CATCH_UP = 12;

/**
 * Makes the invoices that are due (run it daily, or on start-up). Each period is billed
 * once, even if this runs twice. A subscription that can't bill (say a product on it was
 * deleted) is paused, and a task asks the owner to fix it.
 */
export async function billRecurringInvoices(
  ctx: Ctx,
  transport: EmailTransport | null,
): Promise<BillingRun> {
  const today = businessToday(ctx);
  const run: BillingRun = { billed: [], problems: [] };
  const due = ctx.db
    .prepare(
      "SELECT id FROM recurring_invoices WHERE status = 'active' AND next_date IS NOT NULL AND next_date <= ? ORDER BY next_date, id",
    )
    .all(today) as { id: string }[];
  for (const { id } of due) {
    for (let n = 0; n < MAX_CATCH_UP; n++) {
      const row = ctx.db.prepare('SELECT * FROM recurring_invoices WHERE id = ?').get(id) as Row;
      if (row.status !== 'active' || row.next_date === null || row.next_date > today) break;
      const period = row.next_date;
      let invoice: Invoice;
      try {
        invoice = ctx.db.transaction(() => {
          const draft = createInvoice(ctx, {
            contactId: row.contact_id,
            dealId: row.deal_id,
            currency: row.currency,
            dueDays: row.due_days,
            notes: row.notes ?? `${row.name}, period from ${formatDate(period)}.`,
            lines: JSON.parse(row.lines) as z.input<typeof linesInput>,
          });
          ctx.db
            .prepare('UPDATE invoices SET subscription_id = ?, period = ? WHERE id = ?')
            .run(row.id, period, draft.id);
          const issued = issueInvoice(ctx, draft.id);
          const next = nextFrom(row, row.next_period + 1, '');
          ctx.db
            .prepare(
              'UPDATE recurring_invoices SET next_period = ?, next_date = ?, status = ?, updated_at = ? WHERE id = ?',
            )
            .run(
              next.k,
              next.date,
              next.date === null ? 'ended' : 'active',
              timestamp(ctx),
              row.id,
            );
          recordEvent(ctx, {
            type: 'subscription.billed',
            contactId: row.contact_id,
            source: 'system',
            properties: {
              subscriptionId: row.id,
              name: row.name,
              invoiceId: issued.id,
              number: invoiceLabel(issued),
              period,
            },
          });
          return issued;
        })();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.db.transaction(() => {
          ctx.db
            .prepare("UPDATE recurring_invoices SET status = 'paused', updated_at = ? WHERE id = ?")
            .run(timestamp(ctx), row.id);
          createTask(ctx, {
            title: `Fix the subscription “${row.name}”: it could not bill`,
            details: message,
            contactId: row.contact_id,
            priority: 'high',
            dueAt: ctx.now().toISOString(),
          });
        })();
        run.problems.push({ subscriptionId: row.id, message });
        break;
      }
      run.billed.push(invoice);
      if (row.auto_send === 1 && transport !== null) {
        try {
          await sendInvoice(ctx, transport, invoice.id);
        } catch (error) {
          run.problems.push({
            subscriptionId: row.id,
            message: `${invoiceLabel(invoice)} was made but not emailed: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
    }
  }
  return run;
}

/** Monthly recurring revenue from active subscriptions, per currency. */
export function recurringRevenue(
  ctx: Ctx,
): { currency: string; monthlyCents: number; count: number }[] {
  const by = new Map<string, { monthlyCents: number; count: number }>();
  for (const s of listRecurringInvoices(ctx, { status: 'active' })) {
    const t = by.get(s.currency) ?? { monthlyCents: 0, count: 0 };
    t.monthlyCents += s.monthlyCents;
    t.count++;
    by.set(s.currency, t);
  }
  return [...by]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, t]) => ({ currency, ...t }));
}
