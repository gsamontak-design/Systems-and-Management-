import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { getProduct } from './products.js';
import { MAIN_PLACE, usablePlace } from './stockPlaces.js';

/**
 * Stock on hand, for the products the business chooses to count. It is the sum of recorded
 * movements, each with a reason; nothing else changes it.
 */
export const STOCK_REASONS = ['sold', 'used', 'damaged', 'returned', 'counted'] as const;
export type StockReason = (typeof STOCK_REASONS)[number];

export interface ProductStock {
  productId: string;
  name: string;
  sku: string | null;
  tracked: boolean;
  onHand: number;
  /** Warn when there are this many left or fewer. */
  lowLevel: number | null;
  low: boolean;
  /** How many are in each place that has (or had) some, by place. */
  places: Record<string, number>;
}

export interface StockMovement {
  id: string;
  productId: string;
  /** Added (above zero) or taken away (below zero). */
  quantity: number;
  /** "received" comes from a purchase order; "moved" is half of a move between places. */
  reason: StockReason | 'received' | 'moved';
  /** The place it was added to or taken from. */
  placeId: string;
  placeName: string;
  note: string | null;
  orderId: string | null;
  orderNumber: number | null;
  /** The invoice that sold it or brought it back. */
  invoiceId: string | null;
  invoiceNumber: number | null;
  byName: string | null;
  createdAt: string;
}

interface StockRow {
  id: string;
  name: string;
  sku: string | null;
  stock_tracked: number;
  stock_low_level: number | null;
  on_hand: number;
  places: string;
}

const SELECT = `SELECT p.id, p.name, p.sku, p.stock_tracked, p.stock_low_level,
    (SELECT coalesce(sum(quantity), 0) FROM stock_movements WHERE product_id = p.id) AS on_hand,
    (SELECT json_group_object(place_id, n) FROM (SELECT place_id, sum(quantity) AS n
      FROM stock_movements WHERE product_id = p.id GROUP BY place_id)) AS places
  FROM products p`;

const fromRow = (r: StockRow): ProductStock => ({
  productId: r.id,
  name: r.name,
  sku: r.sku,
  tracked: r.stock_tracked === 1,
  onHand: r.on_hand,
  lowLevel: r.stock_low_level,
  low: r.stock_tracked === 1 && r.stock_low_level !== null && r.on_hand <= r.stock_low_level,
  places: JSON.parse(r.places) as Record<string, number>,
});

export function getStock(ctx: Ctx, productId: string): ProductStock {
  const product = getProduct(ctx, productId);
  return fromRow(ctx.db.prepare(`${SELECT} WHERE p.id = ?`).get(product.id) as StockRow);
}

/** The products whose stock is counted, the low ones first. */
export function listStock(ctx: Ctx): ProductStock[] {
  return (
    ctx.db
      .prepare(`${SELECT} WHERE p.stock_tracked = 1 ORDER BY p.name COLLATE NOCASE, p.id`)
      .all() as StockRow[]
  )
    .map(fromRow)
    .sort((a, b) => Number(b.low) - Number(a.low));
}

/** Runs a change to a product's stock, and tells the team if it has just become low. */
export function changeStock(ctx: Ctx, productId: string, change: () => void): ProductStock {
  return ctx.db.transaction(() => {
    const before = getStock(ctx, productId);
    change();
    const after = getStock(ctx, productId);
    if (after.low && !before.low) {
      recordEvent(ctx, {
        type: 'stock.low',
        // A product is about nobody in particular, like a webhook that was turned off.
        anonymousId: `product:${after.productId}`,
        source: 'system',
        properties: { productId: after.productId, name: after.name, onHand: after.onHand },
      });
    }
    return after;
  })();
}

const settingsSchema = z
  .object({
    tracked: z.boolean().optional(),
    lowLevel: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
  })
  .strict();

/** Starts or stops counting a product, and sets the level to warn at. Movements are kept. */
export function saveStockSettings(
  ctx: Ctx,
  productId: string,
  input: z.input<typeof settingsSchema>,
): ProductStock {
  const v = parseInput(settingsSchema, input, 'stock settings');
  const s = getStock(ctx, productId);
  return changeStock(ctx, s.productId, () => {
    ctx.db
      .prepare('UPDATE products SET stock_tracked = ?, stock_low_level = ? WHERE id = ?')
      .run(
        (v.tracked ?? s.tracked) ? 1 : 0,
        v.lowLevel === undefined ? s.lowLevel : v.lowLevel,
        s.productId,
      );
  });
}

const movementSchema = z
  .object({
    productId: z.string().min(1),
    reason: z.enum(STOCK_REASONS),
    /** How many; for "counted", how many are really there. */
    quantity: z.number().int().min(0).max(1_000_000_000),
    note: z.string().trim().min(1).max(500).nullable().optional(),
    /** Left out, it is the first place. */
    placeId: z.string().min(1).optional(),
  })
  .strict();
export type StockMovementInput = z.input<typeof movementSchema>;

/** Adds one movement. Everything that changes stock comes through here. */
export function insertMovement(
  ctx: Ctx,
  m: {
    productId: string;
    quantity: number;
    reason: StockMovement['reason'];
    note?: string | null;
    orderId?: string;
    invoiceId?: string;
    /** Left out, it is the first place. */
    placeId?: string;
  },
): void {
  ctx.db
    .prepare(
      `INSERT INTO stock_movements (id, product_id, place_id, quantity, reason, note, order_id, invoice_id, by_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ctx.newId(),
      m.productId,
      m.placeId ?? MAIN_PLACE,
      m.quantity,
      m.reason,
      m.note ?? null,
      m.orderId ?? null,
      m.invoiceId ?? null,
      ctx.actor?.name ?? null,
      timestamp(ctx),
    );
}

export function recordStockMovement(ctx: Ctx, input: StockMovementInput): ProductStock {
  const v = parseInput(movementSchema, input, 'stock change');
  const s = getStock(ctx, v.productId);
  if (!s.tracked) {
    throw new SamError('CONFLICT', `Stock isn't counted for ${s.name}. Turn that on first.`);
  }
  const place = usablePlace(ctx, v.placeId);
  const here = s.places[place.id] ?? 0;
  const quantity =
    v.reason === 'counted' ? v.quantity - here : v.reason === 'returned' ? v.quantity : -v.quantity;
  if (v.reason !== 'counted' && quantity === 0) {
    throw new SamError('VALIDATION', 'Say how many');
  }
  // Invoices may have sold more than was counted, so putting some back is always fine.
  if (quantity < 0 && here + quantity < 0) {
    // While everything is in one place, its name would only be puzzling.
    const single = Object.keys(s.places).every((id) => id === place.id);
    throw tooFew(s, single ? 'stock' : place.name, here);
  }
  if (quantity === 0) return s; // Counted, and it was right.
  return changeStock(ctx, s.productId, () => {
    insertMovement(ctx, {
      productId: s.productId,
      quantity,
      reason: v.reason,
      note: v.note ?? null,
      placeId: place.id,
    });
  });
}

function tooFew(s: ProductStock, where: string, here: number): SamError {
  return new SamError(
    'CONFLICT',
    `There are only ${String(Math.max(0, here))} of ${s.name} in ${where}`,
  );
}

const moveSchema = z
  .object({
    productId: z.string().min(1),
    fromId: z.string().min(1),
    toId: z.string().min(1),
    quantity: z.number().int().min(1, 'say how many').max(1_000_000_000),
    note: z.string().trim().min(1).max(500).nullable().optional(),
  })
  .strict();

/** Moves some of a product from one place to another. The total stays the same. */
export function moveStock(ctx: Ctx, input: z.input<typeof moveSchema>): ProductStock {
  const v = parseInput(moveSchema, input, 'stock move');
  const from = usablePlace(ctx, v.fromId);
  const to = usablePlace(ctx, v.toId);
  if (from.id === to.id) throw new SamError('VALIDATION', 'Choose two different places');
  return ctx.db.transaction(() => {
    const s = getStock(ctx, v.productId);
    if (!s.tracked) {
      throw new SamError('CONFLICT', `Stock isn't counted for ${s.name}. Turn that on first.`);
    }
    const here = s.places[from.id] ?? 0;
    if (here < v.quantity) throw tooFew(s, from.name, here);
    const half = { productId: s.productId, reason: 'moved' as const, note: v.note ?? null };
    insertMovement(ctx, { ...half, quantity: -v.quantity, placeId: from.id });
    insertMovement(ctx, { ...half, quantity: v.quantity, placeId: to.id });
    return getStock(ctx, s.productId);
  })();
}

/** What changed a product's stock, newest first (at most 200). */
export function stockMovements(ctx: Ctx, productId: string): StockMovement[] {
  const rows = ctx.db
    .prepare(
      `SELECT m.*, l.name AS place_name, o.number AS order_number, i.number AS invoice_number
       FROM stock_movements m JOIN stock_places l ON l.id = m.place_id
       LEFT JOIN purchase_orders o ON o.id = m.order_id LEFT JOIN invoices i ON i.id = m.invoice_id
       WHERE m.product_id = ? ORDER BY m.created_at DESC, m.id DESC LIMIT 200`,
    )
    .all(getProduct(ctx, productId).id) as {
    id: string;
    product_id: string;
    quantity: number;
    reason: StockMovement['reason'];
    place_id: string;
    place_name: string;
    note: string | null;
    order_id: string | null;
    order_number: number | null;
    invoice_id: string | null;
    invoice_number: number | null;
    by_name: string | null;
    created_at: string;
  }[];
  return rows.map((r) => ({
    id: r.id,
    productId: r.product_id,
    quantity: r.quantity,
    reason: r.reason,
    placeId: r.place_id,
    placeName: r.place_name,
    note: r.note,
    orderId: r.order_id,
    orderNumber: r.order_number,
    invoiceId: r.invoice_id,
    invoiceNumber: r.invoice_number,
    byName: r.by_name,
    createdAt: r.created_at,
  }));
}
