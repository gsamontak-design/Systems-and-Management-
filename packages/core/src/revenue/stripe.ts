import { z } from 'zod';
import { createTask } from '../crm/activities.js';
import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { readSecret, saveSecret } from '../security/secretBox.js';
import { getSettings } from '../settings/settings.js';
import {
  getInvoice,
  invoiceLabel,
  issueInvoice,
  listInvoices,
  paymentLinkId,
  recordPayment,
  rightPaymentLink,
  setPaymentLink,
  type Invoice,
} from './invoices.js';
import { getPayWays, payTypes } from './payWays.js';

/**
 * Card payments through the business's own Stripe account: each invoice gets a Stripe
 * payment link for what's owed, and SAM checks Stripe for completed payments (no webhook
 * or server needed, so it works while the app is only open now and then).
 */
const ACCOUNT_KEY = 'stripe_account';
const API = 'https://api.stripe.com';
/** The API version these calls were written for (ad-hoc prices on payment links). */
const STRIPE_VERSION = '2025-07-30.basil';

const accountSchema = z
  .object({
    /**
     * A secret key, or better a restricted key ("rk_") allowed to write Payment Links and
     * read Checkout Sessions (and write Refunds, to send money back; for saved cards, see
     * explainStripeError).
     */
    secretKey: z
      .string()
      .trim()
      .regex(/^(sk|rk)_(test|live)_[A-Za-z0-9]{10,}$/, 'paste the key that starts with sk_ or rk_'),
  })
  .strict();
export type StripeAccount = z.infer<typeof accountSchema>;

export function saveStripeAccount(ctx: Ctx, input: StripeAccount): { live: boolean } {
  const v = parseInput(accountSchema, input, 'Stripe key');
  saveSecret(ctx, ACCOUNT_KEY, JSON.stringify(v));
  return { live: v.secretKey.includes('_live_') };
}

/** Whether Stripe is connected, and in test or live mode. The key itself never leaves here. */
export function stripeStatus(ctx: Ctx): { connected: false } | { connected: true; live: boolean } {
  const key = stripeKey(ctx);
  return key === null ? { connected: false } : { connected: true, live: key.includes('_live_') };
}

function stripeKey(ctx: Ctx): string | null {
  const saved = readSecret(ctx, ACCOUNT_KEY);
  return saved === null ? null : (JSON.parse(saved) as StripeAccount).secretKey;
}

/** Currencies Stripe counts in whole units (no cents). */
const ZERO_DECIMAL = new Set([
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'JPY',
  'KMF',
  'KRW',
  'MGA',
  'PYG',
  'RWF',
  'UGX',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
]);
/** Currencies Stripe counts in thousandths. */
const THREE_DECIMAL = new Set(['BHD', 'JOD', 'KWD', 'OMR', 'TND']);

/** SAM's cents to Stripe's smallest unit, and back. */
export function toStripeAmount(cents: number, currency: string): number {
  if (ZERO_DECIMAL.has(currency)) return Math.round(cents / 100);
  if (THREE_DECIMAL.has(currency)) return cents * 10;
  return cents;
}
export function fromStripeAmount(amount: number, currency: string): number {
  if (ZERO_DECIMAL.has(currency)) return amount * 100;
  if (THREE_DECIMAL.has(currency)) return Math.round(amount / 10);
  return amount;
}

/** Plain words for Stripe's errors. */
export function explainStripeError(status: number, message: string | undefined): string {
  if (status === 401)
    return 'Stripe did not accept the key. Check it in Stripe under Developers > API keys.';
  if (status === 403) {
    return 'The Stripe key is not allowed to do this. Give it Payment Links (write) and Checkout Sessions (read), and Refunds (write) to send money back. For automatic card payments it also needs Customers, Checkout Sessions, PaymentIntents and PaymentMethods (write), and SetupIntents (read).';
  }
  if (status === 429) return 'Stripe asked SAM to slow down. Try again in a minute.';
  return `Stripe said: ${message ?? `error ${String(status)}`}`;
}

/** One call to Stripe. The same `idempotencyKey` never does a thing twice. */
export async function stripeCall(
  ctx: Ctx,
  fetchImpl: typeof fetch,
  method: 'GET' | 'POST',
  path: string,
  params: Record<string, string>,
  idempotencyKey?: string,
): Promise<Record<string, unknown>> {
  const key = stripeKey(ctx);
  if (key === null) throw new SamError('VALIDATION', 'Connect Stripe first');
  const query = new URLSearchParams(params).toString();
  let res: Response;
  try {
    res = await fetchImpl(method === 'GET' ? `${API}${path}?${query}` : `${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        'Stripe-Version': STRIPE_VERSION,
        ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...(idempotencyKey === undefined ? {} : { 'Idempotency-Key': idempotencyKey }),
      },
      ...(method === 'POST' ? { body: query } : {}),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new SamError('CONFLICT', 'Could not reach Stripe. Check the internet connection.', {
      cause: error,
    });
  }
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const e = body.error as
      { message?: string; code?: string; payment_intent?: { id?: string } } | undefined;
    throw new SamError('CONFLICT', explainStripeError(res.status, e?.message), {
      details: {
        stripeStatus: res.status,
        ...(e?.code === undefined ? {} : { stripeCode: e.code }),
        ...(e?.payment_intent?.id === undefined ? {} : { paymentIntent: e.payment_intent.id }),
      },
    });
  }
  return body;
}

/**
 * Makes (or reuses) a Stripe payment link for what's still owed on an invoice, issuing a
 * draft first. A link for an older amount is switched off, so nobody pays the wrong sum.
 */
export async function createPaymentLink(
  ctx: Ctx,
  invoiceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Invoice> {
  const before = getInvoice(ctx, invoiceId);
  if (before.status === 'paid' || before.status === 'void') {
    throw new SamError('CONFLICT', `${invoiceLabel(before)} is ${before.status}`);
  }
  if (chargingCard(ctx, invoiceId)) {
    throw new SamError('CONFLICT', 'The saved card is being charged for this. Look again soon.');
  }
  const inv = issueInvoice(ctx, invoiceId);
  const amount = toStripeAmount(inv.balanceCents, inv.currency);
  const ways = getPayWays(ctx);
  const types = payTypes(ways, inv.balanceCents, inv.currency);
  const waysKey = ways === null ? '' : [...(types ?? []), ...ways.tips].join(' ');
  const oldId = paymentLinkId(ctx, inv.id);
  if (oldId !== null && inv.paymentLinkUrl !== null) {
    const old = await stripeCall(ctx, fetchImpl, 'GET', `/v1/payment_links/${oldId}`, {});
    if (old.active === true && old.metadata !== null && typeof old.metadata === 'object') {
      const meta = old.metadata as Record<string, unknown>;
      if (meta.sam_amount === String(amount) && (meta.sam_ways ?? '') === waysKey) {
        const same = { id: oldId, url: inv.paymentLinkUrl, cents: inv.balanceCents };
        if (rightPaymentLink(ctx, inv) === null) setPaymentLink(ctx, inv.id, same);
        return getInvoice(ctx, inv.id);
      }
    }
  }
  const business = getSettings(ctx)?.businessName ?? 'Invoice';
  const tips = await tipItems(ctx, fetchImpl, inv, ways?.tips ?? []);
  const link = await stripeCall(ctx, fetchImpl, 'POST', '/v1/payment_links', {
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': inv.currency.toLowerCase(),
    'line_items[0][price_data][unit_amount]': String(amount),
    'line_items[0][price_data][product_data][name]': `${business} invoice ${invoiceLabel(inv)}`,
    'restrictions[completed_sessions][limit]': '1',
    'metadata[sam_invoice]': inv.id,
    'metadata[sam_amount]': String(amount),
    ...(waysKey === '' ? {} : { 'metadata[sam_ways]': waysKey }),
    ...Object.fromEntries((types ?? []).map((t, i) => [`payment_method_types[${String(i)}]`, t])),
    ...tips,
  });
  if (typeof link.id !== 'string' || typeof link.url !== 'string') {
    throw new SamError('CONFLICT', 'Stripe did not return a payment link');
  }
  // Payments made on the old link still count: they are checked before it is replaced.
  if (oldId !== null) await syncInvoice(ctx, fetchImpl, inv.id, oldId);
  setPaymentLink(ctx, inv.id, { id: link.id, url: link.url, cents: inv.balanceCents });
  if (oldId !== null) await deactivate(ctx, fetchImpl, oldId);
  return getInvoice(ctx, inv.id);
}

/** The tips a customer can add on Stripe's page, as items they may choose. */
async function tipItems(
  ctx: Ctx,
  fetchImpl: typeof fetch,
  inv: Invoice,
  tips: number[],
): Promise<Record<string, string>> {
  const items: Record<string, string> = {};
  for (const [i, percent] of tips.entries()) {
    const cents = Math.round((inv.balanceCents * percent) / 100);
    const amount = toStripeAmount(cents, inv.currency);
    if (amount <= 0) continue;
    const price = await stripeCall(ctx, fetchImpl, 'POST', '/v1/prices', {
      currency: inv.currency.toLowerCase(),
      unit_amount: String(amount),
      'product_data[name]': `Tip ${String(percent)}%`,
    });
    items[`optional_items[${String(i)}][price]`] = String(price.id);
    items[`optional_items[${String(i)}][quantity]`] = '1';
  }
  return items;
}

/** Whether a saved card is being charged for an invoice right now (see cardCharges.ts). */
const chargingCard = (ctx: Ctx, invoiceId: string): boolean =>
  ctx.db
    .prepare("SELECT 1 FROM card_charges WHERE invoice_id = ? AND status = 'sending'")
    .get(invoiceId) !== undefined;

/**
 * Before a saved card is charged: makes sure nobody can still pay the invoice's pay link, and
 * records what was paid on it. Throws when that is not certain, so nothing is charged then.
 */
export async function closePaymentLink(
  ctx: Ctx,
  invoiceId: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  const linkId = paymentLinkId(ctx, invoiceId);
  if (linkId === null) return;
  await stripeCall(ctx, fetchImpl, 'POST', `/v1/payment_links/${linkId}`, { active: 'false' });
  // A payment page someone has open would still work.
  const open = await stripeCall(ctx, fetchImpl, 'GET', '/v1/checkout/sessions', {
    payment_link: linkId,
    status: 'open',
    limit: '100',
  });
  for (const s of Array.isArray(open.data) ? (open.data as Session[]) : []) {
    await stripeCall(ctx, fetchImpl, 'POST', `/v1/checkout/sessions/${s.id}/expire`, {});
  }
  await syncInvoice(ctx, fetchImpl, invoiceId, linkId);
  setPaymentLink(ctx, invoiceId, null);
}

/** After a credit note: the old pay link asks for too much, so it is switched off at Stripe. */
export async function retirePaymentLink(
  ctx: Ctx,
  invoiceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const linkId = paymentLinkId(ctx, invoiceId);
  if (linkId !== null) await deactivate(ctx, fetchImpl, linkId);
}

async function deactivate(ctx: Ctx, fetchImpl: typeof fetch, linkId: string): Promise<void> {
  try {
    await stripeCall(ctx, fetchImpl, 'POST', `/v1/payment_links/${linkId}`, { active: 'false' });
  } catch {
    // A link left on is harmless: it allows one payment, and payments are matched by Stripe's id.
  }
}

interface Session {
  id: string;
  payment_status: string;
  amount_total: number | null;
  currency: string | null;
  created: number;
  payment_intent?: { status?: string } | string | null;
}

/** A bank payment takes days. Notes that it is on its way, or that the bank sent it back. */
function noteOnWay(ctx: Ctx, invoiceId: string, s: Session): void {
  const status = typeof s.payment_intent === 'object' ? s.payment_intent?.status : undefined;
  const inv = getInvoice(ctx, invoiceId);
  if (status === 'processing') {
    ctx.db
      .prepare(
        'INSERT OR IGNORE INTO payments_on_way (session_id, invoice_id, cents, since) VALUES (?, ?, ?, ?)',
      )
      .run(
        s.id,
        invoiceId,
        fromStripeAmount(s.amount_total ?? 0, (s.currency ?? inv.currency).toUpperCase()),
        new Date(s.created * 1000).toISOString(),
      );
    return;
  }
  if (status !== 'requires_payment_method' && status !== 'canceled') return;
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM payments_on_way WHERE session_id = ?').run(s.id);
    // The page took its one payment, so the next one needs a new page.
    setPaymentLink(ctx, invoiceId, null);
    createTask(ctx, {
      title: `The bank payment for ${invoiceLabel(inv)} did not go through`,
      details:
        'The bank sent it back, for example because there was not enough money. The invoice is still open. Send it again, or ask for another way to pay.',
      contactId: inv.contactId,
      priority: 'high',
      dueAt: ctx.now().toISOString(),
    });
  })();
}

/** Bank payments that Stripe has started, by invoice. */
export const paymentsOnWay = (ctx: Ctx): { invoiceId: string; cents: number; since: string }[] =>
  ctx.db
    .prepare('SELECT invoice_id AS invoiceId, cents, since FROM payments_on_way ORDER BY since')
    .all() as { invoiceId: string; cents: number; since: string }[];

/** What was paid on top of the amount asked: a tip, for whoever did the work. */
function saveTip(ctx: Ctx, inv: Invoice, s: Session, currency: string): void {
  if (getPayWays(ctx) === null) return;
  const asked = ctx.db
    .prepare('SELECT payment_link_cents FROM invoices WHERE id = ?')
    .pluck()
    .get(inv.id) as number | null;
  const tip = fromStripeAmount(s.amount_total ?? 0, currency) - (asked ?? Infinity);
  if (tip <= 0) return;
  const user = ctx.db
    .prepare('SELECT user_id FROM field_jobs WHERE invoice_id = ? LIMIT 1')
    .pluck()
    .get(inv.id) as string | null | undefined;
  ctx.db
    .prepare(
      `INSERT OR IGNORE INTO tips (id, reference, invoice_id, user_id, amount_cents, currency, paid_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ctx.newId(), s.id, inv.id, user ?? null, tip, currency, new Date(s.created * 1000).toISOString()); // prettier-ignore
}

async function syncInvoice(
  ctx: Ctx,
  fetchImpl: typeof fetch,
  invoiceId: string,
  linkId: string,
): Promise<number> {
  const list = await stripeCall(ctx, fetchImpl, 'GET', '/v1/checkout/sessions', {
    payment_link: linkId,
    status: 'complete',
    limit: '100',
    'expand[0]': 'data.payment_intent',
  });
  const sessions = Array.isArray(list.data) ? (list.data as Session[]) : [];
  let saved = 0;
  for (const s of sessions) {
    if (s.payment_status === 'unpaid') noteOnWay(ctx, invoiceId, s);
    if (s.payment_status !== 'paid' || s.amount_total === null || s.amount_total <= 0) continue;
    const inv = getInvoice(ctx, invoiceId);
    const currency = (s.currency ?? inv.currency).toUpperCase();
    const cents = Math.min(fromStripeAmount(s.amount_total, currency), inv.balanceCents);
    const already = ctx.db.prepare('SELECT 1 FROM payments WHERE reference = ?').get(s.id);
    if (already === undefined) saveTip(ctx, inv, s, currency);
    ctx.db.prepare('DELETE FROM payments_on_way WHERE session_id = ?').run(s.id);
    if (already !== undefined || inv.status !== 'open' || cents <= 0) continue;
    recordPayment(ctx, invoiceId, {
      amount: cents / 100,
      method: 'stripe',
      reference: s.id,
      paidAt: new Date(s.created * 1000).toISOString(),
    });
    saved++;
  }
  return saved;
}

/**
 * Checks Stripe for card payments on every open invoice with a pay link, and records
 * them. Paid invoices get their link switched off. Safe to run as often as you like.
 */
export async function syncStripePayments(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
): Promise<{ payments: number; failed: { invoice: string; reason: string }[] }> {
  let payments = 0;
  const failed: { invoice: string; reason: string }[] = [];
  for (const inv of listInvoices(ctx, { status: 'open' })) {
    const linkId = paymentLinkId(ctx, inv.id);
    if (linkId === null) continue;
    try {
      payments += await syncInvoice(ctx, fetchImpl, inv.id, linkId);
      if (getInvoice(ctx, inv.id).status === 'paid') await deactivate(ctx, fetchImpl, linkId);
    } catch (error) {
      failed.push({
        invoice: invoiceLabel(inv),
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { payments, failed };
}
