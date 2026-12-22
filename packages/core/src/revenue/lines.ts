import { z } from 'zod';
import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { escapeHtml } from '../channels/templates.js';
import {
  formatMoney,
  lineTotals,
  moneyInput,
  percentInput,
  toBasisPoints,
  toCents,
} from './money.js';
import { getProduct } from './products.js';
import { customerPrice, type Customer } from './priceLists.js';

/** One line on a quote or invoice. */
export interface LineItem {
  id: string;
  productId: string | null;
  name: string;
  description: string | null;
  quantity: number;
  unitPriceCents: number;
  discountBp: number;
  taxRateBp: number;
  /** After discount, before tax. */
  netCents: number;
  taxCents: number;
  /** Quotes only (see choices.ts): the customer picks whether to take this line. */
  optional?: true;
  /** Whether an optional line counts in the total now. */
  picked?: boolean;
  /** Optional lines with the same name here are packages: exactly one of them is taken. */
  choice?: string | null;
}

export interface Totals {
  /** Before discounts. */
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
}

export const lineInput = z
  .object({
    /** Fills in the name, price and tax from the product; anything given here wins. */
    productId: z.string().min(1).optional(),
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().min(1).max(2000).nullable().optional(),
    quantity: z
      .number()
      .positive()
      .max(1_000_000)
      .refine((n) => Math.abs(Math.round(n * 1000) - n * 1000) < 1e-6, 'at most 3 decimal places'),
    unitPrice: moneyInput.optional(),
    discountPercent: percentInput.optional(),
    taxPercent: percentInput.optional(),
  })
  .strict();
export type LineInput = z.input<typeof lineInput>;
export const linesInput = z.array(lineInput).min(1).max(200);
/** A quote's line may also be left to the customer to pick. */
export const quoteLinesInput = z
  .array(
    lineInput.extend({
      optional: z.boolean().optional(),
      picked: z.boolean().optional(),
      choice: z.string().trim().min(1).max(100).nullable().optional(),
    }),
  )
  .min(1)
  .max(200);

export type NewLine = Omit<LineItem, 'id'>;

/**
 * Works out each line, checking products exist. The customer's price list decides a product's
 * price, unless a price is typed. A price in another currency is converted at today's exchange
 * rate; without a rate it can't be used.
 */
export function buildLines(
  ctx: Ctx,
  inputs: z.output<typeof quoteLinesInput>,
  currency: string,
  customer: Customer,
): NewLine[] {
  return inputs.map((l, i) => {
    const product = l.productId === undefined ? null : getProduct(ctx, l.productId);
    const price =
      product === null ? null : customerPrice(ctx, product, l.quantity, currency, customer);
    if (product !== null && price?.unitPriceCents === null && l.unitPrice === undefined) {
      throw new SamError(
        'VALIDATION',
        `Line ${String(i + 1)}: ${product.name} is priced in ${price.pricedIn}, not ${currency}. ` +
          'Add an exchange rate in Settings > Currencies, or type the price',
      );
    }
    const name = l.name ?? product?.name;
    const unitPriceCents =
      l.unitPrice === undefined ? (price?.unitPriceCents ?? undefined) : toCents(l.unitPrice);
    if (name === undefined || unitPriceCents === undefined) {
      throw new SamError(
        'VALIDATION',
        `Line ${String(i + 1)}: give a product, or a name and price`,
      );
    }
    const discountBp = toBasisPoints(l.discountPercent ?? 0);
    const taxRateBp =
      l.taxPercent === undefined ? (product?.taxRateBp ?? 0) : toBasisPoints(l.taxPercent);
    return {
      productId: product?.id ?? null,
      name,
      description: l.description === undefined ? (product?.description ?? null) : l.description,
      quantity: l.quantity,
      unitPriceCents,
      discountBp,
      taxRateBp,
      ...lineTotals(l.quantity, unitPriceCents, discountBp, taxRateBp),
      ...(l.optional === true || (l.choice ?? null) !== null
        ? { optional: true as const, picked: l.picked === true, choice: l.choice ?? null }
        : {}),
    };
  });
}

/** Adds up the lines; optional ones that aren't picked don't count. */
export function totalsOf(lines: NewLine[]): Totals {
  let subtotal = 0;
  let net = 0;
  let tax = 0;
  for (const l of lines) {
    if (l.picked === false) continue;
    subtotal += Math.round(l.quantity * l.unitPriceCents);
    net += l.netCents;
    tax += l.taxCents;
  }
  return {
    subtotalCents: subtotal,
    discountCents: subtotal - net,
    taxCents: tax,
    totalCents: net + tax,
  };
}

interface LineRow {
  id: string;
  product_id: string | null;
  name: string;
  description: string | null;
  quantity: number;
  unit_price_cents: number;
  discount_bp: number;
  tax_rate_bp: number;
  net_cents: number;
  tax_cents: number;
  optional: number;
  picked: number;
  choice_group: string | null;
}

/** Replaces the lines of a quote or invoice. */
export function saveLines(
  ctx: Ctx,
  owner: { quoteId: string } | { invoiceId: string },
  lines: NewLine[],
): void {
  const quoteId = 'quoteId' in owner ? owner.quoteId : null;
  const invoiceId = 'invoiceId' in owner ? owner.invoiceId : null;
  ctx.db
    .prepare('DELETE FROM line_items WHERE quote_id IS ? AND invoice_id IS ?')
    .run(quoteId, invoiceId);
  const insert = ctx.db.prepare(
    `INSERT INTO line_items (id, quote_id, invoice_id, position, product_id, name, description, quantity,
       unit_price_cents, discount_bp, tax_rate_bp, net_cents, tax_cents, optional, picked, choice_group)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  lines.forEach((l, i) => {
    insert.run(
      ctx.newId(),
      quoteId,
      invoiceId,
      i,
      l.productId,
      l.name,
      l.description,
      l.quantity,
      l.unitPriceCents,
      l.discountBp,
      l.taxRateBp,
      l.netCents,
      l.taxCents,
      l.optional === true ? 1 : 0,
      l.picked === false ? 0 : 1,
      l.choice ?? null,
    );
  });
}

export function loadLines(
  ctx: Ctx,
  owner: { quoteId: string } | { invoiceId: string },
): LineItem[] {
  const [column, id] =
    'quoteId' in owner ? ['quote_id', owner.quoteId] : ['invoice_id', owner.invoiceId];
  return (
    ctx.db
      .prepare(`SELECT * FROM line_items WHERE ${column} = ? ORDER BY position`)
      .all(id) as LineRow[]
  ).map((r) => ({
    id: r.id,
    productId: r.product_id,
    name: r.name,
    description: r.description,
    quantity: r.quantity,
    unitPriceCents: r.unit_price_cents,
    discountBp: r.discount_bp,
    taxRateBp: r.tax_rate_bp,
    netCents: r.net_cents,
    taxCents: r.tax_cents,
    ...(r.optional === 1
      ? { optional: true as const, picked: r.picked === 1, choice: r.choice_group }
      : {}),
  }));
}

/** A saved line as it would be typed again, at the same price. */
export const typedLine = (l: NewLine): z.output<typeof quoteLinesInput>[number] => ({
  ...(l.productId === null ? {} : { productId: l.productId }),
  name: l.name,
  description: l.description,
  quantity: l.quantity,
  unitPrice: l.unitPriceCents / 100,
  discountPercent: l.discountBp / 100,
  taxPercent: l.taxRateBp / 100,
  ...(l.optional === true
    ? { optional: true, picked: l.picked === true, choice: l.choice ?? null }
    : {}),
});

const percent = (bp: number) => `${String(bp / 100)}%`;

/** Over the optional lines that are not in the total. */
export const EXTRAS = 'You can also choose (not in the total, tax included):';
/** "2 x Gift wrap", or "Gold (Package)" when it is one of a choice. */
export const extraName = (l: NewLine) =>
  `${l.quantity === 1 ? '' : `${String(l.quantity)} x `}${l.name}${l.choice == null ? '' : ` (${l.choice})`}`;

/** The lines and totals as plain text and as an HTML table for email. */
export function linesForEmail(
  all: LineItem[],
  totals: Totals,
  currency: string,
): { text: string; html: string } {
  const lines = all.filter((l) => l.picked !== false);
  const extras = all.filter((l) => l.picked === false);
  const money = (c: number) => formatMoney(c, currency);
  const text = [
    ...lines.map((l) => {
      const extra = [
        ...(l.discountBp > 0 ? [`less ${percent(l.discountBp)}`] : []),
        ...(l.taxRateBp > 0 ? [`+ ${percent(l.taxRateBp)} tax`] : []),
      ];
      return `- ${l.name}: ${String(l.quantity)} x ${money(l.unitPriceCents)}${extra.length === 0 ? '' : ` (${extra.join(', ')})`} = ${money(l.netCents)}`;
    }),
    '',
    `Subtotal: ${money(totals.subtotalCents)}`,
    ...(totals.discountCents > 0 ? [`Discount: -${money(totals.discountCents)}`] : []),
    ...(totals.taxCents > 0 ? [`Tax: ${money(totals.taxCents)}`] : []),
    `Total: ${money(totals.totalCents)}`,
    ...(extras.length === 0
      ? []
      : ['', EXTRAS, ...extras.map((l) => `- ${extraName(l)}: ${money(l.netCents + l.taxCents)}`)]),
  ].join('\n');
  const td = 'style="padding:6px 8px;border-bottom:1px solid #eee"';
  const num = 'style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right"';
  const rows = lines
    .map(
      (l) =>
        `<tr><td ${td}>${escapeHtml(l.name)}${l.description === null ? '' : `<br><span style="color:#666;font-size:13px">${escapeHtml(l.description)}</span>`}</td>` +
        `<td ${num}>${String(l.quantity)}</td><td ${num}>${escapeHtml(money(l.unitPriceCents))}</td>` +
        `<td ${num}>${l.discountBp > 0 ? escapeHtml(percent(l.discountBp)) : ''}</td>` +
        `<td ${num}>${l.taxRateBp > 0 ? escapeHtml(percent(l.taxRateBp)) : ''}</td>` +
        `<td ${num}>${escapeHtml(money(l.netCents))}</td></tr>`,
    )
    .join('');
  const sum = (label: string, cents: number, bold = false) =>
    `<tr><td colspan="5" ${num}>${bold ? '<strong>' : ''}${label}${bold ? '</strong>' : ''}</td><td ${num}>${bold ? '<strong>' : ''}${escapeHtml(money(cents))}${bold ? '</strong>' : ''}</td></tr>`;
  const html =
    `<table style="border-collapse:collapse;width:100%;font-size:14px">` +
    `<tr><th align="left" ${td}>Item</th><th ${num}>Qty</th><th ${num}>Price</th><th ${num}>Discount</th><th ${num}>Tax</th><th ${num}>Amount</th></tr>` +
    rows +
    sum('Subtotal', totals.subtotalCents) +
    (totals.discountCents > 0 ? sum('Discount', -totals.discountCents) : '') +
    (totals.taxCents > 0 ? sum('Tax', totals.taxCents) : '') +
    sum('Total', totals.totalCents, true) +
    `</table>` +
    (extras.length === 0
      ? ''
      : `<p style="margin-bottom:4px">${EXTRAS}</p><ul style="margin-top:0">` +
        extras
          .map(
            (l) => `<li>${escapeHtml(`${extraName(l)}: ${money(l.netCents + l.taxCents)}`)}</li>`,
          )
          .join('') +
        '</ul>');
  return { text, html };
}
