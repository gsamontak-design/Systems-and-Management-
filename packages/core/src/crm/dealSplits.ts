import { z } from 'zod';
import { SamError } from '../errors.js';
import type { Ctx } from './context.js';
import { getDeal } from './deals.js';
import { checkOwner } from './owners.js';
import { parseInput } from './validation.js';

/**
 * Who shares the credit for a deal, in whole percent adding up to 100. Goals and per-person
 * reports follow it. Without a split, all of it is the owner's.
 */
export interface DealShare {
  userId: string;
  name: string;
  percent: number;
}

const splitSchema = z
  .array(
    z.object({ userId: z.string().min(1), percent: z.number().int().min(1).max(100) }).strict(),
  )
  .max(20)
  .refine((s) => new Set(s.map((x) => x.userId)).size === s.length, 'someone is there twice')
  .refine(
    (s) => s.length === 0 || s.reduce((n, x) => n + x.percent, 0) === 100,
    'the percentages must add up to 100',
  );

/** The shares set for a deal, biggest first; empty when all of it is the owner's. */
export function getDealSplit(ctx: Ctx, dealId: string): DealShare[] {
  return ctx.db
    .prepare(
      `SELECT s.user_id AS userId, u.name, s.percent FROM deal_splits s JOIN users u ON u.id = s.user_id
       WHERE s.deal_id = ? ORDER BY s.percent DESC, lower(u.name), u.id`,
    )
    .all(dealId) as DealShare[];
}

/** Sets the shares; an empty list gives all of it back to the owner. */
export function saveDealSplit(
  ctx: Ctx,
  dealId: string,
  shares: z.input<typeof splitSchema>,
): DealShare[] {
  const v = parseInput(splitSchema, shares, 'shared credit');
  const deal = getDeal(ctx, dealId);
  const before = new Set(getDealSplit(ctx, deal.id).map((s) => s.userId));
  // Someone who left keeps the credit they had, but can't be given new credit.
  for (const s of v) if (!before.has(s.userId)) checkOwner(ctx, s.userId);
  const [only] = v;
  if (v.length === 1 && only !== undefined && only.userId !== deal.ownerId) {
    throw new SamError('VALIDATION', 'To give one person all of the credit, make them the owner');
  }
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM deal_splits WHERE deal_id = ?').run(deal.id);
    const add = ctx.db.prepare('INSERT INTO deal_splits VALUES (?, ?, ?)');
    // All of it to the owner is the same as no split, and then follows a change of owner.
    if (v.length > 1) for (const s of v) add.run(deal.id, s.userId, s.percent);
  })();
  return getDealSplit(ctx, deal.id);
}

/** Every split at once, by deal, for totals per person. */
export function allDealSplits(ctx: Ctx): Map<string, { userId: string; percent: number }[]> {
  const out = new Map<string, { userId: string; percent: number }[]>();
  const rows = ctx.db
    .prepare(
      'SELECT deal_id, user_id, percent FROM deal_splits ORDER BY deal_id, percent DESC, user_id',
    )
    .all() as { deal_id: string; user_id: string; percent: number }[];
  for (const r of rows) {
    const list = out.get(r.deal_id) ?? [];
    list.push({ userId: r.user_id, percent: r.percent });
    out.set(r.deal_id, list);
  }
  return out;
}

/** One person's part of an amount. Odd cents go to the biggest shares, so the parts add up. */
export function shareOfCents(
  cents: number,
  shares: { userId: string; percent: number }[],
  userId: string,
): number {
  const parts = shares.map((s) => Math.floor((cents * s.percent) / 100));
  const odd = cents - parts.reduce((a, b) => a + b, 0);
  const i = shares.findIndex((s) => s.userId === userId);
  return i === -1 ? 0 : (parts[i] ?? 0) + (i < odd ? 1 : 0);
}

/**
 * SQL to join to `deals x`: a row for each person with credit (cr.user_id, cr.percent, cu.name).
 * A deal nobody owns gives one row with no name.
 */
export const CREDIT_JOIN = `
  JOIN (SELECT deal_id, user_id, percent FROM deal_splits
        UNION ALL SELECT o.id, o.owner_id, 100 FROM deals o
          WHERE NOT EXISTS (SELECT 1 FROM deal_splits z WHERE z.deal_id = o.id)) cr ON cr.deal_id = x.id
  LEFT JOIN users cu ON cu.id = cr.user_id`;
