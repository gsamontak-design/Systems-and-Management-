import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { readMeta, writeMeta } from '../util/meta.js';
import { listBills } from './bills.js';
import { toHomeCents } from './currency.js';
import { addDays, businessToday } from './documents.js';
import { invoiceLabel, listInvoices } from './invoices.js';
import { defaultCurrency, toCents } from './money.js';
import { listPurchaseOrders } from './purchaseOrders.js';
import { listRecurringInvoices, periodDate } from './recurring.js';

/**
 * Money in the bank over the next 13 weeks: today's balance, plus open and repeating invoices on
 * the day customers are likely to pay (by how late each one paid before), less bills and
 * purchase orders. A guess to plan with, not the books.
 */
const WEEKS = 13;
const KEY = 'cash_flow';

const setupSchema = z
  .object({
    balance: z.number().min(-1e10).max(1e10),
    /** Warn when the balance would go below this. */
    limit: z.number().min(-1e10).max(1e10).default(0),
  })
  .strict();
interface Setup {
  balanceCents: number;
  limitCents: number;
  /** The day the balance was written down. */
  on: string;
}

export function saveCashFlow(ctx: Ctx, input: z.input<typeof setupSchema>): CashFlow {
  const v = parseInput(setupSchema, input, 'bank balance');
  writeMeta(ctx, KEY, {
    balanceCents: toCents(v.balance),
    limitCents: toCents(v.limit),
    on: businessToday(ctx),
  } satisfies Setup);
  return cashFlow(ctx);
}

export interface CashLine {
  on: string;
  label: string;
  /** Money out is below zero. */
  cents: number;
  /** A page of SAM. */
  path: string;
}
export interface CashFlow {
  currency: string;
  setup: Setup | null;
  /** Days customers pay after the due date, on average. */
  usualLateDays: number;
  weeks: { from: string; to: string; inCents: number; outCents: number; balanceCents: number; lines: CashLine[] }[]; // prettier-ignore
  lowest: { from: string; balanceCents: number } | null;
  belowLimit: boolean;
  /** Open invoices that would lift the lowest week when paid now, the biggest first. */
  wouldHelp: CashLine[];
}

/** Days late for each customer, and for all of them, from invoices paid in the last two years. */
function lateness(ctx: Ctx): { all: number; by: Map<string, number> } {
  const rows = ctx.db
    .prepare(
      `SELECT contact_id AS id, avg(max(0, julianday(substr(paid_at, 1, 10)) - julianday(due_date))) AS late,
         count(*) AS n
       FROM invoices WHERE status = 'paid' AND paid_at IS NOT NULL AND due_date IS NOT NULL
         AND paid_at > ? GROUP BY contact_id`,
    )
    .all(addDays(businessToday(ctx), -730)) as { id: string | null; late: number; n: number }[];
  const paid = rows.reduce((sum, r) => sum + r.n, 0);
  return {
    all: paid === 0 ? 0 : Math.round(rows.reduce((sum, r) => sum + r.late * r.n, 0) / paid),
    by: new Map(rows.flatMap((r) => (r.id === null ? [] : [[r.id, Math.round(r.late)] as const]))),
  };
}

export function cashFlow(ctx: Ctx): CashFlow {
  const today = businessToday(ctx);
  const last = addDays(today, WEEKS * 7 - 1);
  const setup = readMeta(ctx, KEY) as Setup | null;
  const late = lateness(ctx);
  const home = (cents: number, from: string) => toHomeCents(ctx, cents, from);
  const lines: CashLine[] = [];
  const add = (on: string, label: string, cents: number, path: string) => {
    // What should have come or gone already is counted from today on.
    const day = on < today ? today : on;
    if (day <= last && cents !== 0) lines.push({ on: day, label, cents, path });
  };
  const said = new Map(
    ctx.db
      .prepare(
        "SELECT contact_id, max(due_on) FROM promises WHERE by = 'them' AND what = 'pay' AND status = 'open' AND due_on >= ? GROUP BY contact_id",
      )
      .raw()
      .all(today) as [string, string][],
  );
  const payDay = (due: string, contactId: string | null) =>
    addDays(due, late.by.get(contactId ?? '') ?? late.all);

  const open = listInvoices(ctx, { status: 'open' });
  for (const i of open) {
    // The day they said they would pay, else when they usually do.
    const day = said.get(i.contactId ?? '') ?? payDay(i.dueDate ?? today, i.contactId);
    // Later than usual already: hope for next week, not for today.
    add(
      day < today ? addDays(today, 7) : day,
      invoiceLabel(i),
      home(i.balanceCents, i.currency) ?? 0,
      `money/${i.id}`,
    );
  }
  for (const r of listRecurringInvoices(ctx, { status: 'active' })) {
    const start = r.nextDate;
    if (start === null) continue;
    for (let k = 0; ; k++) {
      const bills = periodDate(start, r.unit, r.every, k);
      if (bills > last || (r.endDate !== null && bills > r.endDate)) break;
      const day = payDay(addDays(bills, r.dueDays), r.contactId);
      add(day, r.name, home(r.amountCents, r.currency) ?? 0, 'repeat');
    }
  }
  const billed = new Set<string | null>();
  for (const b of listBills(ctx)) {
    billed.add(b.purchaseOrderId);
    for (let k = 0; ; k++) {
      const day = b.repeats === null ? b.dueOn : periodDate(b.dueOn, b.repeats, 1, k);
      if (day > last) break;
      add(day, b.payee, -(home(b.amountCents, b.currency) ?? 0), 'bills');
      if (b.repeats === null) break;
    }
  }
  const paid = new Set(listBills(ctx, { paid: true }).map((b) => b.purchaseOrderId));
  for (const o of listPurchaseOrders(ctx)) {
    if (
      (o.status !== 'ordered' && o.status !== 'part_received') ||
      billed.has(o.id) ||
      paid.has(o.id)
    )
      continue;
    const cents = -(home(o.totalCents, o.currency) ?? 0);
    add(o.expectedOn ?? addDays(today, 14), `PO-${String(o.number)} ${o.supplierName}`, cents, `purchase-orders/${o.id}`); // prettier-ignore
  }

  let balance = setup?.balanceCents ?? 0;
  const weeks = Array.from({ length: WEEKS }, (_, i) => {
    const from = addDays(today, i * 7);
    const to = addDays(from, 6);
    const mine = lines
      .filter((l) => l.on >= from && l.on <= to)
      .sort((a, b) => a.on.localeCompare(b.on));
    const sum = (sign: 1 | -1) =>
      mine.reduce((n, l) => n + (Math.sign(l.cents) === sign ? l.cents : 0), 0);
    balance += sum(1) + sum(-1);
    return { from, to, inCents: sum(1), outCents: -sum(-1), balanceCents: balance, lines: mine };
  });
  const lowest = weeks.reduce((a, b) => (b.balanceCents < a.balanceCents ? b : a));
  return {
    currency: defaultCurrency(ctx),
    setup,
    usualLateDays: late.all,
    weeks,
    lowest: setup === null ? null : { from: lowest.from, balanceCents: lowest.balanceCents },
    belowLimit: setup !== null && lowest.balanceCents < setup.limitCents,
    wouldHelp: open
      .map((i) => ({
        on: payDay(i.dueDate ?? today, i.contactId),
        label: invoiceLabel(i),
        cents: home(i.balanceCents, i.currency) ?? 0,
        path: `money/${i.id}`,
      }))
      .filter((l) => l.on > lowest.to || l.on < today)
      .sort((a, b) => b.cents - a.cents)
      .slice(0, 5),
  };
}
