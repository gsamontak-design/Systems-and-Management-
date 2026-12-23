import { randomBytes } from 'node:crypto';
import { createTask } from '../crm/activities.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { formatMoney } from './money.js';

/**
 * What people pay on the website when they answer a form, sign up for an event or book a time.
 * The visitor pays on a page of Stripe that belongs to the price; the reference in its address
 * says who it was (onlinePay.ts asks Stripe). This file only touches the database, so forms,
 * events and bookings can use it.
 */
export type PriceTarget = { formId: string } | { pageId: string } | { gatheringId: string };
export interface OnlinePrice {
  id: string;
  cents: number;
  currency: string;
}
/** An unpaid booking keeps its time this long. */
export const HOLD_MINUTES = 60;
/** What the relay puts in an entry, and in the address of the pay page. */
const REF = /^[A-Za-z0-9_-]{16,64}$/;

export const columnOf = (t: PriceTarget): ['form_id' | 'page_id' | 'gathering_id', string] =>
  'formId' in t
    ? ['form_id', t.formId]
    : 'pageId' in t
      ? ['page_id', t.pageId]
      : ['gathering_id', t.gatheringId];

export function onlinePrice(ctx: Ctx, target: PriceTarget): OnlinePrice | null {
  const [column, id] = columnOf(target);
  const row = ctx.db
    .prepare(`SELECT id, cents, currency FROM online_prices WHERE ${column} = ?`)
    .get(id) as OnlinePrice | undefined;
  return row ?? null;
}

export const priceLabel = (p: { cents: number; currency: string }): string =>
  formatMoney(p.cents, p.currency);

/** Where a price is paid now, or null while Stripe has no page for exactly this price. */
export function payPage(ctx: Ctx, target: PriceTarget): { url: string; label: string } | null {
  const price = onlinePrice(ctx, target);
  if (price === null) return null;
  const url = ctx.db
    .prepare(
      'SELECT url FROM pay_links WHERE price_id = ? AND retired_at IS NULL AND cents = ? AND currency = ?',
    )
    .pluck()
    .get(price.id, price.cents, price.currency) as string | undefined;
  return url === undefined ? null : { url, label: priceLabel(price) };
}

/** The event with a price that a form signs people up for now. */
const pricedEvent = (ctx: Ctx, formId: string) =>
  ctx.db
    .prepare(
      `SELECT g.id, g.places, (SELECT count(*) FROM gathering_guests x WHERE x.gathering_id = g.id
         AND x.status IN ('coming', 'came', 'missed')) AS taken
       FROM gatherings g JOIN online_prices p ON p.gathering_id = g.id
       WHERE g.form_id = ? AND g.cancelled_at IS NULL AND coalesce(g.ends_at, g.starts_at) > ?`,
    )
    .get(formId, timestamp(ctx)) as
    { id: string; places: number | null; taken: number } | undefined;

/** Whether an event's price goes before the form's own. */
export const eventPrice = (ctx: Ctx, formId: string): boolean =>
  pricedEvent(ctx, formId) !== undefined;

/** What a form asks for: its event's price while there are places, or its own. */
export function formPay(ctx: Ctx, formId: string): { url: string; label: string } | null {
  const event = pricedEvent(ctx, formId);
  if (event === undefined) return payPage(ctx, { formId });
  // The next one goes on the waiting list, and pays when a place comes free.
  if (event.places !== null && event.taken >= event.places) return null;
  return payPage(ctx, { gatheringId: event.id });
}

export interface Expected {
  target: PriceTarget;
  contactId: string;
  what: string;
  bookingId?: string;
  /** The reference in the address the visitor was shown. */
  ref?: string | undefined;
  /** When to email the pay page if it is still unpaid; null leaves that to the team. */
  emailAfterMinutes: number | null;
}

/** Notes that someone was asked to pay. Nothing is noted while there is no way to pay. */
export function expectPayment(ctx: Ctx, e: Expected): void {
  const price = onlinePrice(ctx, e.target);
  if (price === null || payPage(ctx, e.target) === null) return;
  const used = ctx.db.prepare('SELECT 1 FROM online_payments WHERE ref = ?');
  const given = e.ref !== undefined && REF.test(e.ref) && used.get(e.ref) === undefined;
  const [column, id] = columnOf(e.target);
  ctx.db
    .prepare(
      `INSERT INTO online_payments (id, ref, contact_id, price_id, form_id, gathering_id, booking_id, what, cents,
         currency, status, email_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?)`,
    )
    .run(
      ctx.newId(),
      given ? e.ref : randomBytes(18).toString('base64url'),
      e.contactId,
      price.id,
      column === 'form_id' ? id : null,
      column === 'gathering_id' ? id : null,
      e.bookingId ?? null,
      e.what.slice(0, 200),
      price.cents,
      price.currency,
      e.emailAfterMinutes === null
        ? null
        : new Date(ctx.now().getTime() + e.emailAfterMinutes * 60_000).toISOString(),
      timestamp(ctx),
    );
}

/** Someone signed up again and was shown a new pay page: that one counts now. */
export function renewRef(ctx: Ctx, gatheringId: string, contactId: string, ref: string): void {
  if (!REF.test(ref)) return;
  ctx.db
    .prepare(
      `UPDATE OR IGNORE online_payments SET ref = ?
       WHERE gathering_id = ? AND contact_id = ? AND status = 'waiting'`,
    )
    .run(ref, gatheringId, contactId);
}

/**
 * A booking or a place at an event is over. Nothing is asked any more; if it was paid already,
 * a person decides about the money.
 */
export function endPayments(
  ctx: Ctx,
  of: { bookingId: string } | { gatheringId: string; contactId: string },
): void {
  const where =
    'bookingId' in of
      ? 'booking_id = @bookingId'
      : 'gathering_id = @gatheringId AND contact_id = @contactId';
  const rows = ctx.db
    .prepare(
      `SELECT contact_id AS contactId, what, cents, currency, status FROM online_payments
       WHERE ${where} AND status IN ('waiting', 'paid')`,
    )
    .all(of) as {
    contactId: string;
    what: string;
    cents: number;
    currency: string;
    status: string;
  }[];
  ctx.db
    .prepare(`UPDATE online_payments SET status = 'dropped' WHERE ${where} AND status = 'waiting'`)
    .run(of);
  for (const r of rows.filter((x) => x.status === 'paid')) {
    createTask(ctx, {
      title: `Cancelled after paying ${priceLabel(r)}: ${r.what}`.slice(0, 200),
      details:
        'Decide if you give the money back. You can do that on the invoice, under its card payment.',
      contactId: r.contactId,
      dueAt: timestamp(ctx),
    });
  }
}
