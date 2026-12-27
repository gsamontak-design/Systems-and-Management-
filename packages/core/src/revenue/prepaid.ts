import type { Ctx } from '../crm/context.js';
import { timestamp } from '../crm/context.js';
import { wallTime } from '../service/calendar.js';
import { getSettings } from '../settings/settings.js';

/**
 * Visits a customer has paid for: what is left on their packs and memberships, and taking one off
 * for a booking. Only touches the database, so bookings can use it; offers.ts sells them.
 */
export interface Prepaid {
  saleId: string;
  offerId: string;
  kind: 'pack' | 'membership';
  name: string;
  visits: number;
  used: number;
  left: number;
  /** A membership's visits start again on this day; null for a pack. */
  renewsOn: string | null;
  endsOn: string | null;
  status: 'active' | 'paused' | 'ended';
  startsOn: string;
  recurringId: string | null;
  invoiceId: string | null;
}

interface SaleRow {
  id: string;
  offer_id: string;
  kind: 'pack' | 'membership';
  name: string;
  visits: number;
  unit: 'week' | 'month' | 'year' | null;
  starts_on: string;
  ends_on: string | null;
  recurring_id: string | null;
  recurring_status: string | null;
  invoice_id: string | null;
  invoice_status: string | null;
  page_ids: string;
}

/** The period a day falls in: its first day, and the first day of the next. */
export function periodOf(start: string, unit: SaleRow['unit'], day: string): [string, string] {
  if (unit === null || day < start) return [start, '9999-12-31'];
  const at = (k: number) => {
    const [y = 0, m = 1, d = 1] = start.split('-').map(Number);
    if (unit === 'week') return new Date(Date.UTC(y, m - 1, d + 7 * k)).toISOString().slice(0, 10);
    const months = unit === 'month' ? k : 12 * k;
    // The 31st becomes the last day of a shorter month, as for repeat invoices.
    const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
    return new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))).toISOString().slice(0, 10);
  };
  let k = 0;
  while (at(k + 1) <= day) k++;
  return [at(k), at(k + 1)];
}

const SALES = `SELECT s.id, s.offer_id, o.kind, o.name, s.visits, o.unit, s.starts_on, s.ends_on,
    s.recurring_id, r.status AS recurring_status, s.invoice_id, i.status AS invoice_status, o.page_ids
  FROM offer_sales s JOIN offers o ON o.id = s.offer_id
  LEFT JOIN recurring_invoices r ON r.id = s.recurring_id
  LEFT JOIN invoices i ON i.id = s.invoice_id`;

function prepaidOf(ctx: Ctx, r: SaleRow, day: string): Prepaid {
  const [from, until] = periodOf(r.starts_on, r.unit, day);
  const used = ctx.db
    .prepare('SELECT count(*) FROM offer_uses WHERE sale_id = ? AND period = ?')
    .pluck()
    .get(r.id, from) as number;
  const over = (r.ends_on !== null && r.ends_on < day) || r.invoice_status === 'void';
  return {
    saleId: r.id,
    offerId: r.offer_id,
    kind: r.kind,
    name: r.name,
    visits: r.visits,
    used,
    left: Math.max(0, r.visits - used),
    renewsOn: r.unit === null ? null : until,
    endsOn: r.ends_on,
    status: over ? 'ended' : r.recurring_status === 'paused' ? 'paused' : 'active',
    startsOn: r.starts_on,
    recurringId: r.recurring_id,
    invoiceId: r.invoice_id,
  };
}

/** Today, where the business is. */
function dayOf(ctx: Ctx): string {
  const w = wallTime(ctx.now(), getSettings(ctx)?.timezone ?? 'UTC');
  return new Date(Date.UTC(w.y, w.m - 1, w.d)).toISOString().slice(0, 10);
}

/** What a customer has, on a day; without a customer, everyone's, newest first. */
export const listPrepaid = (
  ctx: Ctx,
  contactId: string | null,
  day = dayOf(ctx),
): (Prepaid & { contactId: string; contactName: string })[] =>
  (
    ctx.db
      .prepare(
        `SELECT x.*, s2.contact_id,
           trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')) AS contact_name, c.email
         FROM (${SALES}) x JOIN offer_sales s2 ON s2.id = x.id JOIN contacts c ON c.id = s2.contact_id
         WHERE ? IS NULL OR s2.contact_id = ? ORDER BY s2.created_at DESC, x.id LIMIT 1000`,
      )
      .all(contactId, contactId) as (SaleRow & {
      contact_id: string;
      contact_name: string;
      email: string | null;
    })[]
  ).map((r) => ({
    ...prepaidOf(ctx, r, day),
    contactId: r.contact_id,
    contactName: r.contact_name === '' ? (r.email ?? 'Unknown') : r.contact_name,
  }));

/** Takes one visit off for a booking, from what ends first. Null when nothing covers it. */
export function takeVisit(
  ctx: Ctx,
  v: { contactId: string; pageId: string; bookingId: string; day: string },
): Prepaid | null {
  const rows = ctx.db
    .prepare(
      `${SALES} WHERE s.contact_id = ? AND s.starts_on <= ?
       ORDER BY coalesce(s.ends_on, '9999'), s.created_at, s.id`,
    )
    .all(v.contactId, v.day) as SaleRow[];
  for (const r of rows) {
    const pages = JSON.parse(r.page_ids) as string[];
    if (pages.length > 0 && !pages.includes(v.pageId)) continue;
    const p = prepaidOf(ctx, r, v.day);
    if (p.status !== 'active' || p.left === 0) continue;
    addUse(ctx, r.id, periodOf(r.starts_on, r.unit, v.day)[0], v.bookingId, null);
    return { ...p, used: p.used + 1, left: p.left - 1 };
  }
  return null;
}

/** Writes one use down. */
export function addUse(
  ctx: Ctx,
  saleId: string,
  period: string,
  bookingId: string | null,
  note: string | null,
): void {
  ctx.db
    .prepare(
      'INSERT INTO offer_uses (id, sale_id, booking_id, period, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(ctx.newId(), saleId, bookingId, period, note, timestamp(ctx));
}

/** A cancelled booking gives its visit back. */
export const giveVisitBack = (ctx: Ctx, bookingId: string): void => {
  ctx.db.prepare('DELETE FROM offer_uses WHERE booking_id = ?').run(bookingId);
};

/** What paid for a booking, with what is left in that period; null when nothing did. */
export function paidFrom(ctx: Ctx, bookingId: string): Prepaid | null {
  const u = ctx.db
    .prepare('SELECT sale_id AS saleId, period FROM offer_uses WHERE booking_id = ?')
    .get(bookingId) as { saleId: string; period: string } | undefined;
  if (u === undefined) return null;
  const row = ctx.db.prepare(`${SALES} WHERE s.id = ?`).get(u.saleId) as SaleRow;
  return prepaidOf(ctx, row, u.period);
}

/** "3 of 5 visits left", for the customer. */
export const leftWords = (p: Prepaid): string =>
  `${String(p.left)} of ${String(p.visits)} visit${p.visits === 1 ? '' : 's'} left` +
  (p.renewsOn === null ? '' : ', new ones from ' + p.renewsOn) +
  (p.endsOn === null ? '' : `, until ${p.endsOn}`);

/** The price list a member gets, while their membership runs. */
export const memberPriceList = (ctx: Ctx, contactId: string): string | null =>
  (ctx.db
    .prepare(
      `SELECT o.price_list_id FROM offer_sales s JOIN offers o ON o.id = s.offer_id
       LEFT JOIN recurring_invoices r ON r.id = s.recurring_id
       WHERE s.contact_id = ? AND o.price_list_id IS NOT NULL AND s.starts_on <= ?
         AND (s.ends_on IS NULL OR s.ends_on >= ?) AND coalesce(r.status, '') <> 'paused'
       ORDER BY s.created_at LIMIT 1`,
    )
    .pluck()
    .get(contactId, dayOf(ctx), dayOf(ctx)) as string | undefined) ?? null;
