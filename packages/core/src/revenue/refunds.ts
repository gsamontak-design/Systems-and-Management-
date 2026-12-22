import { z } from 'zod';
import { isSamError, SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { requirePermission, type User } from '../team/users.js';
import { createCreditNote } from './creditNotes.js';
import { eventProps, getInvoice, invoiceLabel } from './invoices.js';
import { formatMoney, moneyInput, toCents } from './money.js';
import { fromStripeAmount, stripeCall, toStripeAmount } from './stripe.js';

/**
 * Sends a card payment back through the business's own Stripe. Only a signed-in admin or owner
 * can do it, after confirming; it is not a tool for the AI, MCP or automations. Each refund is
 * saved before Stripe is asked, and its id is Stripe's idempotency key, so trying again after a
 * lost connection can never send the money twice.
 */
export interface Refund {
  id: string;
  paymentId: string;
  amountCents: number;
  /** sending: SAM doesn't know yet whether Stripe did it. */
  status: 'sending' | 'done' | 'failed';
  reason: string | null;
  problem: string | null;
  byName: string | null;
  createdAt: string;
  finishedAt: string | null;
}

interface Row {
  id: string;
  payment_id: string;
  amount_cents: number;
  status: Refund['status'];
  reason: string | null;
  problem: string | null;
  by_name: string | null;
  created_at: string;
  finished_at: string | null;
}

const fromRow = (r: Row): Refund => ({
  id: r.id,
  paymentId: r.payment_id,
  amountCents: r.amount_cents,
  status: r.status,
  reason: r.reason,
  problem: r.problem,
  byName: r.by_name,
  createdAt: r.created_at,
  finishedAt: r.finished_at,
});

export function listRefunds(ctx: Ctx, invoiceId: string): Refund[] {
  return (
    ctx.db
      .prepare(
        `SELECT r.* FROM refunds r JOIN payments p ON p.id = r.payment_id
         WHERE p.invoice_id = ? ORDER BY r.created_at, r.id`,
      )
      .all(invoiceId) as Row[]
  ).map(fromRow);
}

function getRefund(ctx: Ctx, id: string): Refund {
  const row = ctx.db.prepare('SELECT * FROM refunds WHERE id = ?').get(id) as Row | undefined;
  if (row === undefined) throw notFound('Refund', id);
  return fromRow(row);
}

interface CardPayment {
  id: string;
  invoice_id: string;
  amount_cents: number;
  method: string;
  reference: string | null;
  refunded: number;
}

function getPayment(ctx: Ctx, id: string): CardPayment {
  const row = ctx.db
    .prepare(
      `SELECT p.*, (SELECT coalesce(sum(amount_cents), 0) FROM refunds
         WHERE payment_id = p.id AND status <> 'failed') AS refunded
       FROM payments p WHERE p.id = ?`,
    )
    .get(id) as CardPayment | undefined;
  if (row === undefined) throw notFound('Payment', id);
  return row;
}

const refundSchema = z
  .object({
    paymentId: z.string().min(1),
    /** Tax included; at most what is left of the payment. */
    amount: moneyInput.refine((n) => n > 0, 'must be more than 0'),
    reason: z.string().trim().min(1).max(500).optional(),
    /** The person said yes to this exact amount. */
    confirm: z.literal(true, 'confirm the refund first'),
  })
  .strict();
export type RefundInput = z.input<typeof refundSchema>;

/** Only a person who is signed in, with the right to change how the business runs. */
function requirePerson(ctx: Ctx, user: User): void {
  requirePermission(user, 'configure');
  if (ctx.actor !== undefined && ctx.actor.kind !== 'user') {
    throw new SamError('FORBIDDEN', 'Only a person can send money back');
  }
}

/** Stripe's id for the money itself, found through the checkout that was paid. */
async function paymentIntent(ctx: Ctx, p: CardPayment, fetchImpl: typeof fetch): Promise<string> {
  // A saved card's payment is recorded with Stripe's id for the money itself.
  if (p.reference?.startsWith('pi_') === true) return p.reference;
  const session = await stripeCall(
    ctx,
    fetchImpl,
    'GET',
    `/v1/checkout/sessions/${encodeURIComponent(p.reference ?? '')}`,
    {},
  );
  if (typeof session.payment_intent !== 'string') {
    throw new SamError('CONFLICT', 'Stripe has no card payment for this. Refund it in Stripe.');
  }
  return session.payment_intent;
}

export async function refundPayment(
  ctx: Ctx,
  user: User,
  input: RefundInput,
  fetchImpl: typeof fetch = fetch,
): Promise<Refund> {
  requirePerson(ctx, user);
  const v = parseInput(refundSchema, input, 'refund');
  const cents = toCents(v.amount);
  const check = (): CardPayment => {
    const p = getPayment(ctx, v.paymentId);
    const inv = getInvoice(ctx, p.invoice_id);
    if (p.method !== 'stripe' || p.reference === null) {
      throw new SamError(
        'CONFLICT',
        'Only card payments that came through Stripe can be refunded here',
      );
    }
    if (listRefunds(ctx, inv.id).some((r) => r.paymentId === p.id && r.status === 'sending')) {
      throw new SamError('CONFLICT', 'An earlier refund is not finished yet. Finish that first.');
    }
    const left = p.amount_cents - p.refunded;
    if (cents > left) {
      throw new SamError(
        'VALIDATION',
        `Only ${formatMoney(left, inv.currency)} of this payment is left to refund`,
      );
    }
    if (fromStripeAmount(toStripeAmount(cents, inv.currency), inv.currency) !== cents) {
      throw new SamError('VALIDATION', `${inv.currency} has no cents, so give a whole amount`);
    }
    return p;
  };
  const intent = await paymentIntent(ctx, check(), fetchImpl);
  const id = ctx.newId();
  // Checked again together with saving it: someone else may have refunded while Stripe answered.
  ctx.db.transaction(() => {
    check();
    ctx.db
      .prepare(
        `INSERT INTO refunds (id, payment_id, amount_cents, status, reason, by_name, created_at)
         VALUES (?, ?, ?, 'sending', ?, ?, ?)`,
      )
      .run(id, v.paymentId, cents, v.reason ?? null, user.name, timestamp(ctx));
  })();
  return send(ctx, id, intent, fetchImpl);
}

/** Finds out how an unfinished refund ended, and sends it if Stripe never got it. */
export async function finishRefund(
  ctx: Ctx,
  user: User,
  id: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Refund> {
  requirePerson(ctx, user);
  const r = getRefund(ctx, id);
  if (r.status !== 'sending') return r;
  const intent = await paymentIntent(ctx, getPayment(ctx, r.paymentId), fetchImpl);
  // Stripe forgets idempotency keys after a day or more, so look for the refund itself first.
  const list = await stripeCall(ctx, fetchImpl, 'GET', '/v1/refunds', {
    payment_intent: intent,
    limit: '100',
  });
  const found = (Array.isArray(list.data) ? (list.data as Record<string, unknown>[]) : []).find(
    (x) => (x.metadata as Record<string, unknown> | null | undefined)?.sam_refund === id,
  );
  return found === undefined ? send(ctx, id, intent, fetchImpl) : settle(ctx, id, found);
}

async function send(
  ctx: Ctx,
  id: string,
  intent: string,
  fetchImpl: typeof fetch,
): Promise<Refund> {
  const r = getRefund(ctx, id);
  const inv = getInvoice(ctx, getPayment(ctx, r.paymentId).invoice_id);
  let answer: Record<string, unknown>;
  try {
    answer = await stripeCall(
      ctx,
      fetchImpl,
      'POST',
      '/v1/refunds',
      {
        payment_intent: intent,
        amount: String(toStripeAmount(r.amountCents, inv.currency)),
        'metadata[sam_refund]': id,
        'metadata[sam_invoice]': inv.id,
      },
      `sam-refund-${id}`,
    );
  } catch (error) {
    const status = isSamError(error) ? error.details?.stripeStatus : undefined;
    const refused = typeof status === 'number' && status >= 400 && status < 409;
    const why = error instanceof Error ? error.message : String(error);
    if (refused) {
      fail(ctx, id, why);
      throw error;
    }
    // Stripe may or may not have done it. It stays unfinished, and nothing else can be sent.
    ctx.db.prepare('UPDATE refunds SET problem = ? WHERE id = ?').run(why, id);
    return getRefund(ctx, id);
  }
  return settle(ctx, id, answer);
}

const fail = (ctx: Ctx, id: string, why: string) =>
  ctx.db
    .prepare("UPDATE refunds SET status = 'failed', problem = ?, finished_at = ? WHERE id = ?")
    .run(why.slice(0, 500), timestamp(ctx), id);

/**
 * Saves Stripe's answer, and makes the invoice match: what was due back is settled first, and a
 * credit note is made for the rest, so the invoice doesn't ask for the money again.
 * shortcut: a refund the bank turns down days later shows in Stripe only; read it back when needed.
 */
function settle(ctx: Ctx, id: string, answer: Record<string, unknown>): Refund {
  if (answer.status === 'failed' || answer.status === 'canceled') {
    fail(ctx, id, 'Stripe could not send the money back. See the payment in Stripe.');
    return getRefund(ctx, id);
  }
  return ctx.db.transaction(() => {
    const r = getRefund(ctx, id);
    if (r.status !== 'sending') return r;
    const now = timestamp(ctx);
    const inv = getInvoice(ctx, getPayment(ctx, r.paymentId).invoice_id);
    ctx.db
      .prepare(
        "UPDATE refunds SET status = 'done', stripe_id = ?, problem = NULL, finished_at = ? WHERE id = ?",
      )
      .run(typeof answer.id === 'string' ? answer.id : null, now, id);
    ctx.db
      .prepare('UPDATE invoices SET paid_cents = paid_cents - ?, updated_at = ? WHERE id = ?')
      .run(r.amountCents, now, inv.id);
    const dueBack = Math.max(0, inv.paidCents + inv.creditedCents - inv.totalCents);
    const more = r.amountCents - dueBack;
    if (more > 0) {
      createCreditNote(ctx, inv.id, {
        amount: more / 100,
        reason: r.reason ?? 'Refunded to the card',
        restock: false,
      });
    }
    if (inv.contactId !== null) {
      recordEvent(ctx, {
        type: 'payment.refunded',
        contactId: inv.contactId,
        source: 'system',
        properties: { ...eventProps(inv), amount: r.amountCents / 100, number: invoiceLabel(inv) },
      });
    }
    return getRefund(ctx, id);
  })();
}
