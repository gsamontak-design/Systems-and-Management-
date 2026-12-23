import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { notFound } from '../crm/validation.js';
import { convertCents } from './currency.js';
import { near } from './money.js';
import { changeStock, getStock, insertMovement } from './stock.js';
import { getStockPlace, MAIN_PLACE, usablePlace, type StockPlace } from './stockPlaces.js';

/**
 * What an invoice does to stock and to product profit. Issuing it takes its counted products out
 * of stock; voiding or crediting it puts back only what it took itself, so an invoice issued
 * before SAM did this never changes anything.
 */

/** One product sold on an invoice. */
export interface Sold {
  productId: string;
  quantity: number;
  netCents: number;
}

/**
 * The products an invoice sells. An invoice for a payment stage has only an amount on it, so the
 * last stage counts for everything on the quote or order, and the earlier ones for nothing.
 */
export function soldOn(ctx: Ctx, invoiceId: string): Sold[] {
  const stage = ctx.db
    .prepare(
      `SELECT s.quote_id, s.order_id, NOT EXISTS (SELECT 1 FROM payment_stages x WHERE
           (x.quote_id = s.quote_id OR x.order_id = s.order_id) AND x.position > s.position) AS last
       FROM payment_stages s WHERE s.invoice_id = ?`,
    )
    .get(invoiceId) as
    { quote_id: string | null; order_id: string | null; last: number } | undefined;
  if (stage?.last === 0) return [];
  const [sql, id] =
    stage === undefined
      ? ['SELECT product_id, quantity, net_cents FROM line_items WHERE invoice_id = ?', invoiceId]
      : stage.quote_id !== null
        ? [
            'SELECT product_id, quantity, net_cents FROM line_items WHERE quote_id = ? AND picked = 1',
            stage.quote_id,
          ]
        : [
            `SELECT product_id, quantity,
               CAST(round(quantity * unit_price_cents * (10000 - discount_bp) / 10000.0) AS INTEGER) AS net_cents
             FROM sales_order_lines WHERE order_id = ?`,
            stage.order_id,
          ];
  const rows = ctx.db.prepare(sql).all(id) as {
    product_id: string | null;
    quantity: number;
    net_cents: number;
  }[];
  const byProduct = new Map<string, Sold>();
  for (const r of rows) {
    if (r.product_id === null) continue;
    const s = byProduct.get(r.product_id) ?? { productId: r.product_id, quantity: 0, netCents: 0 };
    s.quantity = near(s.quantity + r.quantity);
    s.netCents += r.net_cents;
    byProduct.set(r.product_id, s);
  }
  return [...byProduct.values()];
}

/** Stock is counted in whole items, so part of one takes the whole one. */
const whole = (quantity: number) => Math.ceil(near(quantity));

export interface StockShortage {
  productId: string;
  name: string;
  /** How many are in the place the invoice takes from. */
  onHand: number;
  needed: number;
  /** How many more there are in other places, when there are any. */
  elsewhere?: number;
}

/** The place an invoice takes its products from: the one chosen on it, or the first one. */
export function invoiceStockPlace(ctx: Ctx, invoiceId: string): StockPlace {
  const row = ctx.db
    .prepare('SELECT stock_place_id AS id FROM invoices WHERE id = ?')
    .get(invoiceId) as { id: string | null } | undefined;
  if (row === undefined) throw notFound('Invoice', invoiceId);
  return getStockPlace(ctx, row.id ?? MAIN_PLACE);
}

/** Chooses the place a draft will take its products from when it is issued. */
export function setInvoiceStockPlace(ctx: Ctx, invoiceId: string, placeId: string): StockPlace {
  const place = usablePlace(ctx, placeId);
  const status = ctx.db
    .prepare('SELECT status FROM invoices WHERE id = ?')
    .pluck()
    .get(invoiceId) as string | undefined;
  if (status === undefined) throw notFound('Invoice', invoiceId);
  if (status !== 'draft') {
    throw new SamError('CONFLICT', 'This invoice was issued, so its stock was already taken');
  }
  ctx.db.prepare('UPDATE invoices SET stock_place_id = ? WHERE id = ?').run(place.id, invoiceId);
  return place;
}

/** What a draft would take below zero when it is issued. A warning only; nothing is blocked. */
export function stockShortages(ctx: Ctx, invoiceId: string): StockShortage[] {
  const place = invoiceStockPlace(ctx, invoiceId).id;
  return soldOn(ctx, invoiceId).flatMap((s) => {
    const stock = getStock(ctx, s.productId);
    const needed = whole(s.quantity);
    const onHand = stock.places[place] ?? 0;
    const elsewhere = stock.onHand - onHand;
    return stock.tracked && onHand < needed
      ? [
          {
            productId: s.productId,
            name: stock.name,
            onHand,
            needed,
            ...(elsewhere > 0 ? { elsewhere } : {}),
          },
        ]
      : [];
  });
}

/** Takes what an invoice sells out of stock, and notes what it cost to buy. For issuing only. */
export function takeSold(ctx: Ctx, invoiceId: string, currency: string): void {
  const cost = ctx.db.prepare(
    'INSERT INTO invoice_costs (invoice_id, product_id, unit_cost_cents) VALUES (?, ?, ?)',
  );
  const placeId = invoiceStockPlace(ctx, invoiceId).id;
  for (const s of soldOn(ctx, invoiceId)) {
    if (getStock(ctx, s.productId).tracked) {
      changeStock(ctx, s.productId, () => {
        insertMovement(ctx, {
          productId: s.productId,
          quantity: -whole(s.quantity),
          reason: 'sold',
          invoiceId,
          placeId,
        });
      });
    }
    const cents = buyingCost(ctx, s.productId, currency);
    if (cents !== null) cost.run(invoiceId, s.productId, cents);
  }
}

/**
 * Puts back what an invoice took, where it took it from, except `kept` of each product that stays sold. It never puts
 * back more than the invoice took, and never takes more.
 */
export function returnSold(ctx: Ctx, invoiceId: string, kept = new Map<string, number>()): void {
  const taken = ctx.db
    .prepare(
      `SELECT product_id, place_id, -sum(quantity) AS out FROM stock_movements WHERE invoice_id = ?
       GROUP BY product_id, place_id HAVING sum(quantity) < 0`,
    )
    .all(invoiceId) as { product_id: string; place_id: string; out: number }[];
  for (const t of taken) {
    const back = t.out - Math.max(0, whole(kept.get(t.product_id) ?? 0));
    if (back <= 0) continue;
    changeStock(ctx, t.product_id, () => {
      insertMovement(ctx, {
        productId: t.product_id,
        quantity: back,
        reason: 'returned',
        invoiceId,
        placeId: t.place_id,
      });
    });
  }
}

/**
 * What one of a product costs to buy, in the given currency: the cost typed on the product, or
 * else the price on the newest purchase order that brought some in. Null when neither is known.
 */
export function buyingCost(ctx: Ctx, productId: string, currency: string): number | null {
  const row = ctx.db
    .prepare(
      `SELECT cents, currency FROM (
         SELECT cost_cents AS cents, currency, 0 AS rank, '' AS at FROM products
         WHERE id = @id AND cost_cents IS NOT NULL
         UNION ALL
         SELECT l.unit_cost_cents, o.currency, 1, o.updated_at FROM purchase_order_lines l
         JOIN purchase_orders o ON o.id = l.order_id WHERE l.product_id = @id AND l.received > 0
       ) ORDER BY rank, at DESC LIMIT 1`,
    )
    .get({ id: productId }) as { cents: number; currency: string } | undefined;
  return row === undefined ? null : convertCents(ctx, row.cents, row.currency, currency);
}
