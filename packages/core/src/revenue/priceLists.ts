import { z } from 'zod';
import { memberPriceList } from './prepaid.js';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { convertCents } from './currency.js';
import { currencyInput, defaultCurrency, moneyInput, toCents } from './money.js';
import { getProduct, type Product } from './products.js';

/**
 * Price lists: other prices for some products, for the companies that have the list. A price
 * can start from a quantity ("10 or more: 8.00 each"). A product that isn't on the list, or a
 * quantity below its first price, keeps the product's usual price.
 */
const listSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    /** The home currency when left out. */
    currency: currencyInput.optional(),
    prices: z
      .array(
        z
          .object({
            productId: z.string().min(1),
            /** The price counts from this many up. Default 0: any quantity. */
            minQuantity: z.number().min(0).max(1_000_000).default(0),
            unitPrice: moneyInput,
          })
          .strict(),
      )
      .max(5000),
  })
  .strict();
export type PriceListInput = z.input<typeof listSchema>;

export interface PriceList {
  id: string;
  name: string;
  currency: string;
  prices: { productId: string; minQuantity: number; unitPriceCents: number }[];
  /** How many companies have it. */
  companies: number;
}

interface Row {
  id: string;
  name: string;
  currency: string;
  companies: number;
}

function read(ctx: Ctx, id: string | null): PriceList[] {
  const rows = ctx.db
    .prepare(
      `SELECT l.id, l.name, l.currency, (SELECT count(*) FROM companies c
           WHERE c.price_list_id = l.id AND c.archived_at IS NULL) AS companies
       FROM price_lists l WHERE ? IS NULL OR l.id = ? ORDER BY l.name`,
    )
    .all(id, id) as Row[];
  const prices = ctx.db.prepare(
    `SELECT x.product_id AS productId, x.min_quantity AS minQuantity, x.unit_price_cents AS unitPriceCents
     FROM price_list_prices x JOIN products p ON p.id = x.product_id
     WHERE x.list_id = ? ORDER BY p.name, p.id, x.min_quantity`,
  );
  return rows.map((r) => ({ ...r, prices: prices.all(r.id) as PriceList['prices'] }));
}

export const listPriceLists = (ctx: Ctx): PriceList[] => read(ctx, null);

export function getPriceList(ctx: Ctx, id: string): PriceList {
  const [list] = read(ctx, id);
  if (list === undefined) throw notFound('Price list', id);
  return list;
}

/** Makes a price list, or replaces the one with this id. Documents already made keep their prices. */
export function savePriceList(ctx: Ctx, input: PriceListInput, id?: string): PriceList {
  const v = parseInput(listSchema, input, 'price list');
  const current = id === undefined ? null : getPriceList(ctx, id);
  const twin = ctx.db
    .prepare('SELECT 1 FROM price_lists WHERE name = ? AND id IS NOT ?')
    .get(v.name, current?.id ?? null);
  if (twin !== undefined) {
    throw new SamError('CONFLICT', `There is already a price list called "${v.name}"`);
  }
  const seen = new Set<string>();
  const prices = v.prices.map((p) => {
    const product = getProduct(ctx, p.productId);
    const key = `${product.id} ${String(p.minQuantity)}`;
    if (seen.has(key)) {
      throw new SamError(
        'VALIDATION',
        `${product.name} has two prices from the same quantity (${String(p.minQuantity)})`,
      );
    }
    seen.add(key);
    return { ...p, productId: product.id };
  });
  const at = timestamp(ctx);
  const key = current?.id ?? ctx.newId();
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO price_lists (id, name, currency, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, currency = excluded.currency,
           updated_at = excluded.updated_at`,
      )
      .run(key, v.name, v.currency ?? current?.currency ?? defaultCurrency(ctx), at, at);
    ctx.db.prepare('DELETE FROM price_list_prices WHERE list_id = ?').run(key);
    const add = ctx.db.prepare('INSERT INTO price_list_prices VALUES (?, ?, ?, ?)');
    for (const p of prices) add.run(key, p.productId, p.minQuantity, toCents(p.unitPrice));
  })();
  return getPriceList(ctx, key);
}

/** Companies that had it go back to the usual prices. */
export function deletePriceList(ctx: Ctx, id: string): void {
  ctx.db.prepare('DELETE FROM price_lists WHERE id = ?').run(getPriceList(ctx, id).id);
}

/** Who a document is for: the company named, or else the company the person works at. */
export interface Customer {
  companyId?: string | null | undefined;
  contactId?: string | null | undefined;
}

/**
 * The price of one unit of a product for this customer, in `currency`; null when there is no
 * exchange rate to get there.
 */
export function customerPrice(
  ctx: Ctx,
  product: Product,
  quantity: number,
  currency: string,
  customer: Customer,
): { unitPriceCents: number | null; priceList: string | null; pricedIn: string } {
  const own = ctx.db
    .prepare(
      `SELECT l.name, l.currency, x.unit_price_cents AS cents
       FROM price_lists l JOIN price_list_prices x ON x.list_id = l.id
       WHERE l.id = coalesce(?, (SELECT price_list_id FROM companies
           WHERE id = coalesce(?, (SELECT company_id FROM contacts WHERE id = ?))))
         AND x.product_id = ? AND x.min_quantity <= ?
       ORDER BY x.min_quantity DESC LIMIT 1`,
    )
    .get(
      customer.contactId == null ? null : memberPriceList(ctx, customer.contactId),
      customer.companyId ?? null,
      customer.contactId ?? null,
      product.id,
      quantity,
    ) as { name: string; currency: string; cents: number } | undefined;
  return own === undefined
    ? {
        unitPriceCents: convertCents(ctx, product.unitPriceCents, product.currency, currency),
        priceList: null,
        pricedIn: product.currency,
      }
    : {
        unitPriceCents: convertCents(ctx, own.cents, own.currency, currency),
        priceList: own.name,
        pricedIn: own.currency,
      };
}

const priceForSchema = z
  .object({
    productId: z.string().min(1),
    quantity: z.number().positive().max(1_000_000),
    /** The home currency when left out. */
    currency: currencyInput.optional(),
    companyId: z.string().nullish(),
    contactId: z.string().nullish(),
  })
  .strict();

/** What a quote or invoice line would cost, for showing it before saving. */
export function priceFor(ctx: Ctx, input: z.input<typeof priceForSchema>) {
  const v = parseInput(priceForSchema, input, 'price check');
  const currency = v.currency ?? defaultCurrency(ctx);
  return customerPrice(ctx, getProduct(ctx, v.productId), v.quantity, currency, v);
}
