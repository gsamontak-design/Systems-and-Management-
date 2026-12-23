import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { createExpense, getExpense, type Expense } from './expenses.js';
import { moneyInput } from './money.js';

/**
 * Mileage: journeys claimed at a rate the business sets for itself. SAM knows no official
 * rates: it shows where and when the owner checked theirs, if they say so. Each claim keeps
 * the rate it was made with, so changing the rate changes no earlier claim.
 */
const KEY = 'mileage_rate';

const rateSchema = z
  .object({
    unit: z.enum(['mile', 'km']),
    /** For one mile or km, in the business's currency; up to three decimals, like 0.455. */
    rate: z
      .number()
      .positive()
      .max(100)
      .refine((n) => Math.abs(n * 1000 - Math.round(n * 1000)) < 1e-6, 'has too many decimals'),
    /** Where and when it was checked, in the owner's words. */
    checkedAt: z.string().trim().min(1).max(200).nullish(),
    checkedOn: z.iso.date().nullish(),
  })
  .strict()
  .refine((v) => (v.checkedAt == null) === (v.checkedOn == null), {
    error: 'say both where and when you checked the rate, or neither',
  });
export interface MileageRate {
  unit: 'mile' | 'km';
  rate: number;
  checkedAt: string | null;
  checkedOn: string | null;
}

export function getMileageRate(ctx: Ctx): MileageRate | null {
  const raw = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').pluck().get(KEY) as
    string | undefined;
  return raw === undefined ? null : (JSON.parse(raw) as MileageRate);
}

export function saveMileageRate(ctx: Ctx, input: z.input<typeof rateSchema>): MileageRate {
  const v = parseInput(rateSchema, input, 'mileage rate');
  const rate: MileageRate = {
    unit: v.unit,
    rate: v.rate,
    checkedAt: v.checkedAt ?? null,
    checkedOn: v.checkedOn ?? null,
  };
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(rate));
  return rate;
}

const distance = z
  .number()
  .positive()
  .max(10_000)
  .refine((n) => Math.abs(n * 10 - Math.round(n * 10)) < 1e-6, 'can have one decimal');
const claimSchema = z
  .object({
    from: z.string().trim().min(1).max(200),
    to: z.string().trim().min(1).max(200),
    /** The whole way, there and back when both were driven. */
    distance,
    spentOn: z.iso.date().optional(),
    projectId: z.string().min(1).nullish(),
    companyId: z.string().min(1).nullish(),
    note: z.string().trim().max(2000).nullish(),
    billable: z.boolean().optional(),
  })
  .strict();
export type MileageInput = z.input<typeof claimSchema>;

/** Tenths of a mile times thousandths of the currency, as whole cents. */
const centsFor = (tenths: number, thousandths: number) => Math.round((tenths * thousandths) / 100);

const amountOf = (tenths: number, thousandths: number): number => {
  const amount = centsFor(tenths, thousandths) / 100;
  if (!moneyInput.safeParse(amount).success || amount === 0) {
    throw new SamError('VALIDATION', 'That distance is too short or too long to claim');
  }
  return amount;
};

/** Claims a journey as an expense, at the rate set now. */
export function claimMileage(ctx: Ctx, input: MileageInput, by: string): Expense {
  const v = parseInput(claimSchema, input, 'journey');
  const rate = getMileageRate(ctx);
  if (rate === null) throw new SamError('CONFLICT', 'Set what you pay for each mile or km first');
  const tenths = Math.round(v.distance * 10);
  const thousandths = Math.round(rate.rate * 1000);
  return ctx.db.transaction(() => {
    const e = createExpense(ctx, {
      amount: amountOf(tenths, thousandths),
      category: 'Mileage',
      ...(v.spentOn === undefined ? {} : { spentOn: v.spentOn }),
      projectId: v.projectId ?? null,
      companyId: v.companyId ?? null,
      note: v.note ?? null,
      billable: v.billable ?? false,
    });
    ctx.db
      .prepare(
        `INSERT INTO mileage_claims (expense_id, distance_tenths, unit, rate_thousandths, from_place,
           to_place, user_name) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(e.id, tenths, rate.unit, thousandths, v.from, v.to, by);
    return getExpense(ctx, e.id);
  })();
}

/** Corrects the distance of a claim, at the rate it was made with. */
export function correctMileage(ctx: Ctx, expenseId: string, to: number): Expense {
  const tenths = Math.round(parseInput(distance, to, 'distance') * 10);
  const e = getExpense(ctx, expenseId);
  if (e.mileage === null) throw new SamError('CONFLICT', 'This expense is not a journey');
  if (e.invoiceId !== null) {
    throw new SamError('CONFLICT', 'This expense is already on an invoice, so it can not change');
  }
  const thousandths = Math.round(e.mileage.rate * 1000);
  amountOf(tenths, thousandths);
  ctx.db.transaction(() => {
    ctx.db
      .prepare('UPDATE mileage_claims SET distance_tenths = ? WHERE expense_id = ?')
      .run(tenths, expenseId);
    ctx.db
      .prepare('UPDATE expenses SET amount_cents = ?, updated_at = ? WHERE id = ?')
      .run(centsFor(tenths, thousandths), timestamp(ctx), expenseId);
  })();
  return getExpense(ctx, expenseId);
}
