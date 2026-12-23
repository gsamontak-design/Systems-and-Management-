import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { currencyInput, defaultCurrency, moneyInput, toCents } from './money.js';
import { getProduct } from './products.js';
import { changeStock, getStock, insertMovement } from './stock.js';
import { MAIN_PLACE, usablePlace } from './stockPlaces.js';
import { getSupplier } from './suppliers.js';

/**
 * Purchase orders: what the business orders from a supplier. Receiving goods adds them to
 * stock (for products whose stock is counted), never more than was ordered.
 */
export const PURCHASE_ORDER_STATUSES = [
  'draft',
  'ordered',
  'part_received',
  'received',
  'cancelled',
] as const;
export type PurchaseOrderStatus = (typeof PURCHASE_ORDER_STATUSES)[number];

export interface PurchaseOrderLine {
  id: string;
  productId: string | null;
  name: string;
  quantity: number;
  received: number;
  unitCostCents: number;
}

export interface PurchaseOrder {
  id: string;
  number: number;
  supplierId: string;
  supplierName: string;
  status: PurchaseOrderStatus;
  currency: string;
  expectedOn: string | null;
  notes: string | null;
  /** Where its goods go into stock. */
  placeId: string;
  placeName: string;
  totalCents: number;
  lines: PurchaseOrderLine[];
  orderedAt: string | null;
  receivedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface OrderRow {
  id: string;
  number: number;
  supplier_id: string;
  supplier_name: string;
  status: PurchaseOrderStatus;
  currency: string;
  expected_on: string | null;
  notes: string | null;
  place_id: string | null;
  place_name: string;
  ordered_at: string | null;
  received_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

interface LineRow {
  id: string;
  product_id: string | null;
  name: string;
  quantity: number;
  received: number;
  unit_cost_cents: number;
}

const SELECT = `SELECT o.*, s.name AS supplier_name, p.name AS place_name FROM purchase_orders o
  JOIN suppliers s ON s.id = o.supplier_id
  JOIN stock_places p ON p.id = coalesce(o.place_id, '${MAIN_PLACE}')`;

function fromRow(ctx: Ctx, r: OrderRow): PurchaseOrder {
  const lines = (
    ctx.db
      .prepare('SELECT * FROM purchase_order_lines WHERE order_id = ? ORDER BY position')
      .all(r.id) as LineRow[]
  ).map((l) => ({
    id: l.id,
    productId: l.product_id,
    name: l.name,
    quantity: l.quantity,
    received: l.received,
    unitCostCents: l.unit_cost_cents,
  }));
  return {
    id: r.id,
    number: r.number,
    supplierId: r.supplier_id,
    supplierName: r.supplier_name,
    status: r.status,
    currency: r.currency,
    expectedOn: r.expected_on,
    notes: r.notes,
    placeId: r.place_id ?? MAIN_PLACE,
    placeName: r.place_name,
    totalCents: lines.reduce((n, l) => n + l.quantity * l.unitCostCents, 0),
    lines,
    orderedAt: r.ordered_at,
    receivedAt: r.received_at,
    cancelledAt: r.cancelled_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const lineSchema = z
  .object({
    productId: z.string().min(1).optional(),
    /** Left out, it is the product's name. */
    name: z.string().trim().min(1).max(200).optional(),
    quantity: z.number().int().min(1).max(1_000_000),
    unitCost: moneyInput,
  })
  .strict();
const updateSchema = z
  .object({
    supplierId: z.string().min(1),
    currency: currencyInput,
    expectedOn: z.iso.date().nullable(),
    notes: z.string().trim().max(5000).nullable(),
    placeId: z.string().min(1),
    lines: z.array(lineSchema).min(1).max(200),
  })
  .partial()
  .strict();
const createSchema = updateSchema.required({ supplierId: true, lines: true });
export type PurchaseOrderInput = z.input<typeof createSchema>;

export function getPurchaseOrder(ctx: Ctx, id: string): PurchaseOrder {
  const row = ctx.db.prepare(`${SELECT} WHERE o.id = ?`).get(id) as OrderRow | undefined;
  if (row === undefined) throw notFound('Purchase order', id);
  return fromRow(ctx, row);
}

/** Purchase orders, newest first (at most 500). */
export function listPurchaseOrders(
  ctx: Ctx,
  filter: { supplierId?: string } = {},
): PurchaseOrder[] {
  return (
    ctx.db
      .prepare(
        `${SELECT} WHERE @supplier IS NULL OR o.supplier_id = @supplier ORDER BY o.number DESC LIMIT 500`,
      )
      .all({ supplier: filter.supplierId ?? null }) as OrderRow[]
  ).map((r) => fromRow(ctx, r));
}

function usableSupplier(ctx: Ctx, id: string): string {
  const s = getSupplier(ctx, id);
  if (s.archivedAt !== null) {
    throw new SamError('CONFLICT', `${s.name} is archived. Bring it back to order from it.`);
  }
  return s.id;
}

function saveLines(ctx: Ctx, orderId: string, lines: z.output<typeof lineSchema>[]): void {
  ctx.db.prepare('DELETE FROM purchase_order_lines WHERE order_id = ?').run(orderId);
  const insert = ctx.db.prepare(
    `INSERT INTO purchase_order_lines (id, order_id, position, product_id, name, quantity, unit_cost_cents)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  lines.forEach((l, i) => {
    const product = l.productId === undefined ? null : getProduct(ctx, l.productId);
    const name = l.name ?? product?.name;
    if (name === undefined) {
      throw new SamError('VALIDATION', `Line ${String(i + 1)} needs a product or a name`);
    }
    insert.run(ctx.newId(), orderId, i, product?.id ?? null, name, l.quantity, toCents(l.unitCost));
  });
}

export function createPurchaseOrder(ctx: Ctx, input: PurchaseOrderInput): PurchaseOrder {
  const v = parseInput(createSchema, input, 'purchase order');
  const supplierId = usableSupplier(ctx, v.supplierId);
  const id = ctx.newId();
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO purchase_orders (id, number, supplier_id, status, currency, expected_on, notes, place_id, created_at, updated_at)
         VALUES (?, (SELECT coalesce(max(number), 0) + 1 FROM purchase_orders), ?, 'draft', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        supplierId,
        v.currency ?? defaultCurrency(ctx),
        v.expectedOn ?? null,
        v.notes ?? null,
        usablePlace(ctx, v.placeId).id,
        at,
        at,
      );
    saveLines(ctx, id, v.lines);
  })();
  return getPurchaseOrder(ctx, id);
}

const label = (o: PurchaseOrder) => `Purchase order ${String(o.number)}`;

function needDraft(ctx: Ctx, id: string): PurchaseOrder {
  const o = getPurchaseOrder(ctx, id);
  if (o.status !== 'draft') throw new SamError('CONFLICT', `${label(o)} was already ordered`);
  return o;
}

/** Changes a draft; `lines`, when given, replace all of them. */
export function updatePurchaseOrder(
  ctx: Ctx,
  id: string,
  patch: Partial<PurchaseOrderInput>,
): PurchaseOrder {
  const v = parseInput(updateSchema, patch, 'purchase order change');
  const o = needDraft(ctx, id);
  const supplierId = v.supplierId === undefined ? o.supplierId : usableSupplier(ctx, v.supplierId);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE purchase_orders SET supplier_id = ?, currency = ?, expected_on = ?, notes = ?, place_id = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        supplierId,
        v.currency ?? o.currency,
        v.expectedOn === undefined ? o.expectedOn : v.expectedOn,
        v.notes === undefined ? o.notes : v.notes,
        usablePlace(ctx, v.placeId ?? o.placeId).id,
        timestamp(ctx),
        id,
      );
    if (v.lines !== undefined) saveLines(ctx, id, v.lines);
  })();
  return getPurchaseOrder(ctx, id);
}

export function deletePurchaseOrder(ctx: Ctx, id: string): void {
  needDraft(ctx, id);
  ctx.db.prepare('DELETE FROM purchase_orders WHERE id = ?').run(id);
}

/** Marks a draft as sent to the supplier; its lines can no longer change. */
export function placePurchaseOrder(ctx: Ctx, id: string): PurchaseOrder {
  needDraft(ctx, id);
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      "UPDATE purchase_orders SET status = 'ordered', ordered_at = ?, updated_at = ? WHERE id = ?",
    )
    .run(at, at, id);
  return getPurchaseOrder(ctx, id);
}

/** Cancels what hasn't arrived. Goods already received stay in stock. */
export function cancelPurchaseOrder(ctx: Ctx, id: string): PurchaseOrder {
  const o = getPurchaseOrder(ctx, id);
  if (o.status === 'cancelled') return o;
  if (o.status === 'received') {
    throw new SamError('CONFLICT', `${label(o)} was received in full, so it can't be cancelled`);
  }
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      "UPDATE purchase_orders SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ?",
    )
    .run(at, at, id);
  return getPurchaseOrder(ctx, id);
}

const receiveSchema = z
  .array(
    z
      .object({
        lineId: z.string().min(1),
        /** How many arrived now. */
        quantity: z.number().int().min(1).max(1_000_000),
        /** How many of the line had arrived before, so a second click adds nothing. */
        alreadyReceived: z.number().int().min(0),
      })
      .strict(),
  )
  .min(1)
  .max(200);
export type ReceiveInput = z.input<typeof receiveSchema>;

/**
 * Records goods that arrived, and adds them to stock exactly once: each line says how many
 * had arrived before, so the same delivery sent twice (or by two people) is refused.
 */
export function receivePurchaseOrder(ctx: Ctx, id: string, input: ReceiveInput): PurchaseOrder {
  const items = parseInput(receiveSchema, input, 'delivery');
  return ctx.db.transaction(() => {
    const o = getPurchaseOrder(ctx, id);
    if (o.status !== 'ordered' && o.status !== 'part_received') {
      throw new SamError('CONFLICT', `${label(o)} isn't waiting for a delivery`);
    }
    const receive = ctx.db.prepare(
      'UPDATE purchase_order_lines SET received = received + ? WHERE id = ? AND received = ?',
    );
    for (const item of items) {
      const line = o.lines.find((l) => l.id === item.lineId);
      if (line === undefined) throw notFound('Order line', item.lineId);
      const left = line.quantity - line.received;
      if (item.alreadyReceived === line.received && item.quantity > left) {
        throw new SamError('CONFLICT', `Only ${String(left)} more of ${line.name} were ordered`);
      }
      if (receive.run(item.quantity, line.id, item.alreadyReceived).changes !== 1) {
        throw new SamError(
          'CONFLICT',
          `This delivery of ${line.name} was already recorded. Open the order again to see it.`,
        );
      }
      if (line.productId !== null && getStock(ctx, line.productId).tracked) {
        const productId = line.productId;
        changeStock(ctx, productId, () => {
          insertMovement(ctx, {
            productId,
            quantity: item.quantity,
            reason: 'received',
            orderId: o.id,
            placeId: o.placeId,
          });
        });
      }
    }
    const done = getPurchaseOrder(ctx, id).lines.every((l) => l.received === l.quantity);
    const at = timestamp(ctx);
    ctx.db
      .prepare(
        'UPDATE purchase_orders SET status = ?, received_at = ?, updated_at = ? WHERE id = ?',
      )
      .run(done ? 'received' : 'part_received', done ? at : null, at, id);
    return getPurchaseOrder(ctx, id);
  })();
}
