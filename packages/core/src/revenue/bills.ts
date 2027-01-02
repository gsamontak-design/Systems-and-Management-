import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { given, notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { businessToday } from './documents.js';
import { createExpense } from './expenses.js';
import { currencyInput, defaultCurrency, moneyInput, toCents } from './money.js';
import { accountOf, assertSafeToPay, noteAccount, type PayeeAccount } from './payShield.js';
import { getPurchaseOrder } from './purchaseOrders.js';
import { periodDate } from './recurring.js';
import { getSupplier } from './suppliers.js';

/**
 * Bills the business has to pay, with the day they are due. A repeating one (rent, a loan) makes
 * the next when it is paid. Paying one writes down the expense, so nothing is typed twice.
 */
export interface Bill {
  id: string;
  supplierId: string | null;
  payee: string;
  amountCents: number;
  currency: string;
  dueOn: string;
  reference: string | null;
  category: string;
  note: string | null;
  repeats: 'week' | 'month' | 'year' | null;
  purchaseOrderId: string | null;
  purchaseOrderNumber: number | null;
  paidOn: string | null;
  expenseId: string | null;
  /** The bank account on the bill, to check before paying (payShield.ts). */
  payTo: string | null;
  /** Whether that account is the one known for this payee. */
  account: PayeeAccount | null;
  createdAt: string;
}

const text = (max: number) => z.string().trim().min(1).max(max);
const fields = {
  supplierId: z.string().min(1).nullish(),
  /** Who gets the money; the supplier's name when left out. */
  payee: text(200).optional(),
  amount: moneyInput,
  currency: currencyInput.optional(),
  dueOn: z.iso.date(),
  reference: text(200).nullish(),
  category: text(100).optional(),
  note: text(2000).nullish(),
  repeats: z.enum(['week', 'month', 'year']).nullish(),
  purchaseOrderId: z.string().min(1).nullish(),
  payTo: text(60).nullish(),
};
const createSchema = z.object(fields).strict();
const updateSchema = createSchema.partial();
export type BillInput = z.input<typeof createSchema>;

const SELECT = `SELECT b.id, b.supplier_id AS supplierId, b.payee, b.amount_cents AS amountCents,
    b.currency, b.due_on AS dueOn, b.reference, b.category, b.note, b.repeats,
    b.purchase_order_id AS purchaseOrderId, o.number AS purchaseOrderNumber, b.paid_on AS paidOn,
    b.expense_id AS expenseId, b.pay_to AS payTo, b.created_at AS createdAt
  FROM bills b LEFT JOIN purchase_orders o ON o.id = b.purchase_order_id`;

const withAccount = (ctx: Ctx, b: Omit<Bill, 'account'>): Bill => ({
  ...b,
  account: accountOf(ctx, b),
});

export function getBill(ctx: Ctx, id: string): Bill {
  const row = ctx.db.prepare(`${SELECT} WHERE b.id = ?`).get(id) as
    Omit<Bill, 'account'> | undefined;
  if (row === undefined) throw notFound('Bill', id);
  return withAccount(ctx, row);
}

/** Those still to pay, the soonest first; or the ones paid, the latest first. */
export const listBills = (ctx: Ctx, options: { paid?: boolean } = {}): Bill[] =>
  (
    ctx.db
      .prepare(
        options.paid === true
          ? `${SELECT} WHERE b.paid_on IS NOT NULL ORDER BY b.paid_on DESC, b.id LIMIT 200`
          : `${SELECT} WHERE b.paid_on IS NULL ORDER BY b.due_on, b.id`,
      )
      .all() as Omit<Bill, 'account'>[]
  ).map((b) => withAccount(ctx, b));

function payeeOf(ctx: Ctx, v: z.output<typeof updateSchema>, before?: Bill): string {
  if (v.payee !== undefined) return v.payee;
  if (v.supplierId != null) return getSupplier(ctx, v.supplierId).name;
  if (v.purchaseOrderId != null) return getPurchaseOrder(ctx, v.purchaseOrderId).supplierName;
  if (before !== undefined) return before.payee;
  throw new SamError('VALIDATION', 'Say who gets the money');
}

export function createBill(ctx: Ctx, input: BillInput): Bill {
  const v = parseInput(createSchema, input, 'bill');
  if (v.amount <= 0) throw new SamError('VALIDATION', 'A bill is for more than nothing');
  const id = ctx.newId();
  const order = v.purchaseOrderId == null ? null : getPurchaseOrder(ctx, v.purchaseOrderId);
  ctx.db
    .prepare(
      `INSERT INTO bills (id, supplier_id, payee, amount_cents, currency, due_on, reference,
         category, note, repeats, purchase_order_id, pay_to, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      v.supplierId ?? order?.supplierId ?? null,
      payeeOf(ctx, v),
      toCents(v.amount),
      v.currency ?? order?.currency ?? defaultCurrency(ctx),
      v.dueOn,
      v.reference ?? null,
      v.category ?? 'Bills',
      v.note ?? null,
      v.repeats ?? null,
      v.purchaseOrderId ?? null,
      v.payTo ?? null,
      timestamp(ctx),
    );
  noteAccount(ctx, getBill(ctx, id));
  return getBill(ctx, id);
}

function unpaid(ctx: Ctx, id: string): Bill {
  const bill = getBill(ctx, id);
  if (bill.paidOn !== null) throw new SamError('CONFLICT', 'This bill is paid already');
  return bill;
}

export function updateBill(ctx: Ctx, id: string, patch: Partial<BillInput>): Bill {
  const v = parseInput(updateSchema, patch, 'bill');
  const before = unpaid(ctx, id);
  const n = { ...before, ...given(v), payee: payeeOf(ctx, v, before) };
  ctx.db
    .prepare(
      `UPDATE bills SET supplier_id = ?, payee = ?, amount_cents = ?, currency = ?, due_on = ?,
         reference = ?, category = ?, note = ?, repeats = ?, purchase_order_id = ?,
         pay_to = ? WHERE id = ?`,
    )
    .run(
      n.supplierId,
      n.payee,
      v.amount === undefined ? before.amountCents : toCents(v.amount),
      n.currency,
      n.dueOn,
      n.reference,
      n.category,
      n.note,
      n.repeats,
      n.purchaseOrderId,
      n.payTo,
      id,
    );
  noteAccount(ctx, getBill(ctx, id));
  return getBill(ctx, id);
}

/** Marks it as paid, writes down the expense, and puts the next one of a repeating bill there. */
export function payBill(ctx: Ctx, id: string, paidOn?: string): { bill: Bill; next: Bill | null } {
  const bill = unpaid(ctx, id);
  assertSafeToPay(ctx, bill);
  const on = parseInput(z.iso.date().default(businessToday(ctx)), paidOn, 'day');
  // What a helper from outside did is a cost of that visit.
  const jobId = ctx.db
    .prepare('SELECT job_id FROM job_helpers WHERE bill_id = ?')
    .pluck()
    .get(id) as string | undefined;
  return ctx.db.transaction(() => {
    const expense = createExpense(ctx, {
      ...(jobId === undefined ? {} : { jobId }),
      amount: bill.amountCents / 100,
      currency: bill.currency,
      spentOn: on,
      category: bill.category,
      supplierId: bill.supplierId,
      note: [bill.payee, bill.reference, bill.note].filter((x) => x !== null).join(' · '),
    });
    ctx.db
      .prepare('UPDATE bills SET paid_on = ?, expense_id = ? WHERE id = ?')
      .run(on, expense.id, id);
    const next =
      bill.repeats === null
        ? null
        : createBill(ctx, {
            supplierId: bill.supplierId,
            payee: bill.payee,
            amount: bill.amountCents / 100,
            currency: bill.currency,
            dueOn: periodDate(bill.dueOn, bill.repeats, 1, 1),
            reference: bill.reference,
            category: bill.category,
            note: bill.note,
            repeats: bill.repeats,
            payTo: bill.payTo,
          });
    return { bill: getBill(ctx, id), next };
  })();
}

/** A paid bill stays, as part of the books. */
export function deleteBill(ctx: Ctx, id: string): void {
  unpaid(ctx, id);
  ctx.db.prepare('DELETE FROM bills WHERE id = ?').run(id);
}
