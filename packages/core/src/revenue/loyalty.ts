import { z } from 'zod';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { requirePermission, type User } from '../team/users.js';
import { createCreditNote } from './creditNotes.js';
import { getInvoice, invoiceLabel, type Invoice } from './invoices.js';
import { defaultCurrency, formatMoney } from './money.js';
import {
  addPoints,
  loyaltySettings,
  storeLoyaltySettings,
  type LoyaltySettings,
} from './rewards.js';

/**
 * Loyalty points: earned on what a customer paid, taken back when they get money back, and
 * spent as a discount (a credit note) on an open invoice.
 */
const settingsSchema = z
  .object({
    on: z.boolean(),
    pointsPerUnit: z.number().positive().max(1000),
    centsPerPoint: z.number().positive().max(10_000),
    expireMonths: z.number().int().min(1).max(120).nullable(),
  })
  .strict();

/** New rates count for new points only. */
export function saveLoyaltySettings(
  ctx: Ctx,
  user: User,
  input: z.input<typeof settingsSchema>,
): LoyaltySettings {
  requirePermission(user, 'configure');
  const v = parseInput(settingsSchema, input, 'points settings');
  const before = loyaltySettings(ctx);
  // Invoices paid while it was off earn nothing, also after it is on again.
  const since = before?.on === true && v.on ? before.since : timestamp(ctx);
  const s = { ...v, since };
  storeLoyaltySettings(ctx, s);
  return s;
}

export interface PointsChange {
  id: string;
  kind: 'earned' | 'taken_back' | 'spent' | 'returned' | 'expired' | 'adjusted';
  points: number;
  invoiceId: string | null;
  invoice: string | null;
  note: string | null;
  recordedBy: string | null;
  createdAt: string;
}

export function pointsOf(ctx: Ctx, contactId: string): number {
  return ctx.db
    .prepare('SELECT coalesce(sum(points), 0) FROM loyalty_points WHERE contact_id = ?')
    .pluck()
    .get(contactId) as number;
}

/** Someone's points, what they are worth, and every change, newest first. */
export function contactPoints(ctx: Ctx, contactId: string) {
  getContact(ctx, contactId);
  const settings = loyaltySettings(ctx);
  const points = pointsOf(ctx, contactId);
  const rows = ctx.db
    .prepare(
      `SELECT p.id, p.kind, p.points, p.invoice_id AS invoiceId, i.number, p.note,
         p.recorded_by AS recordedBy, p.created_at AS createdAt
       FROM loyalty_points p LEFT JOIN invoices i ON i.id = p.invoice_id
       WHERE p.contact_id = ? ORDER BY p.id DESC LIMIT 200`,
    )
    .all(contactId) as (Omit<PointsChange, 'invoice'> & { number: number | null })[];
  return {
    on: settings?.on ?? false,
    points,
    worthCents: Math.floor(Math.max(0, points) * (settings?.centsPerPoint ?? 0)),
    currency: defaultCurrency(ctx),
    changes: rows.map(({ number, ...r }): PointsChange => ({
      ...r,
      invoice: number === null ? null : invoiceLabel({ number }),
    })),
  };
}

const adjustSchema = z
  .object({
    points: z
      .number()
      .int()
      .min(-1_000_000)
      .max(1_000_000)
      .refine((n) => n !== 0, 'must not be 0'),
    note: z.string().trim().min(3, 'say why').max(300),
  })
  .strict();

/** Gives or takes points by hand, with the reason. */
export function adjustPoints(
  ctx: Ctx,
  contactId: string,
  input: z.input<typeof adjustSchema>,
): void {
  const v = parseInput(adjustSchema, input, 'points');
  getContact(ctx, contactId);
  if (pointsOf(ctx, contactId) + v.points < 0 && v.points < 0) {
    throw new SamError('VALIDATION', 'They don’t have that many points');
  }
  addPoints(ctx, { contactId, kind: 'adjusted', ...v });
}

/** What of an open invoice can be paid with points now. */
export function pointsForInvoice(ctx: Ctx, invoiceId: string) {
  const inv = getInvoice(ctx, invoiceId);
  const s = loyaltySettings(ctx);
  if (s?.on !== true || inv.status !== 'open' || inv.contactId === null) return null;
  if (inv.currency !== defaultCurrency(ctx)) return null;
  const has = Math.max(0, pointsOf(ctx, inv.contactId));
  return {
    has,
    most: Math.min(has, Math.floor(inv.balanceCents / s.centsPerPoint)),
    centsPerPoint: s.centsPerPoint,
    currency: inv.currency,
  };
}

/** Takes points off an open invoice, as a credit note. */
export function spendPoints(ctx: Ctx, invoiceId: string, points: number): Invoice {
  const n = parseInput(z.number().int().positive(), points, 'number of points');
  return ctx.db.transaction(() => {
    expirePoints(ctx);
    const inv = getInvoice(ctx, invoiceId);
    const can = pointsForInvoice(ctx, invoiceId);
    if (can === null || inv.contactId === null) {
      throw new SamError(
        'CONFLICT',
        'Points can be used on an open invoice in your own currency, while the points programme is on',
      );
    }
    if (n > can.most) {
      throw new SamError(
        'VALIDATION',
        n > can.has
          ? `They have ${String(can.has)} points`
          : `${invoiceLabel(inv)} needs at most ${String(can.most)} points`,
      );
    }
    const cents = Math.floor(n * can.centsPerPoint);
    if (cents < 1)
      throw new SamError('VALIDATION', 'That is worth less than a cent. Use more points.');
    const note = createCreditNote(ctx, invoiceId, {
      amount: cents / 100,
      reason: `Paid with ${String(n)} loyalty points (${formatMoney(cents, inv.currency)})`,
      restock: false,
    });
    addPoints(ctx, {
      contactId: inv.contactId,
      kind: 'spent',
      points: -n,
      invoiceId,
      creditNoteId: note.id,
    });
    return getInvoice(ctx, invoiceId);
  })();
}

/** Ends points older than the programme allows; the oldest are used first. Safe to repeat. */
export function expirePoints(ctx: Ctx): number {
  const s = loyaltySettings(ctx);
  if (s?.on !== true || s.expireMonths === null) return 0;
  const cutoff = new Date(ctx.now());
  const day = cutoff.getUTCDate();
  cutoff.setUTCDate(1);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - s.expireMonths);
  const last = new Date(Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth() + 1, 0));
  cutoff.setUTCDate(Math.min(day, last.getUTCDate()));
  const rows = ctx.db
    .prepare(
      `SELECT contact_id AS contactId,
         sum(CASE WHEN points > 0 AND created_at < ? THEN points ELSE 0 END)
           + sum(CASE WHEN points < 0 THEN points ELSE 0 END) AS old
       FROM loyalty_points GROUP BY contact_id HAVING old > 0`,
    )
    .all(cutoff.toISOString()) as { contactId: string; old: number }[];
  ctx.db.transaction(() => {
    for (const r of rows) {
      addPoints(ctx, { contactId: r.contactId, kind: 'expired', points: -r.old });
    }
  })();
  return rows.length;
}

/** The programme at a glance: its rules, points still to be spent, and who has most. */
export function loyaltyOverview(ctx: Ctx) {
  const settings = loyaltySettings(ctx);
  const people = ctx.db
    .prepare(
      `SELECT p.contact_id AS contactId, sum(p.points) AS points,
         coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''),
           c.email, c.phone, 'A customer') AS name
       FROM loyalty_points p JOIN contacts c ON c.id = p.contact_id
       GROUP BY p.contact_id HAVING points <> 0 ORDER BY points DESC, name LIMIT 100`,
    )
    .all() as { contactId: string; points: number; name: string }[];
  const open = ctx.db
    .prepare(
      `SELECT coalesce(sum(points), 0) FROM (SELECT sum(points) AS points FROM loyalty_points
       GROUP BY contact_id HAVING points > 0)`,
    )
    .pluck()
    .get() as number;
  return {
    settings,
    people,
    openPoints: open,
    openCents: Math.floor(open * (settings?.centsPerPoint ?? 0)),
    currency: defaultCurrency(ctx),
  };
}
