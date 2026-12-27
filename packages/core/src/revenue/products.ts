import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { smallPicture } from '../util/picture.js';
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
  /** The number under the stripes on its packet, for scanning. */
  barcode: string | null;
  name: string;
  description: string | null;
  unitPriceCents: number;
  currency: string;
  /** Tax in basis points: 2000 = 20%. */
  taxRateBp: number;
  /** What one costs to buy, in the same currency; null when not known. */
  costCents: number | null;
  active: boolean;
  /** Whether quotes show a picture of it (see productPicture; lists leave it out for its size). */
  hasPicture: boolean;
  createdAt: string;
  updatedAt: string;
}

interface ProductRow {
  id: string;
  sku: string | null;
  barcode: string | null;
  name: string;
  description: string | null;
  unit_price_cents: number;
  currency: string;
  tax_rate_bp: number;
  cost_cents: number | null;
  active: number;
  has_picture: number;
  created_at: string;
  updated_at: string;
}

const COLUMNS = `id, sku, barcode, name, description, unit_price_cents, currency, tax_rate_bp,
  cost_cents, active, picture IS NOT NULL AS has_picture, created_at, updated_at`;

const fromRow = (r: ProductRow): Product => ({
  id: r.id,
  sku: r.sku,
  barcode: r.barcode,
  name: r.name,
  description: r.description,
  unitPriceCents: r.unit_price_cents,
  currency: r.currency,
  taxRateBp: r.tax_rate_bp,
  costCents: r.cost_cents,
  active: r.active === 1,
  hasPicture: r.has_picture === 1,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const productSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    sku: z.string().trim().min(1).max(64).nullable().optional(),
    barcode: z
      .string()
      .trim()
      .regex(/^[\x21-\x7e]{1,64}$/, 'is only letters, digits and signs, without spaces')
      .nullable()
      .optional(),
    description: z.string().trim().min(1).max(2000).nullable().optional(),
    unitPrice: moneyInput,
    currency: currencyInput.optional(),
    taxPercent: percentInput.optional(),
    /** Buying cost of one, before tax. */
    cost: moneyInput.nullable().optional(),
    picture: smallPicture.nullable().optional(),
  })
  .strict();
export type ProductInput = z.input<typeof productSchema>;

export function getProduct(ctx: Ctx, idOrSku: string): Product {
  const row = ctx.db
    .prepare(`SELECT ${COLUMNS} FROM products WHERE id = ? OR sku = ?`)
    .get(idOrSku, idOrSku) as ProductRow | undefined;
  if (row === undefined) throw notFound('Product', idOrSku);
  return fromRow(row);
}

/** The picture of a product on a line, if it has one. */
export const productPicture = (ctx: Ctx, id: string | null): string | null =>
  (ctx.db.prepare('SELECT picture FROM products WHERE id = ?').pluck().get(id) as
    string | null | undefined) ?? null;

function checkSku(ctx: Ctx, sku: string | null | undefined, selfId: string | null): void {
  if (sku === null || sku === undefined) return;
  const row = ctx.db.prepare('SELECT id FROM products WHERE sku = ?').get(sku) as
    { id: string } | undefined;
  if (row !== undefined && row.id !== selfId) {
    throw new SamError('CONFLICT', `Another product already has the code "${sku}"`);
  }
}

/** The ways one barcode is written: a 12-digit American one is also a 13-digit one with a 0. */
const sameCode = (code: string): string[] =>
  /^\d{12}$/.test(code)
    ? [code, `0${code}`]
    : /^0\d{12}$/.test(code)
      ? [code, code.slice(1)]
      : [code];

/** The product with this barcode, or else with this code, or null. */
export function productByCode(ctx: Ctx, raw: string): Product | null {
  const [code = '', other = ''] = sameCode(raw.trim());
  const row = ctx.db
    .prepare(
      `SELECT ${COLUMNS} FROM products WHERE barcode IN (@code, @other) OR sku = @code COLLATE NOCASE
       ORDER BY barcode IN (@code, @other) DESC LIMIT 1`,
    )
    .get({ code, other }) as ProductRow | undefined;
  return row === undefined || code === '' ? null : fromRow(row);
}

function checkBarcode(ctx: Ctx, barcode: string | null | undefined, selfId: string | null): void {
  if (barcode == null) return;
  const [code = '', other = ''] = sameCode(barcode);
  const row = ctx.db
    .prepare('SELECT id, name FROM products WHERE barcode IN (?, ?)')
    .get(code, other) as { id: string; name: string } | undefined;
  if (row !== undefined && row.id !== selfId) {
    throw new SamError('CONFLICT', `${row.name} already has the barcode ${barcode}`);
  }
}

export function createProduct(ctx: Ctx, input: ProductInput): Product {
  const v = parseInput(productSchema, input, 'product');
  checkSku(ctx, v.sku, null);
  checkBarcode(ctx, v.barcode, null);
  const id = ctx.newId();
  const now = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO products (id, sku, barcode, name, description, unit_price_cents, currency, tax_rate_bp, cost_cents, picture, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      v.sku ?? null,
      v.barcode ?? null,
      v.name,
      v.description ?? null,
      toCents(v.unitPrice),
      v.currency ?? defaultCurrency(ctx),
      toBasisPoints(v.taxPercent ?? 0),
      v.cost == null ? null : toCents(v.cost),
      v.picture ?? null,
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
  checkBarcode(ctx, v.barcode, p.id);
  ctx.db
    .prepare(
      `UPDATE products SET sku = ?, barcode = ?, name = ?, description = ?, unit_price_cents = ?, currency = ?,
         tax_rate_bp = ?, cost_cents = ?, picture = ?, active = ?, updated_at = ? WHERE id = ?`,
    )
    .run(
      v.sku === undefined ? p.sku : v.sku,
      v.barcode === undefined ? p.barcode : v.barcode,
      v.name ?? p.name,
      v.description === undefined ? p.description : v.description,
      v.unitPrice === undefined ? p.unitPriceCents : toCents(v.unitPrice),
      v.currency ?? p.currency,
      v.taxPercent === undefined ? p.taxRateBp : toBasisPoints(v.taxPercent),
      v.cost === undefined ? p.costCents : v.cost === null ? null : toCents(v.cost),
      v.picture === undefined ? productPicture(ctx, p.id) : v.picture,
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
        `SELECT ${COLUMNS} FROM products WHERE (? = 1 OR active = 1)
           AND (? = '' OR name LIKE ? ESCAPE '\\' OR sku LIKE ? ESCAPE '\\' OR barcode = ?)
         ORDER BY name`,
      )
      .all(
        options.includeInactive === true ? 1 : 0,
        search,
        likePattern(search),
        likePattern(search),
        search,
      ) as ProductRow[]
  ).map(fromRow);
}

/** What the public API's description is made from. */
export const productSchemas = {
  create: productSchema,
  update: productSchema.partial().extend({ active: z.boolean().optional() }),
};
