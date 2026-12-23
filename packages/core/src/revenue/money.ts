import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { getSettings } from '../settings/settings.js';

/**
 * Money is stored as whole hundredths ("cents") of the currency, like deal amounts, so sums
 * never drift. Amounts typed by people are in normal units (12.5 = twelve fifty).
 */

/** An amount in normal units, at most 2 decimal places. */
export const moneyInput = z
  .number()
  .nonnegative()
  .max(1e11)
  .refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6, 'at most 2 decimal places');

/** A percentage such as 20 or 7.5, at most 2 decimal places. */
export const percentInput = z
  .number()
  .min(0)
  .max(100)
  .refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6, 'at most 2 decimal places');

export const currencyInput = z
  .string()
  .regex(/^[A-Za-z]{3}$/, 'must be a 3-letter currency code')
  .transform((c) => c.toUpperCase());

/** Quantities have at most 3 decimals; adding them must not drift. */
export const near = (n: number): number => Math.round(n * 1000) / 1000;

export const toCents = (amount: number): number => Math.round(amount * 100);
/** 20 (percent) becomes 2000 basis points. */
export const toBasisPoints = (percent: number): number => Math.round(percent * 100);

/** The business's currency, or US dollars until one is set. */
export const defaultCurrency = (ctx: Ctx): string => getSettings(ctx)?.defaultCurrency ?? 'USD';

/**
 * One line's totals: quantity times price, less the discount, then tax on what's left.
 * Each is rounded to the cent, the way invoices are usually printed.
 */
export function lineTotals(
  quantity: number,
  unitPriceCents: number,
  discountBp: number,
  taxRateBp: number,
): { netCents: number; taxCents: number } {
  const netCents = Math.round((quantity * unitPriceCents * (10_000 - discountBp)) / 10_000);
  return { netCents, taxCents: Math.round((netCents * taxRateBp) / 10_000) };
}

const SYMBOLS: Record<string, string> = {
  USD: '$',
  GBP: '£',
  EUR: '€',
  AUD: 'A$',
  CAD: 'C$',
  NZD: 'NZ$',
  INR: '₹',
  JPY: '¥',
};

/** "£1,234.50", or "1,234.50 SEK" for currencies without a well-known symbol. */
export function formatMoney(cents: number, currency: string): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const number = `${whole}.${String(abs % 100).padStart(2, '0')}`;
  const symbol = SYMBOLS[currency];
  return symbol === undefined ? `${sign}${number} ${currency}` : `${sign}${symbol}${number}`;
}
