import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { getSettings } from '../settings/settings.js';
import { zonedTime } from '../service/calendar.js';

/**
 * The places a business works from, such as a salon with two addresses. Bookings, visits and
 * invoices belong to one, mostly by themselves (triggers in migration 93), and the report shows
 * each place on its own. Stock has its own places (revenue/stockPlaces.ts), such as a van.
 */
export interface Branch {
  id: string;
  name: string;
  address: string | null;
  phone: string | null;
  userIds: string[];
  archivedAt: string | null;
}

const schema = z
  .object({
    name: z.string().trim().min(1).max(100),
    address: z.string().trim().max(500).nullable(),
    phone: z.string().trim().max(50).nullable(),
    userIds: z.array(z.string().min(1)).max(500),
    archived: z.boolean().optional(),
  })
  .strict();

export function listBranches(ctx: Ctx): Branch[] {
  const people = ctx.db
    .prepare('SELECT user_id FROM branch_people WHERE branch_id = ? ORDER BY user_id')
    .pluck();
  return (
    ctx.db
      .prepare(
        `SELECT id, name, address, phone, archived_at AS archivedAt FROM branches
         ORDER BY archived_at IS NOT NULL, name`,
      )
      .all() as Omit<Branch, 'userIds'>[]
  ).map((b) => ({ ...b, userIds: people.all(b.id) as string[] }));
}

export function getBranch(ctx: Ctx, id: string): Branch {
  const b = listBranches(ctx).find((x) => x.id === id);
  if (b === undefined) throw notFound('Place', id);
  return b;
}

export function saveBranch(ctx: Ctx, input: unknown, id: string | null = null): Branch {
  const v = parseInput(schema, input, 'place');
  if (id !== null) getBranch(ctx, id);
  const same = ctx.db.prepare('SELECT id FROM branches WHERE name = ?').pluck().get(v.name);
  if (same !== undefined && same !== id) {
    throw new SamError('CONFLICT', `There is a place called “${v.name}” already`);
  }
  const at = timestamp(ctx);
  const key = id ?? ctx.newId();
  return ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO branches (id, name, address, phone, archived_at, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, address = excluded.address,
           phone = excluded.phone, archived_at = excluded.archived_at`,
      )
      .run(
        key,
        v.name,
        v.address === '' ? null : v.address,
        v.phone === '' ? null : v.phone,
        v.archived === true ? at : null,
        at,
      );
    ctx.db.prepare('DELETE FROM branch_people WHERE branch_id = ?').run(key);
    const add = ctx.db.prepare('INSERT INTO branch_people (branch_id, user_id) VALUES (?, ?)');
    for (const u of new Set(v.userIds)) add.run(key, u);
    return getBranch(ctx, key);
  })();
}

const TABLES = {
  page: 'booking_pages',
  booking: 'bookings',
  visit: 'field_jobs',
  invoice: 'invoices',
} as const;
export type BranchThing = keyof typeof TABLES;

const tableOf = (kind: BranchThing): string => {
  if (!Object.hasOwn(TABLES, kind)) throw new SamError('VALIDATION', 'Not something with a place');
  return TABLES[kind];
};

export const branchOf = (ctx: Ctx, kind: BranchThing, id: string): string | null =>
  (ctx.db
    .prepare(`SELECT branch_id FROM ${tableOf(kind)} WHERE id = ?`)
    .pluck()
    .get(id) ?? null) as string | null;

export function setBranch(ctx: Ctx, kind: BranchThing, id: string, branchId: string | null): void {
  const table = tableOf(kind);
  if (branchId !== null) getBranch(ctx, branchId);
  const done = ctx.db.prepare(`UPDATE ${table} SET branch_id = ? WHERE id = ?`).run(branchId, id);
  if (done.changes === 0) throw notFound('Record', id);
  // Customers who book need to know where to go.
  if (kind === 'page' && branchId !== null) {
    ctx.db
      .prepare('UPDATE booking_pages SET location = ? WHERE id = ? AND location IS NULL')
      .run(getBranch(ctx, branchId).address, id);
  }
}

export interface BranchFigures {
  branchId: string | null;
  name: string;
  bookings: number;
  visits: number;
  /** In each currency; what customers paid in the period. */
  paid: Record<string, number>;
}

/** What each place did in a period, both days included. What has no place comes last. */
export function branchReport(ctx: Ctx, from: string, until: string): BranchFigures[] {
  const day = z.iso.date();
  const a = parseInput(day, from, 'first day');
  const b = parseInput(day, until, 'last day');
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  const moment = (iso: string, later: number) => {
    const [y = 0, m = 1, d = 1] = iso.split('-').map(Number);
    return zonedTime({ y, m, d: d + later, h: 0, mi: 0 }, zone).toISOString();
  };
  const range = [moment(a, 0), moment(b, 1)];
  const count = (sql: string, args: string[]) =>
    new Map(
      ctx.db
        .prepare(sql)
        .raw()
        .all(...args) as [string | null, number][],
    );
  const bookings = count(
    `SELECT branch_id, count(*) FROM bookings WHERE status = 'confirmed' AND no_show_at IS NULL
       AND starts_at >= ? AND starts_at < ? GROUP BY branch_id`,
    range,
  );
  const visits = count(
    "SELECT branch_id, count(*) FROM field_jobs WHERE status = 'done' AND day >= ? AND day <= ? GROUP BY branch_id", // prettier-ignore
    [a, b],
  );
  const paid = ctx.db
    .prepare(
      `SELECT i.branch_id AS id, i.currency, sum(p.amount_cents) AS cents FROM payments p
         JOIN invoices i ON i.id = p.invoice_id
       WHERE p.paid_at >= ? AND p.paid_at < ? GROUP BY i.branch_id, i.currency`,
    )
    .all(...range) as { id: string | null; currency: string; cents: number }[];
  return [...listBranches(ctx).map((x) => ({ id: x.id, name: x.name })), { id: null, name: 'No place' }] // prettier-ignore
    .map(({ id, name }) => ({
      branchId: id,
      name,
      bookings: bookings.get(id) ?? 0,
      visits: visits.get(id) ?? 0,
      paid: Object.fromEntries(paid.filter((p) => p.id === id).map((p) => [p.currency, p.cents])),
    }));
}
