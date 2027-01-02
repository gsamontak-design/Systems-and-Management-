import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { given, notFound, parseInput } from '../crm/validation.js';

/** Who the business buys from: on purchase orders and expenses. */
export interface Supplier {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  website: string | null;
  notes: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface SupplierRow {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  website: string | null;
  notes: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

const fromRow = (r: SupplierRow): Supplier => ({
  id: r.id,
  name: r.name,
  email: r.email,
  phone: r.phone,
  website: r.website,
  notes: r.notes,
  archivedAt: r.archived_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const updateSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    email: z.email().max(254).nullable(),
    phone: z.string().trim().min(1).max(50).nullable(),
    website: z
      .url({ protocol: /^https?$/ })
      .max(500)
      .nullable(),
    notes: z.string().trim().max(5000).nullable(),
    /** Archived suppliers keep their history but can't be picked. */
    archived: z.boolean(),
  })
  .partial()
  .strict();
const createSchema = updateSchema.omit({ archived: true }).required({ name: true });
export type UpdateSupplierInput = z.input<typeof updateSchema>;
export type CreateSupplierInput = z.input<typeof createSchema>;

export function getSupplier(ctx: Ctx, id: string): Supplier {
  const row = ctx.db.prepare('SELECT * FROM suppliers WHERE id = ?').get(id) as
    SupplierRow | undefined;
  if (row === undefined) throw notFound('Supplier', id);
  return fromRow(row);
}

export function createSupplier(ctx: Ctx, input: CreateSupplierInput): Supplier {
  const v = parseInput(createSchema, input, 'supplier');
  const id = ctx.newId();
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO suppliers (id, name, email, phone, website, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, v.name, v.email ?? null, v.phone ?? null, v.website ?? null, v.notes ?? null, at, at);
  return getSupplier(ctx, id);
}

export function updateSupplier(ctx: Ctx, id: string, patch: UpdateSupplierInput): Supplier {
  const { archived, ...fields } = parseInput(updateSchema, patch, 'supplier change');
  const before = getSupplier(ctx, id);
  const next = { ...before, ...given(fields) };
  const at = timestamp(ctx);
  const archivedAt =
    archived === undefined ? before.archivedAt : archived ? (before.archivedAt ?? at) : null;
  ctx.db
    .prepare(
      `UPDATE suppliers SET name = ?, email = ?, phone = ?, website = ?, notes = ?, archived_at = ?,
         updated_at = ? WHERE id = ?`,
    )
    .run(next.name, next.email, next.phone, next.website, next.notes, archivedAt, at, id);
  if (next.phone !== before.phone) {
    // The payment shield calls the number from before (payShield.ts).
    ctx.db
      .prepare('UPDATE suppliers SET phone_before = ?, phone_changed_at = ? WHERE id = ?')
      .run(before.phone, at, id);
  }
  return getSupplier(ctx, id);
}

/** Suppliers by name; archived ones only when asked for. */
export function listSuppliers(ctx: Ctx, options: { includeArchived?: boolean } = {}): Supplier[] {
  return (
    ctx.db
      .prepare(
        'SELECT * FROM suppliers WHERE ? = 1 OR archived_at IS NULL ORDER BY name COLLATE NOCASE, id',
      )
      .all(options.includeArchived === true ? 1 : 0) as SupplierRow[]
  ).map(fromRow);
}
