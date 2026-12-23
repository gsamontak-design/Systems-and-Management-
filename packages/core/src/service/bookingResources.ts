import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';

/**
 * Rooms and equipment that bookings need. A booking page without any keeps the whole business
 * busy, as before. Pages that name what they use can run side by side, until a room is taken,
 * the equipment has run out, or they would need the same person.
 */
export interface BookingResource {
  id: string;
  name: string;
  /** How many there are; 0 while it can't be used. */
  quantity: number;
  /** Titles of the booking pages that use it. */
  pages: string[];
}
/** What a page takes: once for everybody there (a room), or for each person (a bike). */
export interface ResourceUse {
  resourceId: string;
  amount: number;
  per: 'time' | 'person';
}

const resourceSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    quantity: z.number().int().min(0).max(1000),
  })
  .strict();

export function listBookingResources(ctx: Ctx): BookingResource[] {
  const rows = ctx.db
    .prepare('SELECT id, name, quantity FROM booking_resources ORDER BY name COLLATE NOCASE')
    .all() as { id: string; name: string; quantity: number }[];
  const used = ctx.db.prepare(
    `SELECT p.title FROM booking_page_resources r JOIN booking_pages p ON p.id = r.page_id
     WHERE r.resource_id = ? ORDER BY p.title`,
  );
  return rows.map((r) => ({ ...r, pages: used.pluck().all(r.id) as string[] }));
}

const known = (ctx: Ctx, id: string) => {
  const found = listBookingResources(ctx).find((r) => r.id === id);
  if (found === undefined) throw notFound('Room or equipment', id);
  return found;
};

/** Saves a new room or piece of equipment, or changes one. */
export function saveBookingResource(
  ctx: Ctx,
  input: z.input<typeof resourceSchema>,
  id?: string,
): BookingResource {
  const v = parseInput(resourceSchema, input, 'room or equipment');
  if (id !== undefined) known(ctx, id);
  const twin = listBookingResources(ctx).find(
    (r) => r.name.toLowerCase() === v.name.toLowerCase() && r.id !== id,
  );
  if (twin !== undefined) throw new SamError('CONFLICT', `“${twin.name}” is already on the list`);
  const row = { id: id ?? ctx.newId(), ...v, now: timestamp(ctx) };
  ctx.db
    .prepare(
      `INSERT INTO booking_resources (id, name, quantity, created_at, updated_at)
       VALUES (@id, @name, @quantity, @now, @now)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, quantity = excluded.quantity,
         updated_at = excluded.updated_at`,
    )
    .run(row);
  return known(ctx, row.id);
}

export function deleteBookingResource(ctx: Ctx, id: string): void {
  const r = known(ctx, id);
  if (r.pages.length > 0) {
    throw new SamError(
      'CONFLICT',
      `“${r.name}” is used by ${r.pages.join(', ')}. Take it off there first.`,
    );
  }
  ctx.db.prepare('DELETE FROM booking_resources WHERE id = ?').run(id);
}

const usesSchema = z
  .array(
    z
      .object({
        resourceId: z.string().min(1),
        amount: z.number().int().min(1).max(1000),
        per: z.enum(['time', 'person']),
      })
      .strict(),
  )
  .max(20)
  .refine((l) => new Set(l.map((u) => u.resourceId)).size === l.length, 'something is there twice');

/** Sets what a booking page uses, replacing what was there. */
export function setPageResources(ctx: Ctx, pageId: string, input: ResourceUse[]): ResourceUse[] {
  const uses = parseInput(usesSchema, input, 'rooms and equipment');
  if (ctx.db.prepare('SELECT 1 FROM booking_pages WHERE id = ?').get(pageId) === undefined) {
    throw notFound('Booking page', pageId);
  }
  for (const u of uses) known(ctx, u.resourceId);
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM booking_page_resources WHERE page_id = ?').run(pageId);
    const add = ctx.db.prepare(
      'INSERT INTO booking_page_resources (page_id, resource_id, amount, per) VALUES (?, ?, ?, ?)',
    );
    for (const u of uses) add.run(pageId, u.resourceId, u.amount, u.per);
  })();
  return pageResources(ctx).get(pageId) ?? [];
}

export type StockedUse = ResourceUse & { quantity: number };

/** What each page uses, and how many of it there are. Pages that name nothing are left out. */
export function pageResources(ctx: Ctx): Map<string, StockedUse[]> {
  const rows = ctx.db
    .prepare(
      `SELECT u.page_id AS pageId, u.resource_id AS resourceId, u.amount, u.per, r.quantity
       FROM booking_page_resources u JOIN booking_resources r ON r.id = u.resource_id
       ORDER BY r.name COLLATE NOCASE`,
    )
    .all() as (StockedUse & { pageId: string })[];
  const all = new Map<string, StockedUse[]>();
  for (const { pageId, ...use } of rows) all.set(pageId, [...(all.get(pageId) ?? []), use]);
  return all;
}

/** A booking in the way of a time: when, whose page, and which class it belongs to. */
export interface TakenTime {
  start: Date;
  end: Date;
  pageId?: string | null;
  place?: string;
}

/** The most of something in use at any one moment. */
function peak(taken: { start: number; end: number; amount: number }[], from: number): number {
  const moments = [from, ...taken.map((t) => t.start).filter((s) => s > from)];
  return Math.max(
    ...moments.map((m) =>
      taken.reduce((sum, t) => sum + (t.start <= m && t.end > m ? t.amount : 0), 0),
    ),
  );
}

/**
 * How many more people can book this time, going by rooms and equipment alone. `taken` are the
 * bookings that touch it.
 */
export function resourceRoom(
  mine: readonly StockedUse[],
  all: ReadonlyMap<string, StockedUse[]>,
  taken: readonly TakenTime[],
  slot: { place: string; from: number },
): number {
  let room = Infinity;
  for (const m of mine) {
    const seen = new Set<string>();
    const used = taken.flatMap((t) => {
      const use = all.get(t.pageId ?? '')?.find((u) => u.resourceId === m.resourceId);
      if (use === undefined) return [];
      if (use.per === 'time') {
        // A class takes its room once, and whoever joins it is in that room already.
        if (t.place === slot.place || seen.has(t.place ?? '')) return [];
        seen.add(t.place ?? '');
      }
      return [{ start: t.start.getTime(), end: t.end.getTime(), amount: use.amount }];
    });
    const free = m.quantity - peak(used, slot.from);
    const people =
      m.per === 'time' ? (free >= m.amount ? Infinity : 0) : Math.floor(free / m.amount);
    room = Math.min(room, Math.max(0, people));
  }
  return room;
}
