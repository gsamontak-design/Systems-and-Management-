import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { convertCents } from './currency.js';
import { defaultCurrency } from './money.js';

/**
 * Loyalty points and referral rewards follow the money the business kept on an invoice. They
 * are lists of changes, never a running total, so the sum is always explained. This file is
 * called whenever an invoice is paid or credited; calling it again changes nothing.
 * (It must not import invoices.ts, which calls it.)
 */
export interface LoyaltySettings {
  on: boolean;
  /** Only invoices paid from this moment earn. */
  since: string;
  /** Points for each whole unit (1.00) of the business's currency. */
  pointsPerUnit: number;
  /** What one point takes off an invoice, in cents of the business's currency. */
  centsPerPoint: number;
  /** Points end this many months after they were earned; null: never. */
  expireMonths: number | null;
}

const KEY = 'loyalty';
const saved = z.object({
  on: z.boolean(),
  since: z.string(),
  pointsPerUnit: z.number(),
  centsPerPoint: z.number(),
  expireMonths: z.number().nullable(),
});

export function loyaltySettings(ctx: Ctx): LoyaltySettings | null {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').pluck().get(KEY) as
    string | undefined;
  return row === undefined ? null : saved.parse(JSON.parse(row));
}

export function storeLoyaltySettings(ctx: Ctx, s: LoyaltySettings): void {
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(s));
}

interface Paid {
  id: string;
  contact_id: string | null;
  status: string;
  currency: string;
  total_cents: number;
  tax_cents: number;
  paid_cents: number;
  credited_cents: number;
  paid_at: string | null;
}

export function addPoints(
  ctx: Ctx,
  p: {
    contactId: string;
    kind: 'earned' | 'taken_back' | 'spent' | 'returned' | 'expired' | 'adjusted';
    points: number;
    invoiceId?: string;
    baseCents?: number;
    creditNoteId?: string;
    note?: string;
  },
): void {
  ctx.db
    .prepare(
      `INSERT INTO loyalty_points (id, contact_id, invoice_id, kind, points, base_cents, credit_note_id, note, recorded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ctx.newId(),
      p.contactId,
      p.invoiceId ?? null,
      p.kind,
      p.points,
      p.baseCents ?? null,
      p.creditNoteId ?? null,
      p.note ?? null,
      ctx.actor?.kind === 'user' ? ctx.actor.name : null,
      timestamp(ctx),
    );
}

export function addReward(
  ctx: Ctx,
  r: {
    partnerId: string;
    kind: 'earned' | 'taken_back' | 'paid_out';
    amountCents: number;
    currency: string;
    invoiceId?: string;
    baseCents?: number;
    note?: string;
  },
): void {
  ctx.db
    .prepare(
      `INSERT INTO referral_rewards (id, partner_id, invoice_id, kind, amount_cents, base_cents, currency, note, recorded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ctx.newId(),
      r.partnerId,
      r.invoiceId ?? null,
      r.kind,
      r.amountCents,
      r.baseCents ?? null,
      r.currency,
      r.note ?? null,
      ctx.actor?.kind === 'user' ? ctx.actor.name : null,
      timestamp(ctx),
    );
}

/** Makes points and rewards match what the business kept of an invoice. */
export function settleRewards(ctx: Ctx, invoiceId: string): void {
  const inv = ctx.db
    .prepare(
      `SELECT id, contact_id, status, currency, total_cents, tax_cents, paid_cents, credited_cents, paid_at
       FROM invoices WHERE id = ?`,
    )
    .get(invoiceId) as Paid | undefined;
  if (inv === undefined) return;
  const kept =
    inv.status === 'paid'
      ? Math.max(0, Math.min(inv.paid_cents, inv.total_cents - inv.credited_cents))
      : 0;
  settlePoints(ctx, inv, kept);
  settleReferral(ctx, inv, kept);
}

function settlePoints(ctx: Ctx, inv: Paid, kept: number): void {
  const rows = ctx.db
    .prepare('SELECT * FROM loyalty_points WHERE invoice_id = ? ORDER BY id')
    .all(inv.id) as {
    contact_id: string;
    kind: string;
    points: number;
    base_cents: number | null;
    credit_note_id: string | null;
  }[];
  const sum = (...kinds: string[]) =>
    rows.reduce((n, r) => n + (kinds.includes(r.kind) ? r.points : 0), 0);
  const first = rows.find((r) => r.kind === 'earned');
  if (first !== undefined) {
    const base = first.base_cents ?? 0;
    const due = base === 0 ? 0 : Math.floor((first.points * Math.min(kept, base)) / base);
    const change = due - sum('earned', 'taken_back');
    if (change < 0) {
      addPoints(ctx, {
        contactId: first.contact_id,
        kind: 'taken_back',
        points: change,
        invoiceId: inv.id,
      });
    }
  } else if (kept > 0 && inv.contact_id !== null) {
    const s = loyaltySettings(ctx);
    if (s?.on === true && (inv.paid_at ?? '') >= s.since) {
      // Without an exchange rate nobody knows what it is worth, so it earns nothing.
      const home = convertCents(
        ctx,
        kept,
        inv.currency,
        defaultCurrency(ctx),
        inv.paid_at?.slice(0, 10),
      );
      const points = Math.floor(((home ?? 0) * s.pointsPerUnit) / 100);
      if (points > 0) {
        addPoints(ctx, {
          contactId: inv.contact_id,
          kind: 'earned',
          points,
          invoiceId: inv.id,
          baseCents: kept,
        });
      }
    }
  }
  // The whole sale was undone by other credit notes: the points that paid for part of it go back.
  const spent = rows.filter((r) => r.kind === 'spent');
  const spentLeft = -sum('spent', 'returned');
  const [spender] = spent;
  if (spender === undefined || spentLeft <= 0 || inv.credited_cents < inv.total_cents) return;
  const byPoints = ctx.db
    .prepare(
      'SELECT coalesce(sum(total_cents), 0) FROM credit_notes WHERE id IN (SELECT value FROM json_each(?))',
    )
    .pluck()
    .get(JSON.stringify(spent.map((r) => r.credit_note_id))) as number;
  if (inv.credited_cents > byPoints) {
    addPoints(ctx, {
      contactId: spender.contact_id,
      kind: 'returned',
      points: spentLeft,
      invoiceId: inv.id,
    });
  }
}

function settleReferral(ctx: Ctx, inv: Paid, kept: number): void {
  const net =
    inv.total_cents === 0
      ? 0
      : Math.round((kept * (inv.total_cents - inv.tax_cents)) / inv.total_cents);
  const rows = ctx.db
    .prepare(
      "SELECT partner_id, kind, amount_cents, base_cents, currency FROM referral_rewards WHERE invoice_id = ? AND kind <> 'paid_out' ORDER BY id",
    )
    .all(inv.id) as {
    partner_id: string;
    kind: string;
    amount_cents: number;
    base_cents: number | null;
    currency: string;
  }[];
  const [first] = rows;
  if (first !== undefined) {
    // A percentage shrinks with the sale; a fixed amount (no base) stays until all of it is undone.
    const due =
      first.base_cents === null
        ? net > 0
          ? first.amount_cents
          : 0
        : Math.round((first.amount_cents * Math.min(net, first.base_cents)) / first.base_cents);
    const change = due - rows.reduce((n, r) => n + r.amount_cents, 0);
    if (change < 0) {
      addReward(ctx, {
        partnerId: first.partner_id,
        kind: 'taken_back',
        amountCents: change,
        currency: first.currency,
        invoiceId: inv.id,
      });
    }
    return;
  }
  if (net <= 0 || inv.contact_id === null) return;
  const r = ctx.db
    .prepare(
      `SELECT r.partner_id, r.reward, r.value, r.every_sale, r.created_at FROM referrals r
       JOIN referral_partners p ON p.id = r.partner_id
       WHERE r.contact_id = ? AND p.active = 1 AND p.contact_id IS NOT r.contact_id`,
    )
    .get(inv.contact_id) as
    | {
        partner_id: string;
        reward: 'percent' | 'fixed';
        value: number;
        every_sale: number;
        created_at: string;
      }
    | undefined;
  if (r === undefined || (inv.paid_at ?? '') < r.created_at) return;
  if (r.every_sale === 0) {
    const had = ctx.db
      .prepare(
        `SELECT coalesce(sum(w.amount_cents), 0) FROM referral_rewards w JOIN invoices i ON i.id = w.invoice_id
         WHERE w.partner_id = ? AND i.contact_id = ?`,
      )
      .pluck()
      .get(r.partner_id, inv.contact_id) as number;
    if (had > 0) return;
  }
  const amount = r.reward === 'fixed' ? r.value : Math.round((net * r.value) / 10_000);
  if (amount <= 0) return;
  addReward(ctx, {
    partnerId: r.partner_id,
    kind: 'earned',
    amountCents: amount,
    currency: r.reward === 'fixed' ? defaultCurrency(ctx) : inv.currency,
    invoiceId: inv.id,
    ...(r.reward === 'fixed' ? {} : { baseCents: net }),
  });
}

/** After two contacts became one: one partner is left, and nobody brought themselves in. */
export function mergePartners(ctx: Ctx, fromId: string, toId: string): void {
  const partner = ctx.db.prepare('SELECT id FROM referral_partners WHERE contact_id = ?').pluck();
  const from = partner.get(fromId) as string | undefined;
  const to = partner.get(toId) as string | undefined;
  if (from !== undefined && to !== undefined) {
    for (const table of ['referrals', 'referral_rewards']) {
      ctx.db.prepare(`UPDATE ${table} SET partner_id = ? WHERE partner_id = ?`).run(to, from);
    }
    ctx.db.prepare('DELETE FROM referral_partners WHERE id = ?').run(from);
  }
  ctx.db
    .prepare(
      `DELETE FROM referrals WHERE contact_id = ?
         AND partner_id IN (SELECT id FROM referral_partners WHERE contact_id = ?)`,
    )
    .run(toId, toId);
}
