import { z } from 'zod';
import { SamError } from '../errors.js';
import { getCompany } from '../crm/companies.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { getProject } from '../crm/projects.js';
import { given, notFound, parseInput } from '../crm/validation.js';
import { businessToday, formatDate } from './documents.js';
import { createInvoice, type Invoice } from './invoices.js';
import { currencyInput, defaultCurrency, moneyInput, toCents } from './money.js';
import { getSupplier } from './suppliers.js';

/** What the business spent, on what and for whom. Billable expenses go on one invoice, once. */
export interface Expense {
  id: string;
  amountCents: number;
  currency: string;
  spentOn: string;
  category: string;
  supplierId: string | null;
  supplierName: string | null;
  projectId: string | null;
  projectName: string | null;
  companyId: string | null;
  companyName: string | null;
  /** The visit it was for. */
  jobId: string | null;
  note: string | null;
  billable: boolean;
  invoiceId: string | null;
  invoiceNumber: number | null;
  /** What came with the photo or PDF it was read from (see receipts.ts). */
  receiptName: string | null;
  shop: string | null;
  taxCents: number | null;
  /** The journey it pays for, when it is a mileage claim (see mileage.ts). */
  mileage: {
    distance: number;
    unit: 'mile' | 'km';
    rate: number;
    from: string;
    to: string;
    by: string | null;
  } | null;
  createdAt: string;
  updatedAt: string;
}

interface ExpenseRow {
  id: string;
  amount_cents: number;
  currency: string;
  spent_on: string;
  category: string;
  supplier_id: string | null;
  supplier_name: string | null;
  project_id: string | null;
  project_name: string | null;
  company_id: string | null;
  company_name: string | null;
  job_id: string | null;
  note: string | null;
  billable: number;
  live_invoice_id: string | null;
  invoice_number: number | null;
  receipt_name: string | null;
  shop: string | null;
  tax_cents: number | null;
  distance_tenths: number | null;
  unit: 'mile' | 'km';
  rate_thousandths: number;
  from_place: string;
  to_place: string;
  claimed_by: string | null;
  created_at: string;
  updated_at: string;
}

const fromRow = (r: ExpenseRow): Expense => ({
  id: r.id,
  amountCents: r.amount_cents,
  currency: r.currency,
  spentOn: r.spent_on,
  category: r.category,
  supplierId: r.supplier_id,
  supplierName: r.supplier_name,
  projectId: r.project_id,
  projectName: r.project_name,
  companyId: r.company_id,
  companyName: r.company_name,
  jobId: r.job_id,
  note: r.note,
  billable: r.billable === 1,
  invoiceId: r.live_invoice_id,
  invoiceNumber: r.invoice_number,
  receiptName: r.receipt_name,
  shop: r.shop,
  taxCents: r.tax_cents,
  mileage:
    r.distance_tenths === null
      ? null
      : {
          distance: r.distance_tenths / 10,
          unit: r.unit,
          rate: r.rate_thousandths / 1000,
          from: r.from_place,
          to: r.to_place,
          by: r.claimed_by,
        },
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const SELECT = `SELECT e.*, s.name AS supplier_name, p.name AS project_name, co.name AS company_name,
    i.id AS live_invoice_id, i.number AS invoice_number,
    r.name AS receipt_name, r.shop, r.tax_cents,
    m.distance_tenths, m.unit, m.rate_thousandths, m.from_place, m.to_place, m.user_name AS claimed_by
  FROM expenses e LEFT JOIN suppliers s ON s.id = e.supplier_id
  LEFT JOIN projects p ON p.id = e.project_id LEFT JOIN companies co ON co.id = e.company_id
  LEFT JOIN invoices i ON i.id = e.invoice_id AND i.status <> 'void'
  LEFT JOIN expense_receipts r ON r.expense_id = e.id
  LEFT JOIN mileage_claims m ON m.expense_id = e.id`;

const date = z.iso.date();
const updateSchema = z
  .object({
    amount: moneyInput.refine((n) => n > 0, 'must be more than zero'),
    currency: currencyInput,
    spentOn: date,
    category: z.string().trim().min(1).max(100),
    supplierId: z.string().min(1).nullable(),
    projectId: z.string().min(1).nullable(),
    companyId: z.string().min(1).nullable(),
    jobId: z.string().min(1).nullable(),
    note: z.string().trim().max(2000).nullable(),
    billable: z.boolean(),
  })
  .partial()
  .strict();
const createSchema = updateSchema.required({ amount: true, category: true });
export type UpdateExpenseInput = z.input<typeof updateSchema>;
export type CreateExpenseInput = z.input<typeof createSchema>;

export function getExpense(ctx: Ctx, id: string): Expense {
  const row = ctx.db.prepare(`${SELECT} WHERE e.id = ?`).get(id) as ExpenseRow | undefined;
  if (row === undefined) throw notFound('Expense', id);
  return fromRow(row);
}

function checkLinks(ctx: Ctx, v: UpdateExpenseInput): void {
  if (v.supplierId != null) getSupplier(ctx, v.supplierId);
  if (v.projectId != null) getProject(ctx, v.projectId);
  if (v.companyId != null) getCompany(ctx, v.companyId);
  // Asked here, not through fieldJobs.ts: that file would load this one before it is ready.
  if (
    v.jobId != null &&
    ctx.db.prepare('SELECT 1 FROM field_jobs WHERE id = ?').get(v.jobId) === undefined
  ) {
    throw notFound('visit', v.jobId);
  }
}

export function createExpense(ctx: Ctx, input: CreateExpenseInput): Expense {
  const v = parseInput(createSchema, input, 'expense');
  checkLinks(ctx, v);
  // With only a project given, the expense is for its company too.
  const companyId =
    v.companyId ?? (v.projectId == null ? null : getProject(ctx, v.projectId).companyId);
  const id = ctx.newId();
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO expenses (id, amount_cents, currency, spent_on, category, supplier_id, project_id,
         company_id, job_id, note, billable, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      toCents(v.amount),
      v.currency ?? defaultCurrency(ctx),
      v.spentOn ?? businessToday(ctx),
      v.category,
      v.supplierId ?? null,
      v.projectId ?? null,
      companyId,
      v.jobId ?? null,
      v.note ?? null,
      v.billable === true ? 1 : 0,
      at,
      at,
    );
  return getExpense(ctx, id);
}

function notBilled(ctx: Ctx, id: string): Expense {
  const e = getExpense(ctx, id);
  if (e.invoiceId !== null) {
    throw new SamError('CONFLICT', 'This expense is already on an invoice, so it can not change');
  }
  return e;
}

export function updateExpense(ctx: Ctx, id: string, patch: UpdateExpenseInput): Expense {
  const { amount, ...fields } = parseInput(updateSchema, patch, 'expense change');
  const e = notBilled(ctx, id);
  checkLinks(ctx, fields);
  const next = { ...e, ...given(fields) };
  const cents = amount === undefined ? e.amountCents : toCents(amount);
  if (e.mileage !== null && (cents !== e.amountCents || next.currency !== e.currency)) {
    throw new SamError('CONFLICT', 'The amount comes from the distance. Correct the distance.');
  }
  ctx.db
    .prepare(
      `UPDATE expenses SET amount_cents = ?, currency = ?, spent_on = ?, category = ?, supplier_id = ?,
         project_id = ?, company_id = ?, job_id = ?, note = ?, billable = ?, updated_at = ? WHERE id = ?`,
    )
    .run(
      cents,
      next.currency,
      next.spentOn,
      next.category,
      next.supplierId,
      next.projectId,
      next.companyId,
      next.jobId,
      next.note,
      next.billable ? 1 : 0,
      timestamp(ctx),
      id,
    );
  return getExpense(ctx, id);
}

export function deleteExpense(ctx: Ctx, id: string): void {
  notBilled(ctx, id);
  ctx.db.prepare('DELETE FROM expenses WHERE id = ?').run(id);
}

const filterSchema = z
  .object({
    projectId: z.string().min(1).optional(),
    companyId: z.string().min(1).optional(),
    supplierId: z.string().min(1).optional(),
    from: date.optional(),
    to: date.optional(),
  })
  .strict();
export type ExpenseFilter = z.input<typeof filterSchema>;

const WHERE = `WHERE (@projectId IS NULL OR e.project_id = @projectId)
  AND (@companyId IS NULL OR e.company_id = @companyId)
  AND (@supplierId IS NULL OR e.supplier_id = @supplierId)
  AND (@from IS NULL OR e.spent_on >= @from) AND (@to IS NULL OR e.spent_on <= @to)`;
const NO_FILTER = { projectId: null, companyId: null, supplierId: null, from: null, to: null };

/** Expenses, newest first (at most 1000). */
export function listExpenses(ctx: Ctx, filter: ExpenseFilter = {}): Expense[] {
  const f = given(parseInput(filterSchema, filter, 'expense filter'));
  return (
    ctx.db
      .prepare(`${SELECT} ${WHERE} ORDER BY e.spent_on DESC, e.id DESC LIMIT 1000`)
      .all({ ...NO_FILTER, ...f }) as ExpenseRow[]
  ).map(fromRow);
}

export interface ExpenseTotals {
  /** Newest month first; one row for each currency. */
  byMonth: { month: string; currency: string; totalCents: number; billableCents: number }[];
  byProject: {
    projectId: string;
    projectName: string;
    currency: string;
    totalCents: number;
    billableCents: number;
  }[];
}

export function expenseTotals(ctx: Ctx, filter: ExpenseFilter = {}): ExpenseTotals {
  const f = { ...NO_FILTER, ...given(parseInput(filterSchema, filter, 'expense filter')) };
  const sums = `e.currency, sum(e.amount_cents) AS totalCents,
    sum(CASE WHEN e.billable = 1 THEN e.amount_cents ELSE 0 END) AS billableCents`;
  return {
    byMonth: ctx.db
      .prepare(
        `SELECT substr(e.spent_on, 1, 7) AS month, ${sums} FROM expenses e ${WHERE}
         GROUP BY 1, e.currency ORDER BY 1 DESC, e.currency`,
      )
      .all(f) as ExpenseTotals['byMonth'],
    byProject: ctx.db
      .prepare(
        `SELECT p.id AS projectId, p.name AS projectName, ${sums}
         FROM expenses e JOIN projects p ON p.id = e.project_id ${WHERE}
         GROUP BY p.id, e.currency ORDER BY p.name COLLATE NOCASE, p.id, e.currency`,
      )
      .all(f) as ExpenseTotals['byProject'],
  };
}

const idsSchema = z.array(z.string().min(1)).min(1).max(200);

/**
 * Puts billable expenses of one customer on a new draft invoice, one line each, and marks
 * them as billed, all at once. An expense already on an invoice is refused, so nothing is
 * billed twice; deleting the draft (or voiding the invoice) makes them billable again.
 */
export function billExpenses(ctx: Ctx, ids: string[]): Invoice {
  const chosen = [...new Set(parseInput(idsSchema, ids, 'expenses to bill'))];
  return ctx.db.transaction(() => {
    const expenses = chosen.map((id) => notBilled(ctx, id));
    if (expenses.some((e) => !e.billable)) {
      throw new SamError('VALIDATION', 'Only billable expenses can go on an invoice');
    }
    const customers = expenses.map((e) =>
      e.companyId !== null
        ? { companyId: e.companyId }
        : { contactId: e.projectId === null ? null : getProject(ctx, e.projectId).contactId },
    );
    const [customer] = customers;
    const [first] = expenses;
    /* v8 ignore next -- the list is never empty; this is for the compiler */
    if (customer === undefined || first === undefined) throw new SamError('VALIDATION', 'Empty');
    if ('contactId' in customer && customer.contactId === null) {
      throw new SamError('VALIDATION', 'Say which company the expense is for before billing it');
    }
    if (customers.some((c) => JSON.stringify(c) !== JSON.stringify(customer))) {
      throw new SamError('VALIDATION', 'Bill the expenses of one customer at a time');
    }
    if (expenses.some((e) => e.currency !== first.currency)) {
      throw new SamError('VALIDATION', 'Bill the expenses of one currency at a time');
    }
    const invoice = createInvoice(ctx, {
      ...customer,
      currency: first.currency,
      lines: expenses.map((e) => ({
        name: `${e.category} (${formatDate(e.spentOn)})`,
        ...(e.note === null || e.note === '' ? {} : { description: e.note }),
        quantity: 1,
        unitPrice: e.amountCents / 100,
      })),
    });
    const mark = ctx.db.prepare('UPDATE expenses SET invoice_id = ?, updated_at = ? WHERE id = ?');
    for (const e of expenses) mark.run(invoice.id, timestamp(ctx), e.id);
    return invoice;
  })();
}

/** What the public API's description is made from. */
export const expenseSchemas = { create: createSchema, update: updateSchema, list: filterSchema };
