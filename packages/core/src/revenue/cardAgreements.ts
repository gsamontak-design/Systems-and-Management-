import { z } from 'zod';
import type { EmailTransport } from '../channels/email.js';
import { createTask } from '../crm/activities.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError, isSamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { oldRelay } from '../relay/relay.js';
import { relayCan } from '../relay/relayCan.js';
import { verifyTrackingToken } from '../security/tracking.js';
import { cardStopUrl } from './cardNote.js';
import { needSettings, sendDocumentEmail } from './documents.js';
import { formatMoney, moneyInput, toCents } from './money.js';
import { getRecurringInvoice } from './recurring.js';
import { stripeCall, stripeStatus } from './stripe.js';

/**
 * A customer's agreement that a repeat invoice is paid from their card. They type the card on
 * Stripe's own page, next to the exact words they agree to; SAM keeps those words, the time, and
 * the most one payment may be, never the card. It ends when either side stops it.
 */
export interface CardAgreement {
  id: string;
  recurringId: string;
  contactId: string;
  status: 'asked' | 'active' | 'stopped';
  consent: string;
  maxCents: number;
  currency: string;
  cardLabel: string | null;
  askedAt: string;
  agreedAt: string | null;
  stoppedAt: string | null;
  stoppedBy: StoppedBy | null;
}
export type StoppedBy = 'customer' | 'team' | 'new card' | 'no answer' | 'finished';

export interface AgreementRow {
  id: string;
  recurring_id: string;
  contact_id: string;
  status: CardAgreement['status'];
  consent: string;
  max_cents: number;
  currency: string;
  customer_id: string;
  session_id: string | null;
  payment_method: string | null;
  card_label: string | null;
  asked_at: string;
  agreed_at: string | null;
  stopped_at: string | null;
  stopped_by: StoppedBy | null;
}

const fromRow = (r: AgreementRow): CardAgreement => ({
  id: r.id,
  recurringId: r.recurring_id,
  contactId: r.contact_id,
  status: r.status,
  consent: r.consent,
  maxCents: r.max_cents,
  currency: r.currency,
  cardLabel: r.card_label,
  askedAt: r.asked_at,
  agreedAt: r.agreed_at,
  stoppedAt: r.stopped_at,
  stoppedBy: r.stopped_by,
});

function agreementRow(ctx: Ctx, id: string): AgreementRow {
  const row = ctx.db.prepare('SELECT * FROM card_agreements WHERE id = ?').get(id) as
    AgreementRow | undefined;
  if (row === undefined) throw notFound('Card agreement', id);
  return row;
}

export const getCardAgreement = (ctx: Ctx, id: string): CardAgreement =>
  fromRow(agreementRow(ctx, id));

/** Every agreement, or those of one repeat invoice; newest first. */
export const listCardAgreements = (ctx: Ctx, recurringId?: string): CardAgreement[] =>
  (
    ctx.db
      .prepare(
        `SELECT * FROM card_agreements WHERE ? IS NULL OR recurring_id = ?
         ORDER BY asked_at DESC, id DESC`,
      )
      .all(recurringId ?? null, recurringId ?? null) as AgreementRow[]
  ).map(fromRow);

/** "every month", "every 3 months" */
const howOften = (every: number, unit: string) =>
  `every ${every === 1 ? unit : `${String(every)} ${unit}s`}`;

const askSchema = z
  .object({
    recurringId: z.string().min(1),
    /** The most one payment may be. */
    maxAmount: moneyInput.refine((n) => n > 0, 'must be more than 0'),
  })
  .strict();

/** Emails the customer a page of Stripe's where they save a card and agree. Nothing is charged. */
export async function askForCard(
  ctx: Ctx,
  transport: EmailTransport,
  input: z.input<typeof askSchema>,
  fetchImpl: typeof fetch = fetch,
): Promise<CardAgreement> {
  const v = parseInput(askSchema, input, 'card request');
  const settings = needSettings(ctx);
  const sub = getRecurringInvoice(ctx, v.recurringId);
  const contact = getContact(ctx, sub.contactId);
  const maxCents = toCents(v.maxAmount);
  const max = formatMoney(maxCents, sub.currency);
  if (!stripeStatus(ctx).connected) throw new SamError('VALIDATION', 'Connect Stripe first');
  if (sub.status !== 'active' && sub.status !== 'paused') {
    throw new SamError('CONFLICT', 'This repeat invoice has stopped');
  }
  if (!sub.autoSend) {
    throw new SamError(
      'VALIDATION',
      'Customers must get each invoice by email before their card is charged. Make a repeat invoice that is emailed by itself.',
    );
  }
  if (contact.email === null)
    throw new SamError('VALIDATION', 'This customer has no email address');
  if (maxCents < sub.amountCents) {
    throw new SamError(
      'VALIDATION',
      `The most one payment may be is less than an invoice costs now (${formatMoney(sub.amountCents, sub.currency)})`,
    );
  }
  const id = ctx.newId();
  // The customer must always have a page where they can stop.
  const stopUrl = cardStopUrl(ctx, { id, contactId: contact.id });
  if (stopUrl === null || !relayCan(ctx, 'cards')) {
    throw oldRelay('the page where customers stop automatic payments');
  }
  const consent =
    `I allow ${settings.businessName} to charge this card for the repeat invoice “${sub.name}”: ` +
    `at most ${max} for each invoice, one invoice ${howOften(sub.every, sub.unit)}, on the day it is due or soon after. ` +
    'The amount is what is owed on the invoice, which I get by email first. I can stop this at any time with the link in those emails.';
  const customer = await stripeCustomer(ctx, contact, fetchImpl);
  const session = await stripeCall(
    ctx,
    fetchImpl,
    'POST',
    '/v1/checkout/sessions',
    {
      mode: 'setup',
      customer,
      'payment_method_types[0]': 'card',
      success_url: `${(settings.publicBaseUrl ?? '').replace(/\/+$/, '')}/card/saved`,
      'custom_text[submit][message]': consent,
      'metadata[sam_card]': id,
    },
    `sam-card-${id}`,
  );
  if (typeof session.id !== 'string' || typeof session.url !== 'string') {
    throw new SamError('CONFLICT', 'Stripe did not return a page for the card');
  }
  const { id: sessionId, url } = session as { id: string; url: string };
  ctx.db.transaction(() => {
    const earlier = ctx.db
      .prepare("SELECT id FROM card_agreements WHERE recurring_id = ? AND status = 'asked'")
      .pluck()
      .get(sub.id) as string | undefined;
    if (earlier !== undefined) end(ctx, earlier, 'no answer');
    ctx.db
      .prepare(
        `INSERT INTO card_agreements (id, recurring_id, contact_id, status, consent, max_cents, currency,
           customer_id, session_id, asked_at) VALUES (?, ?, ?, 'asked', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        sub.id,
        contact.id,
        consent,
        maxCents,
        sub.currency,
        customer,
        sessionId,
        timestamp(ctx),
      );
  })();
  await sendDocumentEmail(ctx, transport, {
    contactId: contact.id,
    subject: `Pay “${sub.name}” by card automatically`,
    intro: [
      `Hi ${contact.firstName ?? 'there'},`,
      `You can have your invoices for “${sub.name}” paid from your card by themselves, at most ${max} for each invoice, one invoice ${howOften(sub.every, sub.unit)}. You type your card on a page of Stripe, the payment company. ${settings.businessName} never sees the card number.`,
      { label: 'Save my card', url },
    ],
    table: { text: '', html: '' },
    outro: [
      'Nothing is charged now, and you get each invoice by email before it is paid. You can stop at any time.',
      'The link works for 24 hours. If it has run out, reply to this email to get a new one.',
    ],
  });
  return getCardAgreement(ctx, id);
}

/** Stripe does not have this (any more). Anything else that goes wrong is tried again. */
export const goneAtStripe = (error: unknown): boolean =>
  isSamError(error) && [400, 404].includes(Number(error.details?.stripeStatus));

export async function stripeCustomer(
  ctx: Ctx,
  contact: { id: string; email: string | null },
  fetchImpl: typeof fetch,
): Promise<string> {
  const had = ctx.db
    .prepare(
      `SELECT customer_id FROM (SELECT customer_id, contact_id, asked_at, id FROM card_agreements
         UNION ALL SELECT customer_id, contact_id, asked_at, booking_id FROM booking_cards)
       WHERE contact_id = ? ORDER BY asked_at DESC, id DESC LIMIT 1`,
    )
    .pluck()
    .get(contact.id) as string | undefined;
  if (had !== undefined) {
    try {
      const known = await stripeCall(ctx, fetchImpl, 'GET', `/v1/customers/${had}`, {});
      if (known.deleted !== true) return had;
    } catch (error) {
      // Of another Stripe account, from before the key was changed.
      if (!goneAtStripe(error)) throw error;
    }
  }
  const made = await stripeCall(ctx, fetchImpl, 'POST', '/v1/customers', {
    email: contact.email ?? '',
    'metadata[sam_contact]': contact.id,
  });
  if (typeof made.id !== 'string')
    throw new SamError('CONFLICT', 'Stripe did not answer as expected');
  return made.id;
}

/** Ends an agreement and has Stripe forget the card. */
function end(ctx: Ctx, id: string, by: StoppedBy): void {
  const row = agreementRow(ctx, id);
  if (row.status === 'stopped') return;
  if (row.payment_method !== null) {
    ctx.db
      .prepare('INSERT OR IGNORE INTO cards_to_forget (payment_method) VALUES (?)')
      .run(row.payment_method);
  }
  ctx.db
    .prepare(
      `UPDATE card_agreements SET status = 'stopped', stopped_at = ?, stopped_by = ?, payment_method = NULL
       WHERE id = ?`,
    )
    .run(timestamp(ctx), by, id);
}

/** Nothing is charged after this. Open invoices stay, to be paid another way. */
export function stopCardAgreement(ctx: Ctx, id: string, by: StoppedBy = 'team'): CardAgreement {
  return ctx.db.transaction(() => {
    const row = agreementRow(ctx, id);
    if (row.status === 'stopped') return fromRow(row);
    end(ctx, id, by);
    const sub = getRecurringInvoice(ctx, row.recurring_id);
    recordEvent(ctx, {
      type: 'card.stopped',
      contactId: row.contact_id,
      source: 'system',
      properties: { name: sub.name, by },
    });
    if (by === 'customer') {
      createTask(ctx, {
        title: `“${sub.name}” is no longer paid by card by itself`,
        details:
          'The customer stopped automatic card payments. Ask how they want to pay, or send open invoices with a pay link.',
        contactId: row.contact_id,
        dueAt: ctx.now().toISOString(),
      });
    }
    return getCardAgreement(ctx, id);
  })();
}

/** The customer pressed stop on the page behind the link in their emails. */
export function stopCardByToken(ctx: Ctx, token: string): void {
  const p = verifyTrackingToken(ctx, token);
  if (p?.kind !== 'card') throw new SamError('VALIDATION', 'Not a genuine link');
  stopCardAgreement(ctx, p.messageId, 'customer');
}

interface SetupSession {
  status?: string;
  setup_intent?: {
    status?: string;
    latest_attempt?: { created?: number } | null;
    payment_method?: { id?: string; card?: { brand?: string; last4?: string } } | null;
  } | null;
}

/** "Visa ending 4242", from what Stripe says about the card. */
export function cardLabel(card: { brand?: string; last4?: string } | undefined): string {
  const brand = (card?.brand ?? 'card').replaceAll('_', ' ').slice(0, 30);
  const end4 = /^\d{4}$/.test(card?.last4 ?? '') ? ` ending ${card?.last4 ?? ''}` : '';
  return `${brand.charAt(0).toUpperCase()}${brand.slice(1)}${end4}`;
}

/** Looks whether customers who were asked have saved their card, and lets Stripe forget old ones. */
export async function checkCardAgreements(
  ctx: Ctx,
  fetchImpl: typeof fetch,
): Promise<{ saved: number }> {
  for (const pm of ctx.db
    .prepare('SELECT payment_method FROM cards_to_forget')
    .pluck()
    .all() as string[]) {
    try {
      await stripeCall(ctx, fetchImpl, 'POST', `/v1/payment_methods/${pm}/detach`, {});
    } catch (error) {
      if (!goneAtStripe(error)) throw error;
    }
    ctx.db.prepare('DELETE FROM cards_to_forget WHERE payment_method = ?').run(pm);
  }
  let saved = 0;
  const asked = ctx.db
    .prepare("SELECT * FROM card_agreements WHERE status = 'asked' ORDER BY asked_at, id")
    .all() as AgreementRow[];
  for (const a of asked) {
    const s: SetupSession = await stripeCall(
      ctx,
      fetchImpl,
      'GET',
      `/v1/checkout/sessions/${encodeURIComponent(a.session_id ?? '')}`,
      { 'expand[0]': 'setup_intent.payment_method', 'expand[1]': 'setup_intent.latest_attempt' },
    ).catch((error: unknown) => {
      if (goneAtStripe(error)) return { status: 'expired' };
      throw error;
    });
    const pm = s.setup_intent?.payment_method;
    if (s.status === 'complete' && s.setup_intent?.status === 'succeeded' && pm?.id !== undefined) {
      const at = s.setup_intent.latest_attempt?.created;
      agree(ctx, a.id, pm.id, cardLabel(pm.card), at === undefined ? null : new Date(at * 1000));
      saved++;
    } else if (s.status === 'expired') {
      ctx.db.transaction(() => {
        end(ctx, a.id, 'no answer');
      })();
    }
  }
  return { saved };
}

function agree(ctx: Ctx, id: string, paymentMethod: string, label: string, at: Date | null): void {
  ctx.db.transaction(() => {
    const row = agreementRow(ctx, id);
    // Stopped or asked again while Stripe answered.
    if (row.status !== 'asked') return;
    const now = ctx.now();
    const old = ctx.db
      .prepare("SELECT id FROM card_agreements WHERE recurring_id = ? AND status = 'active'")
      .pluck()
      .get(row.recurring_id) as string | undefined;
    if (old !== undefined) end(ctx, old, 'new card');
    ctx.db
      .prepare(
        `UPDATE card_agreements SET status = 'active', payment_method = ?, card_label = ?, agreed_at = ?
         WHERE id = ?`,
      )
      .run(paymentMethod, label, (at === null || at > now ? now : at).toISOString(), id);
    recordEvent(ctx, {
      type: 'card.saved',
      contactId: row.contact_id,
      source: 'system',
      properties: {
        name: getRecurringInvoice(ctx, row.recurring_id).name,
        card: label,
        most: formatMoney(row.max_cents, row.currency),
        agreedTo: row.consent,
      },
    });
  })();
}
