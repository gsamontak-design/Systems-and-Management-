import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { likePattern, notFound, parseInput } from '../crm/validation.js';
import {
  currencyInput,
  defaultCurrency,
  moneyInput,
  percentInput,
  toBasisPoints,
  toCents,
} from './money.js';

/** What the business sells, with its usual price and tax, to pick from on quotes and invoices. */
export interface Product {
  id: string;
  sku: string | null;
  name: string;
  description: string | null;
  unitPriceCents: number;
  currency: string;
  /** Tax in basis points: 2000 = 20%. */
  taxRateBp: number;
  /** What one costs to buy, in the same currency; null when not known. */
  costCents: number | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

interface ProductRow {
  id: string;
  sku: string | null;
  name: string;
  description: string | null;
  unit_price_cents: number;
  currency: string;
  tax_rate_bp: number;
  cost_cents: number | null;
  active: number;
  created_at: string;
  updated_at: string;
}

const fromRow = (r: ProductRow): Product => ({
  id: r.id,
  sku: r.sku,
  name: r.name,
  description: r.description,
  unitPriceCents: r.unit_price_cents,
  currency: r.currency,
  taxRateBp: r.tax_rate_bp,
  costCents: r.cost_cents,
  active: r.active === 1,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const productSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    sku: z.string().trim().min(1).max(64).nullable().optional(),
    description: z.string().trim().min(1).max(2000).nullable().optional(),
    unitPrice: moneyInput,
    currency: currencyInput.optional(),
    taxPercent: percentInput.optional(),
    /** Buying cost of one, before tax. */
    cost: moneyInput.nullable().optional(),
  })
  .strict();
export type ProductInput = z.input<typeof productSchema>;

export function getProduct(ctx: Ctx, idOrSku: string): Product {
  const row = ctx.db
    .prepare('SELECT * FROM products WHERE id = ? OR sku = ?')
    .get(idOrSku, idOrSku) as ProductRow | undefined;
  if (row === undefined) throw notFound('Product', idOrSku);
  return fromRow(row);
}

function checkSku(ctx: Ctx, sku: string | null | undefined, selfId: string | null): void {
  if (sku === null || sku === undefined) return;
  const row = ctx.db.prepare('SELECT id FROM products WHERE sku = ?').get(sku) as
    { id: string } | undefined;
  if (row !== undefined && row.id !== selfId) {
    throw new SamError('CONFLICT', `Another product already has the code "${sku}"`);
  }
}

export function createProduct(ctx: Ctx, input: ProductInput): Product {
  const v = parseInput(productSchema, input, 'product');
  checkSku(ctx, v.sku, null);
  const id = ctx.newId();
  const now = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO products (id, sku, name, description, unit_price_cents, currency, tax_rate_bp, cost_cents, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      v.sku ?? null,
      v.name,
      v.description ?? null,
      toCents(v.unitPrice),
      v.currency ?? defaultCurrency(ctx),
      toBasisPoints(v.taxPercent ?? 0),
      v.cost == null ? null : toCents(v.cost),
      now,
      now,
    );
  return getProduct(ctx, id);
}

/** Changes a product. Quotes and invoices already made keep the old price. */
export function updateProduct(
  ctx: Ctx,
  id: string,
  patch: Partial<ProductInput> & { active?: boolean },
): Product {
  const { active, ...rest } = patch;
  if (active !== undefined && typeof active !== 'boolean') {
    throw new SamError('VALIDATION', 'active must be true or false');
  }
  const v = parseInput(productSchema.partial(), rest, 'product change');
  const p = getProduct(ctx, id);
  checkSku(ctx, v.sku, p.id);
  ctx.db
    .prepare(
      `UPDATE products SET sku = ?, name = ?, description = ?, unit_price_cents = ?, currency = ?,
         tax_rate_bp = ?, cost_cents = ?, active = ?, updated_at = ? WHERE id = ?`,
    )
    .run(
      v.sku === undefined ? p.sku : v.sku,
      v.name ?? p.name,
      v.description === undefined ? p.description : v.description,
      v.unitPrice === undefined ? p.unitPriceCents : toCents(v.unitPrice),
      v.currency ?? p.currency,
      v.taxPercent === undefined ? p.taxRateBp : toBasisPoints(v.taxPercent),
      v.cost === undefined ? p.costCents : v.cost === null ? null : toCents(v.cost),
      (active ?? p.active) ? 1 : 0,
      timestamp(ctx),
      p.id,
    );
  return getProduct(ctx, p.id);
}

export function listProducts(
  ctx: Ctx,
  options: { includeInactive?: boolean; search?: string } = {},
): Product[] {
  const search = options.search?.trim() ?? '';
  return (
    ctx.db
      .prepare(
        `SELECT * FROM products WHERE (? = 1 OR active = 1)
           AND (? = '' OR name LIKE ? ESCAPE '\\' OR sku LIKE ? ESCAPE '\\')
         ORDER BY name`,
      )
      .all(
        options.includeInactive === true ? 1 : 0,
        search,
        likePattern(search),
        likePattern(search),
      ) as ProductRow[]
  ).map(fromRow);
}
