import { z } from 'zod';
import type { EmailTransport } from '../channels/email.js';
import { createTask } from '../crm/activities.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { getForm } from '../forms/forms.js';
import { getGathering } from '../marketing/gatherings.js';
import { relayCan } from '../relay/relayCan.js';
import { cancelBooking, getBookingPage } from '../service/booking.js';
import { sendDocumentEmail } from './documents.js';
import {
  columnOf,
  HOLD_MINUTES,
  onlinePrice,
  payPage,
  priceLabel,
  type OnlinePrice,
  type PriceTarget,
} from './expectPayment.js';
import { createGiftCard, giftCardEnd } from './giftCards.js';
import { addSale, listOffers, type Offer } from './offers.js';
import { createInvoice, issueInvoice, recordPayment } from './invoices.js';
import { defaultCurrency, moneyInput, toCents } from './money.js';
import { fromStripeAmount, stripeCall, stripeStatus, toStripeAmount } from './stripe.js';

/** Prices on forms, events and booking pages, and the money that comes in for them. */
export interface OnlinePayment {
  id: string;
  contactId: string;
  name: string;
  what: string;
  cents: number;
  currency: string;
  /** 'released': the booking lost its time. 'dropped': cancelled before it was paid. */
  status: 'waiting' | 'paid' | 'released' | 'dropped';
  invoiceId: string | null;
  createdAt: string;
  paidAt: string | null;
}

const targetSchema = z.union([
  z.object({ formId: z.string().min(1) }).strict(),
  z.object({ pageId: z.string().min(1) }).strict(),
  z.object({ gatheringId: z.string().min(1) }).strict(),
]);
const checkTarget = (target: unknown): PriceTarget => parseInput(targetSchema, target, 'price');

/** What the customer sees on Stripe's page and on the invoice. */
function nameOf(ctx: Ctx, t: PriceTarget): string {
  if ('formId' in t) return getForm(ctx, t.formId).name;
  if ('pageId' in t) return `Deposit for ${getBookingPage(ctx, t.pageId).title}`;
  return getGathering(ctx, t.gatheringId).name;
}

/** Sets what a form, event or booking page costs; null asks for nothing any more. */
export function setOnlinePrice(ctx: Ctx, target: unknown, amount: unknown): OnlinePrice | null {
  const t = checkTarget(target);
  nameOf(ctx, t);
  const [column, id] = columnOf(t);
  const cents =
    amount === null
      ? null
      : toCents(
          parseInput(
            moneyInput.refine((n) => n > 0, 'must be more than 0'),
            amount,
            'price',
          ),
        );
  if (cents !== null && 'formId' in t && getForm(ctx, t.formId).popup !== null) {
    throw new SamError(
      'VALIDATION',
      "A pop-up form can't take a payment. Switch its pop-up off first.",
    );
  }
  ctx.db.transaction(() => {
    const now = timestamp(ctx);
    const had = onlinePrice(ctx, t);
    if (cents === null) {
      if (had === null) return;
      // Bookings that waited for the deposit are simply confirmed.
      ctx.db
        .prepare(
          "UPDATE online_payments SET status = 'dropped' WHERE price_id = ? AND status = 'waiting'",
        )
        .run(had.id);
      retireLinks(ctx, had.id);
      ctx.db.prepare('DELETE FROM online_prices WHERE id = ?').run(had.id);
    } else if (had === null) {
      ctx.db
        .prepare(
          `INSERT INTO online_prices (id, ${column}, cents, currency, updated_at) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(ctx.newId(), id, cents, defaultCurrency(ctx), now);
    } else {
      ctx.db
        .prepare('UPDATE online_prices SET cents = ?, currency = ?, updated_at = ? WHERE id = ?')
        .run(cents, defaultCurrency(ctx), now, had.id);
    }
  })();
  return onlinePrice(ctx, t);
}

const retireLinks = (ctx: Ctx, priceId: string) =>
  ctx.db
    .prepare('UPDATE pay_links SET retired_at = ? WHERE price_id = ? AND retired_at IS NULL')
    .run(timestamp(ctx), priceId);

/** Makes Stripe's page for every price that has none yet, and closes the ones that are over. */
export async function preparePayLinks(ctx: Ctx, fetchImpl: typeof fetch): Promise<void> {
  if (!stripeStatus(ctx).connected) return;
  const prices = ctx.db
    .prepare('SELECT * FROM online_prices ORDER BY updated_at, id')
    .all() as (OnlinePrice & {
    form_id: string | null;
    page_id: string | null;
    gathering_id: string | null;
  })[];
  for (const p of prices) {
    const target: PriceTarget =
      p.form_id !== null
        ? { formId: p.form_id }
        : p.page_id !== null
          ? { pageId: p.page_id }
          : { gatheringId: p.gathering_id ?? '' };
    if (payPage(ctx, target) !== null) continue;
    const link = await stripeCall(ctx, fetchImpl, 'POST', '/v1/payment_links', {
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': p.currency.toLowerCase(),
      'line_items[0][price_data][unit_amount]': String(toStripeAmount(p.cents, p.currency)),
      'line_items[0][price_data][product_data][name]': nameOf(ctx, target).slice(0, 200),
      // Only ways to pay that are certain at once.
      'payment_method_types[0]': 'card',
      'metadata[sam_price]': p.id,
    });
    if (typeof link.id !== 'string' || typeof link.url !== 'string') {
      throw new SamError('CONFLICT', 'Stripe did not return a payment link');
    }
    const { id, url } = link as { id: string; url: string };
    ctx.db.transaction(() => {
      retireLinks(ctx, p.id);
      ctx.db
        .prepare(
          'INSERT INTO pay_links (link_id, price_id, url, cents, currency, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(id, p.id, url, p.cents, p.currency, timestamp(ctx));
    })();
  }
  // The form, event or booking page itself was deleted.
  ctx.db
    .prepare(
      'UPDATE pay_links SET retired_at = ? WHERE retired_at IS NULL AND price_id NOT IN (SELECT id FROM online_prices)',
    )
    .run(timestamp(ctx));
  const over = ctx.db
    .prepare('SELECT link_id FROM pay_links WHERE retired_at IS NOT NULL AND closed = 0')
    .pluck()
    .all() as string[];
  for (const id of over) {
    await stripeCall(ctx, fetchImpl, 'POST', `/v1/payment_links/${id}`, { active: 'false' });
    ctx.db.prepare('UPDATE pay_links SET closed = 1 WHERE link_id = ?').run(id);
  }
}

interface PaidSession {
  id: string;
  payment_status?: string;
  amount_total?: number | null;
  currency?: string | null;
  created: number;
  client_reference_id?: string | null;
}

const DAY = 86_400_000;

/** Writes down every payment Stripe has for one link. Seeing one again changes nothing. */
async function readLink(
  ctx: Ctx,
  link: { link_id: string; checked_at: string | null },
  fetchImpl: typeof fetch,
): Promise<void> {
  const started = timestamp(ctx);
  // A page may be opened up to a day before it is paid.
  const since =
    link.checked_at === null
      ? {}
      : { 'created[gte]': String(Math.floor((Date.parse(link.checked_at) - 2 * DAY) / 1000)) };
  let after: string | undefined;
  do {
    const list = await stripeCall(ctx, fetchImpl, 'GET', '/v1/checkout/sessions', {
      payment_link: link.link_id,
      status: 'complete',
      limit: '100',
      ...since,
      ...(after === undefined ? {} : { starting_after: after }),
    });
    const sessions = Array.isArray(list.data) ? (list.data as PaidSession[]) : [];
    for (const s of sessions) {
      if (s.payment_status !== 'paid' || !s.amount_total || !s.currency) continue;
      const currency = s.currency.toUpperCase();
      ctx.db
        .prepare(
          `INSERT OR IGNORE INTO pay_sessions (session_id, ref, cents, currency, paid_at, seen_at, status)
           VALUES (?, ?, ?, ?, ?, ?, 'new')`,
        )
        .run(
          s.id,
          s.client_reference_id ?? null,
          fromStripeAmount(s.amount_total, currency),
          currency,
          new Date(Math.min(s.created * 1000, ctx.now().getTime())).toISOString(),
          started,
        );
    }
    after = list.has_more === true ? sessions.at(-1)?.id : undefined;
  } while (after !== undefined);
  ctx.db
    .prepare('UPDATE pay_links SET checked_at = ? WHERE link_id = ?')
    .run(started, link.link_id);
}

interface SessionRow {
  session_id: string;
  ref: string | null;
  cents: number;
  currency: string;
  paid_at: string;
  seen_at: string;
}
interface PaymentRow {
  id: string;
  ref: string;
  contact_id: string;
  price_id: string | null;
  booking_id: string | null;
  gathering_id: string | null;
  form_id: string | null;
  created_at: string;
  what: string;
  cents: number;
  currency: string;
  status: OnlinePayment['status'];
}

/** Puts one payment with the person it belongs to: an invoice that is paid, exactly once. */
function settle(ctx: Ctx, s: SessionRow): boolean {
  return ctx.db.transaction(() => {
    const done = () =>
      ctx.db
        .prepare("UPDATE pay_sessions SET status = 'done' WHERE session_id = ?")
        .run(s.session_id);
    const amount = priceLabel(s);
    const row = ctx.db.prepare('SELECT * FROM online_payments WHERE ref = ?').get(s.ref) as
      PaymentRow | undefined;
    if (row === undefined) {
      // The answer itself may still be on its way, or wait for a person to let it in.
      if (Date.parse(s.seen_at) > ctx.now().getTime() - DAY) return false;
      createTask(ctx, {
        title: `Someone paid ${amount} online, but SAM can't tell who`,
        details: `Look at the payment in Stripe (${s.session_id}). Record it on the right customer, or give it back.`,
        priority: 'high',
        dueAt: timestamp(ctx),
      });
      done();
      return false;
    }
    if (row.status === 'paid') {
      createTask(ctx, {
        title: `Paid twice: ${row.what} (${amount})`.slice(0, 200),
        details: `Give the second payment back in Stripe (${s.session_id}). SAM did not count it.`,
        contactId: row.contact_id,
        priority: 'high',
        dueAt: timestamp(ctx),
      });
      done();
      return false;
    }
    const offer = row.form_id === null ? undefined : listOffers(ctx).find((o) => o.formId === row.form_id); // prettier-ignore
    if (offer?.kind === 'gift') {
      giftFrom(ctx, offer, row, s);
      ctx.db
        .prepare(
          "UPDATE online_payments SET status = 'paid', cents = ?, currency = ?, paid_at = ? WHERE id = ?",
        )
        .run(s.cents, s.currency, s.paid_at, row.id);
      done();
      return true;
    }
    // shortcut: the invoice shows no tax of its own, add a tax rate to the price when asked for.
    const inv = issueInvoice(
      ctx,
      createInvoice(ctx, {
        contactId: row.contact_id,
        currency: s.currency,
        lines: [{ name: row.what, quantity: 1, unitPrice: s.cents / 100 }],
      }).id,
    );
    recordPayment(ctx, inv.id, {
      amount: s.cents / 100,
      method: 'stripe',
      reference: s.session_id,
      paidAt: s.paid_at,
    });
    ctx.db
      .prepare(
        `UPDATE online_payments SET status = 'paid', cents = ?, currency = ?, paid_at = ?, invoice_id = ?
         WHERE id = ?`,
      )
      .run(s.cents, s.currency, s.paid_at, inv.id, row.id);
    // The reference is in the web address, so less may have been paid: a person looks at that.
    if (offer !== undefined && s.currency === row.currency && s.cents >= row.cents) {
      addSale(ctx, offer, row.contact_id, inv.id, `online:${row.ref}`);
    }
    if (row.status !== 'waiting') {
      createTask(ctx, {
        title: `${amount} came in too late: ${row.what}`.slice(0, 200),
        details:
          row.status === 'released'
            ? 'The booking had lost its time because it was not paid. Give them another time, or give the money back on the invoice.'
            : 'It was cancelled before this was paid. Give the money back on the invoice, or talk to them.',
        contactId: row.contact_id,
        priority: 'high',
        dueAt: timestamp(ctx),
      });
    }
    // The reference is in the web address, so it can be used on the page of something cheaper.
    if (s.currency !== row.currency || s.cents < row.cents) {
      createTask(ctx, {
        title: `Paid ${amount} instead of ${priceLabel(row)}: ${row.what}`.slice(0, 200),
        details:
          'The price may have changed while they paid, or they used another pay page. Ask for the rest, or cancel it and give the money back on the invoice.',
        contactId: row.contact_id,
        priority: 'high',
        dueAt: timestamp(ctx),
      });
    }
    done();
    return true;
  })();
}

/** A gift card bought online, for as much as was paid, as they filled it in on the form. */
function giftFrom(ctx: Ctx, offer: Offer, row: PaymentRow, s: SessionRow): void {
  const said = ctx.db
    .prepare(
      `SELECT json_extract(properties, '$.answers') FROM events WHERE type = 'form.submitted' AND contact_id = ?
         AND json_extract(properties, '$.form') = ?
       ORDER BY abs(julianday(recorded_at) - julianday(?)) LIMIT 1`,
    )
    .pluck()
    .get(row.contact_id, row.form_id, row.created_at) as string | undefined;
  const a = JSON.parse(said ?? '{}') as Record<string, unknown>;
  const text = (k: string) => (typeof a[k] === 'string' ? a[k] : null);
  createGiftCard(
    ctx,
    {
      amount: s.cents / 100,
      contactId: row.contact_id,
      toName: text('gift_name'),
      toEmail: text('gift_email'),
      message: text('gift_message')?.slice(0, 1000) ?? null,
      sendOn: text('gift_day'),
      endsOn: giftCardEnd(ctx, offer.validDays),
    },
    `online:${row.ref}`,
  );
}

/** Bookings nobody paid for give their time back, once Stripe is certain about the full hour. */
function releaseBookings(ctx: Ctx): void {
  const until = new Date(ctx.now().getTime() - HOLD_MINUTES * 60_000).toISOString();
  const rows = ctx.db
    .prepare(
      `SELECT p.id, p.booking_id AS bookingId, p.created_at AS createdAt,
         (SELECT min(coalesce(l.checked_at, '')) FROM pay_links l WHERE l.price_id = p.price_id
            AND (l.retired_at IS NULL OR l.retired_at > p.created_at)) AS checked
       FROM online_payments p JOIN bookings b ON b.id = p.booking_id
       WHERE p.status = 'waiting' AND b.status = 'confirmed' AND p.created_at <= ?`,
    )
    .all(until) as { id: string; bookingId: string; createdAt: string; checked: string | null }[];
  for (const r of rows) {
    const end = new Date(Date.parse(r.createdAt) + HOLD_MINUTES * 60_000).toISOString();
    if (r.checked === null || r.checked < end) continue;
    ctx.db.transaction(() => {
      ctx.db.prepare("UPDATE online_payments SET status = 'released' WHERE id = ?").run(r.id);
      cancelBooking(ctx, r.bookingId, { reason: 'the deposit was not paid in time' });
    })();
  }
}

/** The page of Stripe where this person pays what they were asked for. */
function linkFor(ctx: Ctx, row: PaymentRow): string | null {
  const url = ctx.db
    .prepare('SELECT url FROM pay_links WHERE price_id = ? AND retired_at IS NULL')
    .pluck()
    .get(row.price_id) as string | undefined;
  return url === undefined ? null : `${url}?client_reference_id=${row.ref}`;
}

async function emailLink(ctx: Ctx, transport: EmailTransport, row: PaymentRow): Promise<void> {
  const url = linkFor(ctx, row);
  if (url === null) throw new SamError('CONFLICT', 'There is no pay page for this any more');
  const contact = getContact(ctx, row.contact_id);
  ctx.db.prepare('UPDATE online_payments SET email_at = NULL WHERE id = ?').run(row.id);
  await sendDocumentEmail(ctx, transport, {
    contactId: contact.id,
    subject: `Please pay: ${row.what}`,
    intro: [
      `Hi ${contact.firstName ?? 'there'},`,
      row.booking_id === null
        ? `${row.what} costs ${priceLabel(row)}. We have not seen your payment yet.`
        : `We keep your time for ${String(HOLD_MINUTES)} minutes from when you booked. Pay ${priceLabel(row)} to make it yours: ${row.what}.`,
      { label: `Pay ${priceLabel(row)} by card`, url },
    ],
    table: { text: '', html: '' },
    outro: ['Did you just pay? Then you can forget about this email.'],
  });
}

const waiting = (ctx: Ctx, id: string): PaymentRow => {
  const row = ctx.db.prepare('SELECT * FROM online_payments WHERE id = ?').get(id) as
    PaymentRow | undefined;
  if (row === undefined) throw notFound('Payment', id);
  if (row.status !== 'waiting') throw new SamError('CONFLICT', 'This is not waiting for a payment');
  return row;
};

/** A person emails someone the pay page. */
export async function sendPayRequest(
  ctx: Ctx,
  transport: EmailTransport,
  id: string,
): Promise<void> {
  await emailLink(ctx, transport, waiting(ctx, id));
}

/** Asks Stripe what was paid and does what follows from it. Safe to run as often as you like. */
export async function syncOnlinePayments(
  ctx: Ctx,
  transport: EmailTransport | null,
  fetchImpl: typeof fetch = fetch,
): Promise<{ paid: number; problems: string[] }> {
  if (!stripeStatus(ctx).connected) return { paid: 0, problems: [] };
  const problems: string[] = [];
  const attempt = async (work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  };
  const links = ctx.db
    .prepare(
      // A closed link is looked at until two days after it closed: a page someone had open works for one day.
      `SELECT link_id, checked_at FROM pay_links WHERE retired_at IS NULL OR checked_at IS NULL
         OR julianday(checked_at) < julianday(retired_at) + 2`,
    )
    .all() as {
    link_id: string;
    checked_at: string | null;
  }[];
  for (const l of links) await attempt(() => readLink(ctx, l, fetchImpl));
  let paid = 0;
  const sessions = ctx.db
    .prepare("SELECT * FROM pay_sessions WHERE status = 'new' ORDER BY paid_at, session_id")
    .all() as SessionRow[];
  for (const s of sessions) if (settle(ctx, s)) paid++;
  releaseBookings(ctx);
  if (transport !== null) {
    const ask = ctx.db
      .prepare(
        `SELECT p.* FROM online_payments p LEFT JOIN bookings b ON b.id = p.booking_id
         WHERE p.status = 'waiting' AND p.email_at <= ? AND (b.id IS NULL OR b.status = 'confirmed')
         ORDER BY p.created_at, p.id LIMIT 100`,
      )
      .all(timestamp(ctx)) as PaymentRow[];
    for (const row of ask) await attempt(() => emailLink(ctx, transport, row));
  }
  return { paid, problems };
}

/** What the screen shows for one form, event or booking page. */
export function onlinePayView(ctx: Ctx, target: unknown) {
  const t = checkTarget(target);
  const [column, id] = columnOf(t);
  const of =
    column === 'page_id'
      ? 'p.booking_id IN (SELECT id FROM bookings WHERE page_id = @id)'
      : `p.${column} = @id`;
  return {
    price: onlinePrice(ctx, t),
    currency: defaultCurrency(ctx),
    /** Stripe has its page for this price. */
    open: payPage(ctx, t) !== null,
    stripe: stripeStatus(ctx).connected,
    relay: relayCan(ctx, 'pays'),
    payments: ctx.db
      .prepare(
        `SELECT p.id, p.contact_id AS contactId, p.what, p.cents, p.currency, p.status, p.invoice_id AS invoiceId,
           p.created_at AS createdAt, p.paid_at AS paidAt,
           coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''), c.email, 'No name') AS name
         FROM online_payments p JOIN contacts c ON c.id = p.contact_id
         WHERE ${of} ORDER BY p.created_at DESC, p.id DESC LIMIT 200`,
      )
      .all({ id }) as OnlinePayment[],
  };
}
