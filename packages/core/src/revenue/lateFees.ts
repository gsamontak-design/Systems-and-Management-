import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { timestamp } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { convertCents } from './currency.js';
import { businessToday, formatDate } from './documents.js';
import { feePeriods } from './feePeriods.js';
import {
  eventProps,
  getInvoice,
  insertInvoice,
  invoiceLabel,
  listInvoices,
  updateInvoice,
  type Invoice,
  type InvoiceStatus,
} from './invoices.js';
import { typedLine, type NewLine } from './lines.js';
import {
  currencyInput,
  defaultCurrency,
  formatMoney,
  moneyInput,
  percentInput,
  toBasisPoints,
  toCents,
} from './money.js';

/**
 * Late fees by rule, off until the business turns them on. Each overdue period adds one fee to a
 * draft invoice for the same customer. Nothing is sent by itself: the draft can be changed,
 * emptied or deleted, and a fee that was taken away doesn't come back.
 */
export interface LateFeeRule {
  on: boolean;
  kind: 'percent' | 'fixed';
  /** Of what is still owed. */
  percent: number;
  amount: number;
  /** For a fixed amount; other currencies are converted. */
  currency: string;
  graceDays: number;
  /** Charge again after this many days; null charges once. */
  everyDays: number | null;
  /** The day it was turned on. Periods from before that are never charged. */
  since: string | null;
}

const KEY = 'late_fee_rule';
const ruleSchema = z
  .object({
    on: z.boolean(),
    kind: z.enum(['percent', 'fixed']),
    percent: percentInput.default(0),
    amount: moneyInput.default(0),
    currency: currencyInput.optional(),
    graceDays: z.number().int().min(0).max(365).default(0),
    everyDays: z.number().int().min(7, 'must be at least 7').max(365).nullable().default(null),
  })
  .strict()
  .refine((r) => !r.on || (r.kind === 'percent' ? r.percent : r.amount) > 0, 'say how much to add');

export function getLateFeeRule(ctx: Ctx): LateFeeRule {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row === undefined
    ? {
        on: false,
        kind: 'percent',
        percent: 0,
        amount: 0,
        currency: defaultCurrency(ctx),
        graceDays: 7,
        everyDays: 30,
        since: null,
      }
    : (JSON.parse(row.value) as LateFeeRule);
}

export function saveLateFeeRule(ctx: Ctx, input: z.input<typeof ruleSchema>): LateFeeRule {
  const v = parseInput(ruleSchema, input, 'late fee rule');
  const before = getLateFeeRule(ctx);
  const rule: LateFeeRule = {
    ...v,
    currency: v.currency ?? before.currency,
    since: !v.on ? null : before.on ? before.since : businessToday(ctx),
  };
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(rule));
  return rule;
}

const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

/** Puts a fee on the customer's late fee draft, or starts one. */
function addToDraft(ctx: Ctx, inv: Invoice, line: NewLine): string {
  const open = ctx.db
    .prepare(
      `SELECT d.id FROM invoices d JOIN late_fees f ON f.charge_invoice_id = d.id
       WHERE d.status = 'draft' AND d.contact_id IS ? AND d.company_id IS ? AND d.currency = ?
       ORDER BY d.number DESC LIMIT 1`,
    )
    .get(inv.contactId, inv.companyId, inv.currency) as { id: string } | undefined;
  if (open !== undefined) {
    const lines = [...getInvoice(ctx, open.id).lines, line].map(typedLine);
    return updateInvoice(ctx, open.id, { lines }).id;
  }
  return insertInvoice(ctx, {
    quoteId: null,
    dealId: inv.dealId,
    contactId: inv.contactId,
    companyId: inv.companyId,
    currency: inv.currency,
    dueDays: inv.dueDays,
    notes: null,
    lines: [line],
  }).id;
}

/** Adds the late fees that are due and weren't added yet. Returns how many. Run it hourly. */
export function chargeLateFees(ctx: Ctx): number {
  const rule = getLateFeeRule(ctx);
  if (!rule.on || rule.since === null) return 0;
  const today = businessToday(ctx);
  const daysOn = daysBetween(rule.since, today);
  const isFee = ctx.db.prepare('SELECT 1 FROM late_fees WHERE charge_invoice_id = ?');
  const has = ctx.db.prepare('SELECT 1 FROM late_fees WHERE invoice_id = ? AND period = ?');
  let added = 0;
  for (const inv of listInvoices(ctx, { status: 'open', overdue: true })) {
    if (inv.dueDate === null || isFee.get(inv.id) !== undefined) continue; // No fee on a fee.
    const cents =
      rule.kind === 'percent'
        ? Math.round((inv.balanceCents * toBasisPoints(rule.percent)) / 10_000)
        : convertCents(ctx, toCents(rule.amount), rule.currency, inv.currency);
    if (cents === null || cents <= 0) continue;
    const late = daysBetween(inv.dueDate, today);
    for (const period of feePeriods(late, rule.graceDays, rule.everyDays, daysOn)) {
      if (has.get(inv.id, period) !== undefined) continue;
      ctx.db.transaction(() => {
        const charge = addToDraft(ctx, inv, {
          productId: null,
          name: `Late fee for ${invoiceLabel(inv)}`,
          description:
            `Due ${formatDate(inv.dueDate ?? '')}, not paid by ${formatDate(today)}.` +
            (rule.kind === 'percent'
              ? ` ${String(rule.percent)}% of ${formatMoney(inv.balanceCents, inv.currency)}.`
              : ''),
          quantity: 1,
          unitPriceCents: cents,
          discountBp: 0,
          taxRateBp: 0,
          netCents: cents,
          taxCents: 0,
        });
        ctx.db
          .prepare(
            `INSERT INTO late_fees (id, invoice_id, period, charge_invoice_id, amount_cents, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(ctx.newId(), inv.id, period, charge, cents, timestamp(ctx));
        if (inv.contactId !== null) {
          recordEvent(ctx, {
            type: 'invoice.late_fee',
            contactId: inv.contactId,
            source: 'system',
            properties: { ...eventProps(inv), fee: cents / 100 },
          });
        }
      })();
      added += 1;
    }
  }
  return added;
}

export interface LateFee {
  id: string;
  amountCents: number;
  addedAt: string;
  /** Where the fee is charged; null when that draft was deleted. */
  charge: { id: string; number: number; status: InvoiceStatus } | null;
}

/** The fees added because this invoice was late. */
export function listLateFees(ctx: Ctx, invoiceId: string): LateFee[] {
  return (
    ctx.db
      .prepare(
        `SELECT f.id, f.amount_cents, f.created_at, i.id AS charge_id, i.number, i.status
         FROM late_fees f LEFT JOIN invoices i ON i.id = f.charge_invoice_id
         WHERE f.invoice_id = ? ORDER BY f.period`,
      )
      .all(invoiceId) as {
      id: string;
      amount_cents: number;
      created_at: string;
      charge_id: string | null;
      number: number | null;
      status: InvoiceStatus | null;
    }[]
  ).map((r) => ({
    id: r.id,
    amountCents: r.amount_cents,
    addedAt: r.created_at,
    charge:
      r.charge_id === null
        ? null
        : { id: r.charge_id, number: r.number ?? 0, status: r.status ?? 'draft' },
  }));
}
