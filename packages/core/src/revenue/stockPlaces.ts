import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';

/**
 * Where stock is kept: the shop, a van, a store room. The first place is always there; what was
 * counted before there were places is in it, and anything that names no place uses it.
 */
export const MAIN_PLACE = 'main';

export interface StockPlace {
  id: string;
  name: string;
  /** The first place, which can be renamed but not put away. */
  main: boolean;
  archivedAt: string | null;
}

interface PlaceRow {
  id: string;
  name: string;
  archived_at: string | null;
}

const fromRow = (r: PlaceRow): StockPlace => ({
  id: r.id,
  name: r.name,
  main: r.id === MAIN_PLACE,
  archivedAt: r.archived_at,
});

/** The places, the first one on top and archived ones last. */
export function listStockPlaces(ctx: Ctx): StockPlace[] {
  return (
    ctx.db
      .prepare(
        `SELECT id, name, archived_at FROM stock_places
         ORDER BY archived_at IS NOT NULL, id <> '${MAIN_PLACE}', name, id`,
      )
      .all() as PlaceRow[]
  ).map(fromRow);
}

export function getStockPlace(ctx: Ctx, id: string): StockPlace {
  const row = ctx.db.prepare('SELECT * FROM stock_places WHERE id = ?').get(id) as
    PlaceRow | undefined;
  if (row === undefined) throw notFound('Stock place', id);
  return fromRow(row);
}

/** The place to use: the one named, or the first one. Refuses one that was put away. */
export function usablePlace(ctx: Ctx, id: string | null | undefined): StockPlace {
  const place = getStockPlace(ctx, id ?? MAIN_PLACE);
  if (place.archivedAt !== null) {
    throw new SamError('CONFLICT', `${place.name} is archived. Bring it back to use it.`);
  }
  return place;
}

const nameSchema = z.string().trim().min(1, 'give the place a name').max(60);

function assertNameFree(ctx: Ctx, name: string, selfId: string | null): void {
  const id = ctx.db.prepare('SELECT id FROM stock_places WHERE name = ?').pluck().get(name);
  if (id !== undefined && id !== selfId) {
    throw new SamError('CONFLICT', `There is already a place called “${name}”`);
  }
}

export function createStockPlace(ctx: Ctx, input: string): StockPlace {
  const name = parseInput(nameSchema, input, 'place name');
  assertNameFree(ctx, name, null);
  const id = ctx.newId();
  ctx.db
    .prepare('INSERT INTO stock_places (id, name, created_at) VALUES (?, ?, ?)')
    .run(id, name, timestamp(ctx));
  return getStockPlace(ctx, id);
}

const patchSchema = z
  .object({ name: nameSchema.optional(), archived: z.boolean().optional() })
  .strict();

/** Renames a place, or puts it away once nothing is in it or on its way to it. */
export function updateStockPlace(
  ctx: Ctx,
  id: string,
  input: z.input<typeof patchSchema>,
): StockPlace {
  const v = parseInput(patchSchema, input, 'place');
  const place = getStockPlace(ctx, id);
  if (v.name !== undefined) assertNameFree(ctx, v.name, id);
  if (v.archived === true && place.archivedAt === null) {
    if (place.main) throw new SamError('CONFLICT', `${place.name} is the first place, so it stays`);
    const left = ctx.db
      .prepare(
        `SELECT p.name FROM stock_movements m JOIN products p ON p.id = m.product_id
         WHERE m.place_id = ? GROUP BY m.product_id HAVING sum(m.quantity) <> 0 LIMIT 1`,
      )
      .pluck()
      .get(id) as string | undefined;
    if (left !== undefined) {
      throw new SamError(
        'CONFLICT',
        `${place.name} still has ${left} in it. Move or count that first.`,
      );
    }
    const waiting = ctx.db
      .prepare(
        `SELECT 1 FROM purchase_orders WHERE place_id = @id AND status IN ('draft', 'ordered', 'part_received')
         UNION ALL SELECT 1 FROM invoices WHERE stock_place_id = @id AND status = 'draft' LIMIT 1`,
      )
      .get({ id });
    if (waiting !== undefined) {
      throw new SamError(
        'CONFLICT',
        `An open purchase order or a draft invoice still uses ${place.name}`,
      );
    }
  }
  ctx.db
    .prepare('UPDATE stock_places SET name = ?, archived_at = ? WHERE id = ?')
    .run(
      v.name ?? place.name,
      v.archived === undefined
        ? place.archivedAt
        : v.archived
          ? (place.archivedAt ?? timestamp(ctx))
          : null,
      id,
    );
  return getStockPlace(ctx, id);
}
