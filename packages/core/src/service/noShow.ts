import type { EmailTransport } from '../channels/email.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound } from '../crm/validation.js';
import { SamError, isSamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { relayCan } from '../relay/relayCan.js';
import { cardLabel, goneAtStripe, stripeCustomer } from '../revenue/cardAgreements.js';
import { needSettings, sendDocumentEmail } from '../revenue/documents.js';
import {
  createInvoice,
  getInvoice,
  invoiceLabel,
  issueInvoice,
  recordPayment,
} from '../revenue/invoices.js';
import { defaultCurrency, formatMoney } from '../revenue/money.js';
import { fromStripeAmount, stripeCall, stripeStatus, toStripeAmount } from '../revenue/stripe.js';
import { formatBookingTime, getBooking, type Booking } from './booking.js';
import { getBookingMore } from './bookingMore.js';

/**
 * The fee for not showing up. After booking, the customer gets a page of Stripe's to save a card
 * next to the exact words they agree to. Nothing is charged until a person here says that they
 * did not come and presses charge. The card is forgotten some days after the visit.
 */
export interface BookingCard {
  bookingId: string;
  status: 'asked' | 'saved' | 'charging' | 'charged' | 'failed' | 'over';
  consent: string;
  cents: number;
  currency: string;
  cardLabel: string | null;
  problem: string | null;
  invoiceId: string | null;
  agreedAt: string | null;
}
type Row = BookingCard & {
  contactId: string;
  customerId: string;
  sessionId: string;
  paymentMethod: string | null;
};
const CARD = `SELECT booking_id AS bookingId, contact_id AS contactId, status, consent, cents, currency,
  customer_id AS customerId, session_id AS sessionId, payment_method AS paymentMethod, card_label AS cardLabel,
  problem, invoice_id AS invoiceId, agreed_at AS agreedAt FROM booking_cards`;
const KEEP_DAYS = 14;
const DAY = 86_400_000;

const rowOf = (ctx: Ctx, bookingId: string) =>
  ctx.db.prepare(`${CARD} WHERE booking_id = ?`).get(bookingId) as Row | undefined;
function cardOf(ctx: Ctx, bookingId: string): Row {
  const row = rowOf(ctx, bookingId);
  if (row === undefined) throw notFound('Card for booking', bookingId);
  return row;
}
const shown = (r: Row): BookingCard => ({
  bookingId: r.bookingId,
  status: r.status,
  consent: r.consent,
  cents: r.cents,
  currency: r.currency,
  cardLabel: r.cardLabel,
  problem: r.problem,
  invoiceId: r.invoiceId,
  agreedAt: r.agreedAt,
});

export const listBookingCards = (ctx: Ctx): BookingCard[] =>
  (ctx.db.prepare(`${CARD} ORDER BY asked_at DESC LIMIT 1000`).all() as Row[]).map(shown);

/** Asks new customers for their card, sees who saved one, and forgets cards no longer needed. */
export async function runBookingCards(
  ctx: Ctx,
  transport: EmailTransport | null,
  fetchImpl: typeof fetch = fetch,
): Promise<{ asked: number; saved: number; problems: string[] }> {
  const done = { asked: 0, saved: 0, problems: [] as string[] };
  if (!stripeStatus(ctx).connected) return done;
  const attempt = async (work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      done.problems.push(error instanceof Error ? error.message : String(error));
    }
  };
  if (transport !== null && relayCan(ctx, 'cards')) {
    const due = ctx.db
      .prepare(
        `SELECT b.id FROM bookings b JOIN booking_more m ON m.page_id = b.page_id JOIN contacts c ON c.id = b.contact_id
         WHERE b.status = 'confirmed' AND b.starts_at > ? AND m.no_show_cents IS NOT NULL AND c.email IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM booking_cards k WHERE k.booking_id = b.id)
         ORDER BY b.starts_at LIMIT 50`,
      )
      .pluck()
      .all(timestamp(ctx)) as string[];
    for (const id of due) {
      await attempt(async () => {
        await ask(ctx, transport, getBooking(ctx, id), fetchImpl);
        done.asked++;
      });
    }
  }
  for (const r of ctx.db.prepare(`${CARD} WHERE status = 'asked'`).all() as Row[]) {
    await attempt(async () => {
      if (await look(ctx, r, fetchImpl)) done.saved++;
    });
  }
  // One whose answer never came is asked about again; Stripe charges it once at most.
  for (const r of ctx.db.prepare(`${CARD} WHERE status = 'charging'`).all() as Row[]) {
    await attempt(async () => {
      await charge(ctx, transport, r, fetchImpl);
    });
  }
  forget(ctx);
  return done;
}

async function ask(
  ctx: Ctx,
  transport: EmailTransport,
  b: Booking,
  fetchImpl: typeof fetch,
): Promise<void> {
  const settings = needSettings(ctx);
  const more = getBookingMore(ctx, b.pageId);
  const cents = more.noShowCents ?? 0;
  const currency = defaultCurrency(ctx);
  const contact = getContact(ctx, b.contactId ?? '');
  const fee = formatMoney(cents, currency);
  const when = formatBookingTime(b.startsAt, settings.timezone ?? 'UTC');
  const free =
    more.freeCancelHours === 0
      ? 'cancel before it starts'
      : `cancel at least ${String(more.freeCancelHours)} hours before it starts`;
  const consent =
    `I allow ${settings.businessName} to charge this card ${fee}, once, if I do not come to my booking “${b.title}” on ${when} ` +
    `and did not ${free}. Nothing is charged now, and nothing if I come.`;
  const customer = await stripeCustomer(ctx, contact, fetchImpl);
  const s = await stripeCall(
    ctx,
    fetchImpl,
    'POST',
    '/v1/checkout/sessions',
    {
      mode: 'setup',
      customer,
      'payment_method_types[0]': 'card',
      success_url: `${(settings.publicBaseUrl ?? '').replace(/\/+$/, '')}/card/saved`,
      'custom_text[submit][message]': consent.slice(0, 1200),
      'metadata[sam_booking]': b.id,
    },
    `sam-booking-card-${b.id}`,
  );
  if (typeof s.id !== 'string' || typeof s.url !== 'string') {
    throw new SamError('CONFLICT', 'Stripe did not return a page for the card');
  }
  ctx.db
    .prepare(
      `INSERT INTO booking_cards (booking_id, contact_id, status, consent, cents, currency, customer_id, session_id, asked_at)
       VALUES (?, ?, 'asked', ?, ?, ?, ?, ?, ?)`,
    )
    .run(b.id, contact.id, consent, cents, currency, customer, s.id, timestamp(ctx));
  await sendDocumentEmail(ctx, transport, {
    contactId: contact.id,
    subject: `Save your card for your booking on ${when}`,
    intro: [
      `Hi ${contact.firstName ?? 'there'},`,
      `We keep ${when} for you. Not coming costs ${fee}, unless you ${free}. Please save a card for that. You type it on a page of Stripe, the payment company; we never see the number.`,
      { label: 'Save my card', url: s.url },
    ],
    table: { text: '', html: '' },
    outro: ['Nothing is charged now, and nothing if you come. The link works for 24 hours.'],
  });
}

interface Setup {
  status?: string;
  setup_intent?: {
    status?: string;
    payment_method?: { id?: string; card?: { brand?: string; last4?: string } } | null;
  } | null;
}
const set = (ctx: Ctx, id: string, status: BookingCard['status'], problem: string | null) =>
  ctx.db
    .prepare('UPDATE booking_cards SET status = ?, problem = ? WHERE booking_id = ?')
    .run(status, problem, id);

async function look(ctx: Ctx, r: Row, fetchImpl: typeof fetch): Promise<boolean> {
  const s: Setup = await stripeCall(
    ctx,
    fetchImpl,
    'GET',
    `/v1/checkout/sessions/${encodeURIComponent(r.sessionId)}`,
    { 'expand[0]': 'setup_intent.payment_method' },
  ).catch((error: unknown) => {
    if (goneAtStripe(error)) return { status: 'expired' };
    throw error;
  });
  const pm = s.setup_intent?.payment_method;
  if (s.status === 'complete' && s.setup_intent?.status === 'succeeded' && pm?.id !== undefined) {
    ctx.db
      .prepare(
        "UPDATE booking_cards SET status = 'saved', payment_method = ?, card_label = ?, agreed_at = ? WHERE booking_id = ?",
      )
      .run(pm.id, cardLabel(pm.card), timestamp(ctx), r.bookingId);
    recordEvent(ctx, {
      type: 'card.saved',
      contactId: r.contactId,
      source: 'system',
      properties: {
        name: getBooking(ctx, r.bookingId).title,
        card: cardLabel(pm.card),
        most: formatMoney(r.cents, r.currency),
        agreedTo: r.consent,
      },
    });
    return true;
  }
  if (s.status === 'expired') set(ctx, r.bookingId, 'over', 'no card was saved in time');
  return false;
}

/** Cards of visits long over, or cancelled in time, are forgotten by Stripe too. */
function forget(ctx: Ctx): void {
  const old = new Date(ctx.now().getTime() - KEEP_DAYS * DAY).toISOString();
  const rows = ctx.db
    .prepare(
      `${CARD} WHERE payment_method IS NOT NULL AND status IN ('saved', 'charged', 'failed')`,
    )
    .all() as Row[];
  for (const r of rows) {
    const b = getBooking(ctx, r.bookingId);
    if (b.endsAt > old && !(b.status === 'cancelled' && !cancelledLate(ctx, b))) continue;
    ctx.db.transaction(() => {
      ctx.db
        .prepare('INSERT OR IGNORE INTO cards_to_forget (payment_method) VALUES (?)')
        .run(r.paymentMethod);
      ctx.db
        .prepare('UPDATE booking_cards SET payment_method = NULL WHERE booking_id = ?')
        .run(r.bookingId);
      if (r.status === 'saved') set(ctx, r.bookingId, 'over', null);
    })();
  }
}

/** Cancelled by the customer, too late for it to be free. */
export function cancelledLate(ctx: Ctx, b: Booking): boolean {
  if (b.status !== 'cancelled' || b.cancelledAt === null) return false;
  const by = ctx.db
    .prepare(
      `SELECT json_extract(properties, '$.by') FROM events WHERE type = 'booking.cancelled'
         AND contact_id = ? AND json_extract(properties, '$.bookingId') = ?`,
    )
    .pluck()
    .get(b.contactId, b.id);
  const free = getBookingMore(ctx, b.pageId).freeCancelHours * 3_600_000;
  return by === 'customer' && Date.parse(b.cancelledAt) > Date.parse(b.startsAt) - free;
}

/** Writes down that a customer did not come (or did after all). Charges nothing. */
export function markNoShow(ctx: Ctx, id: string, missed: boolean): Booking {
  const b = getBooking(ctx, id);
  if (missed && b.status === 'confirmed' && b.startsAt > timestamp(ctx)) {
    throw new SamError('CONFLICT', 'This booking has not started yet');
  }
  if (!missed && ['charging', 'charged'].includes(rowOf(ctx, id)?.status ?? '')) {
    throw new SamError('CONFLICT', 'The fee was charged. Give it back on its invoice first.');
  }
  ctx.db
    .prepare('UPDATE bookings SET no_show_at = ? WHERE id = ?')
    .run(missed ? timestamp(ctx) : null, id);
  if (missed && b.noShowAt === null && b.contactId !== null) {
    recordEvent(ctx, {
      type: 'booking.missed',
      contactId: b.contactId,
      source: 'user',
      properties: { bookingId: b.id, startsAt: b.startsAt },
    });
  }
  return getBooking(ctx, id);
}

/** A person decided to charge the fee. Makes an invoice, charges the card once, sends a receipt. */
export async function chargeNoShow(
  ctx: Ctx,
  transport: EmailTransport | null,
  id: string,
  fetchImpl: typeof fetch = fetch,
): Promise<BookingCard> {
  const b = getBooking(ctx, id);
  const r = rowOf(ctx, id);
  if (r === undefined || r.status === 'asked' || r.status === 'over') {
    throw new SamError('CONFLICT', 'This customer has not saved a card for this booking');
  }
  if (r.status === 'charged') return shown(r);
  if (b.noShowAt === null && !cancelledLate(ctx, b)) {
    throw new SamError('CONFLICT', 'First say that the customer did not come');
  }
  if (r.paymentMethod === null) throw new SamError('CONFLICT', 'The saved card was forgotten');
  if (r.status === 'failed') {
    throw new SamError('CONFLICT', 'The bank said no already. Send the invoice instead.');
  }
  ctx.db.transaction(() => {
    if (r.invoiceId === null) {
      const inv = issueInvoice(
        ctx,
        createInvoice(ctx, {
          contactId: r.contactId,
          currency: r.currency,
          lines: [{ name: `Fee for the missed ${b.title}`.slice(0, 200), quantity: 1, unitPrice: r.cents / 100 }], // prettier-ignore
        }).id,
      );
      ctx.db
        .prepare('UPDATE booking_cards SET invoice_id = ? WHERE booking_id = ?')
        .run(inv.id, id);
    }
    set(ctx, id, 'charging', null);
  })();
  await charge(ctx, transport, cardOf(ctx, id), fetchImpl);
  return shown(cardOf(ctx, id));
}

interface Intent {
  id: string;
  status: string;
  amount: number;
  metadata?: Record<string, string> | null;
}

async function charge(
  ctx: Ctx,
  transport: EmailTransport | null,
  r: Row,
  fetchImpl: typeof fetch,
): Promise<void> {
  const inv = getInvoice(ctx, r.invoiceId ?? '');
  // Stripe forgets idempotency keys after a day, so it is asked first.
  const list = await stripeCall(ctx, fetchImpl, 'GET', '/v1/payment_intents', {
    customer: r.customerId,
    limit: '100',
  });
  let intent = (Array.isArray(list.data) ? (list.data as Intent[]) : []).find(
    (p) =>
      p.metadata?.sam_booking === r.bookingId && ['succeeded', 'processing'].includes(p.status),
  );
  if (intent === undefined) {
    try {
      intent = (await stripeCall(
        ctx,
        fetchImpl,
        'POST',
        '/v1/payment_intents',
        {
          amount: String(toStripeAmount(r.cents, r.currency)),
          currency: r.currency.toLowerCase(),
          customer: r.customerId,
          payment_method: r.paymentMethod ?? '',
          'payment_method_types[0]': 'card',
          off_session: 'true',
          confirm: 'true',
          description: `${needSettings(ctx).businessName} invoice ${invoiceLabel(inv)}`,
          'metadata[sam_invoice]': inv.id,
          'metadata[sam_booking]': r.bookingId,
        },
        `sam-no-show-${r.bookingId}`,
      )) as unknown as Intent;
    } catch (error) {
      const status = isSamError(error) ? Number(error.details?.stripeStatus) : 0;
      // Anything else may have gone through: it stays open and is looked up at the next turn.
      if (![400, 402, 404].includes(status)) throw error;
      set(ctx, r.bookingId, 'failed', error instanceof Error ? error.message : String(error));
      return;
    }
  }
  if (intent.status === 'processing') return;
  if (intent.status !== 'succeeded') {
    set(ctx, r.bookingId, 'failed', 'the bank wants the customer to confirm it');
    return;
  }
  ctx.db.transaction(() => {
    if (inv.status === 'open') {
      recordPayment(ctx, inv.id, {
        amount: Math.min(fromStripeAmount(intent.amount, r.currency), inv.balanceCents) / 100,
        method: 'stripe',
        reference: intent.id,
      });
    }
    set(ctx, r.bookingId, 'charged', null);
  })();
  if (transport === null) return;
  await sendDocumentEmail(ctx, transport, {
    contactId: r.contactId,
    subject: `Receipt: ${formatMoney(r.cents, r.currency)} for a missed booking`,
    intro: [
      `We charged ${formatMoney(r.cents, r.currency)} to your card (${r.cardLabel ?? 'saved card'}), because you did not come to your booking. This is what you agreed to:`,
      `“${r.consent}”`,
    ],
    table: { text: '', html: '' },
    outro: [`Invoice ${invoiceLabel(inv)}, paid. Is this wrong? Just reply to this email.`],
  }).catch(() => undefined); // The charge stands even when the receipt can not go out.
}
