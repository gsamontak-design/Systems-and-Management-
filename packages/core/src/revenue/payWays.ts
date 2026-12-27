import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { readMeta, writeMeta } from '../util/meta.js';
import { moneyInput } from './money.js';

/**
 * How invoices can be paid on Stripe's page, besides by card: from a bank account, in parts with
 * Klarna, and with a tip. Until this is saved, Stripe shows what is switched on in its dashboard.
 */
export interface PayWays {
  bank: boolean;
  later: boolean;
  /** Paying in parts is offered from this amount. */
  laterFrom: number;
  /** Percentages offered as a tip; none switches tips off. */
  tips: number[];
}
const KEY = 'invoice_pay_ways';
const schema = z
  .object({
    bank: z.boolean(),
    later: z.boolean(),
    laterFrom: moneyInput,
    tips: z.array(z.number().min(1).max(100)).max(3),
  })
  .strict();

export const getPayWays = (ctx: Ctx): PayWays | null => readMeta(ctx, KEY) as PayWays | null;
export function savePayWays(ctx: Ctx, input: PayWays): PayWays {
  const v = parseInput(schema, input, 'ways to pay');
  writeMeta(ctx, KEY, v);
  return v;
}

/** Bank payments by currency: the US, the euro area and the UK. */
const BANK: Record<string, string> = {
  USD: 'us_bank_account',
  EUR: 'sepa_debit',
  GBP: 'bacs_debit',
};
export const bankWayFor = (currency: string): string | null => BANK[currency] ?? null;

/** Stripe's names for the ways an amount can be paid; null leaves it to Stripe's dashboard. */
export function payTypes(ways: PayWays | null, cents: number, currency: string): string[] | null {
  if (ways === null) return null;
  const bank = ways.bank ? bankWayFor(currency) : null;
  return [
    'card',
    ...(bank === null ? [] : [bank]),
    ...(ways.later && cents >= ways.laterFrom * 100 ? ['klarna'] : []),
  ];
}
