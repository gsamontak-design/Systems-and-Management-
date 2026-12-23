import type { EmailTransport } from '../channels/email.js';
import { createTask } from '../crm/activities.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { SamError, isSamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import {
  checkCardAgreements,
  goneAtStripe,
  stopCardAgreement,
  type AgreementRow,
} from './cardAgreements.js';
import { businessToday, needSettings, sendDocumentEmail } from './documents.js';
import { getInvoice, invoiceLabel, recordPayment, type Invoice } from './invoices.js';
import { formatMoney } from './money.js';
import {
  closePaymentLink,
  createPaymentLink,
  fromStripeAmount,
  stripeCall,
  stripeStatus,
  toStripeAmount,
} from './stripe.js';

/**
 * Pays repeat invoices from saved cards on the day they are due. Each try is written down before
 * Stripe is asked, with a key that lets Stripe do it only once, and Stripe is asked first whether
 * that invoice was paid already. When the bank says no, the card is not tried again by itself:
 * the customer gets a pay link and the owner a task.
 */
export interface CardCharge {
  id: string;
  invoiceId: string;
  amountCents: number;
  status: 'sending' | 'paid' | 'failed';
  problem: string | null;
  createdAt: string;
}

interface ChargeRow {
  id: string;
  agreement_id: string;
  invoice_id: string;
  amount_cents: number;
  status: CardCharge['status'];
  problem: string | null;
  told_customer_at: string | null;
  created_at: string;
}

const chargeRow = (ctx: Ctx, id: string) =>
  ctx.db.prepare('SELECT * FROM card_charges WHERE id = ?').get(id) as ChargeRow;

/** The tries for one repeat invoice, newest first. */
export const listCardCharges = (ctx: Ctx, recurringId: string): CardCharge[] =>
  ctx.db
    .prepare(
      `SELECT c.id, c.invoice_id AS invoiceId, c.amount_cents AS amountCents, c.status, c.problem,
         c.created_at AS createdAt
       FROM card_charges c JOIN card_agreements a ON a.id = c.agreement_id
       WHERE a.recurring_id = ? ORDER BY c.rowid DESC LIMIT 50`,
    )
    .all(recurringId) as CardCharge[];

const activeFor = (ctx: Ctx, recurringId: string | null) =>
  ctx.db
    .prepare("SELECT * FROM card_agreements WHERE recurring_id = ? AND status = 'active'")
    .get(recurringId) as AgreementRow | undefined;

/** Writes a try down. The database allows one that is not failed for each invoice. */
function begin(ctx: Ctx, agreementId: string, inv: Invoice): string {
  const id = ctx.newId();
  const { changes } = ctx.db
    .prepare(
      `INSERT OR IGNORE INTO card_charges (id, agreement_id, invoice_id, amount_cents, status, created_at)
       VALUES (?, ?, ?, ?, 'sending', ?)`,
    )
    .run(id, agreementId, inv.id, inv.balanceCents, timestamp(ctx));
  if (changes === 0) throw new SamError('CONFLICT', 'The card is being charged for this already');
  return id;
}

const WHY: Record<string, string> = {
  authentication_required: 'the bank wants the customer to confirm it',
  expired_card: 'the card has expired',
  card_declined: 'the bank said no',
};

interface Intent {
  id: string;
  status: string;
  amount: number;
  created: number;
  metadata?: Record<string, string> | null;
}

/** So that nothing can finish a payment later, next to the pay link. */
async function cancelIntent(ctx: Ctx, id: string, fetchImpl: typeof fetch): Promise<void> {
  try {
    await stripeCall(ctx, fetchImpl, 'POST', `/v1/payment_intents/${id}/cancel`, {});
  } catch (error) {
    // Cancelled already, the time before this one.
    if (!goneAtStripe(error)) throw error;
  }
}

/** Asks Stripe to charge, or finds out how an unfinished try ended. */
async function send(ctx: Ctx, id: string, fetchImpl: typeof fetch): Promise<void> {
  const c = chargeRow(ctx, id);
  const inv = getInvoice(ctx, c.invoice_id);
  const a = ctx.db
    .prepare('SELECT * FROM card_agreements WHERE id = ?')
    .get(c.agreement_id) as AgreementRow;
  // Stripe forgets idempotency keys after a day or so, and a restored backup forgets this row.
  const list = await stripeCall(ctx, fetchImpl, 'GET', '/v1/payment_intents', {
    customer: a.customer_id,
    'created[gte]': String(Math.floor(Date.parse(inv.createdAt) / 1000) - 86_400),
    limit: '100',
  }).catch((error: unknown) => {
    // Of another Stripe account: asking to charge says so, and fails for good.
    if (goneAtStripe(error)) return { data: [] };
    throw error;
  });
  const paid = (Array.isArray(list.data) ? (list.data as Intent[]) : []).find(
    (p) =>
      p.metadata?.sam_invoice === inv.id && (p.status === 'succeeded' || p.status === 'processing'),
  );
  let intent = paid;
  if (intent === undefined) {
    if (a.status !== 'active' || a.payment_method === null) {
      fail(ctx, id, 'automatic payments were stopped before it went through');
      return;
    }
    if (inv.status !== 'open' || inv.balanceCents !== c.amount_cents) {
      fail(ctx, id, 'what is owed changed before it went through');
      return;
    }
    try {
      intent = (await stripeCall(
        ctx,
        fetchImpl,
        'POST',
        '/v1/payment_intents',
        {
          amount: String(toStripeAmount(c.amount_cents, inv.currency)),
          currency: inv.currency.toLowerCase(),
          customer: a.customer_id,
          payment_method: a.payment_method,
          'payment_method_types[0]': 'card',
          off_session: 'true',
          confirm: 'true',
          description: `${needSettings(ctx).businessName} invoice ${invoiceLabel(inv)}`,
          'metadata[sam_invoice]': inv.id,
          'metadata[sam_charge]': id,
        },
        `sam-charge-${id}`,
      )) as unknown as Intent;
    } catch (error) {
      const details = isSamError(error) ? error.details : undefined;
      const status = details?.stripeStatus;
      const message = error instanceof Error ? error.message : String(error);
      // 402: the bank said no. 400 and 404: the card can't be used any more. Anything else may
      // or may not have gone through, or was never looked at: it stays open and is looked up.
      if (status !== 402 && status !== 400 && status !== 404) {
        ctx.db.prepare('UPDATE card_charges SET problem = ? WHERE id = ?').run(message, id);
        throw error;
      }
      if (typeof details?.paymentIntent === 'string') {
        await cancelIntent(ctx, details.paymentIntent, fetchImpl);
      }
      fail(ctx, id, WHY[String(details?.stripeCode)] ?? message);
      return;
    }
  }
  if (intent.status === 'processing') return;
  if (intent.status !== 'succeeded') {
    await cancelIntent(ctx, intent.id, fetchImpl);
    fail(ctx, id, WHY.authentication_required ?? '');
    return;
  }
  settle(ctx, id, intent);
}

function settle(ctx: Ctx, id: string, intent: Intent): void {
  ctx.db.transaction(() => {
    const c = chargeRow(ctx, id);
    if (c.status !== 'sending') return;
    const inv = getInvoice(ctx, c.invoice_id);
    const got = fromStripeAmount(intent.amount, inv.currency);
    ctx.db
      .prepare(
        "UPDATE card_charges SET status = 'paid', problem = NULL, finished_at = ? WHERE id = ?",
      )
      .run(timestamp(ctx), id);
    const owed = inv.status === 'open' ? Math.min(got, inv.balanceCents) : 0;
    if (owed > 0) {
      const at = new Date(Math.min(intent.created * 1000, ctx.now().getTime()));
      recordPayment(ctx, inv.id, {
        amount: owed / 100,
        method: 'stripe',
        reference: intent.id,
        paidAt: at.toISOString(),
      });
    }
    if (got > owed) {
      createTask(ctx, {
        title: `${invoiceLabel(inv)} was paid twice: give ${formatMoney(got - owed, inv.currency)} back`,
        details:
          'The saved card was charged while it was also paid another way. Refund it in Stripe.',
        contactId: inv.contactId,
        priority: 'high',
      });
    }
  })();
}

function fail(ctx: Ctx, id: string, why: string): void {
  ctx.db.transaction(() => {
    const c = chargeRow(ctx, id);
    if (c.status !== 'sending') return;
    ctx.db
      .prepare(
        "UPDATE card_charges SET status = 'failed', problem = ?, finished_at = ? WHERE id = ?",
      )
      .run(why.slice(0, 500), timestamp(ctx), id);
    const inv = getInvoice(ctx, c.invoice_id);
    if (inv.status !== 'open') return;
    recordEvent(ctx, {
      type: 'card.failed',
      ...(inv.contactId === null ? {} : { contactId: inv.contactId }),
      source: 'system',
      properties: { number: invoiceLabel(inv), amount: c.amount_cents / 100, why },
    });
    createTask(ctx, {
      title: `The card payment for ${invoiceLabel(inv)} did not go through`,
      details: `Why: ${why}. SAM does not try the card again by itself. The customer gets an email with a pay link, if email and Stripe work.`,
      contactId: inv.contactId,
      priority: 'high',
      dueAt: ctx.now().toISOString(),
    });
  })();
}

/** The failed tries whose customers still have to hear how to pay. */
const toTell = (ctx: Ctx): ChargeRow[] =>
  ctx.db
    .prepare(
      `SELECT c.* FROM card_charges c JOIN invoices i ON i.id = c.invoice_id
       WHERE c.status = 'failed' AND c.told_customer_at IS NULL AND i.status = 'open'
         AND i.contact_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM card_charges n WHERE n.invoice_id = c.invoice_id AND n.rowid > c.rowid)
       ORDER BY c.created_at, c.id`,
    )
    .all() as ChargeRow[];

/** Tells a customer whose card did not work how to pay, once for each try. */
async function tellCustomer(
  ctx: Ctx,
  c: ChargeRow,
  transport: EmailTransport,
  fetchImpl: typeof fetch,
): Promise<void> {
  const inv = await createPaymentLink(ctx, c.invoice_id, fetchImpl);
  const contact = getContact(ctx, inv.contactId ?? '');
  // Noted first: one email too few is better than the same one every few minutes.
  ctx.db
    .prepare('UPDATE card_charges SET told_customer_at = ? WHERE id = ?')
    .run(timestamp(ctx), c.id);
  await sendDocumentEmail(ctx, transport, {
    contactId: contact.id,
    subject: `Please pay invoice ${invoiceLabel(inv)} yourself`,
    intro: [
      `Hi ${contact.firstName ?? 'there'},`,
      `We could not take ${formatMoney(inv.balanceCents, inv.currency)} for invoice ${invoiceLabel(inv)} from your saved card. Nothing was charged. Please pay it here instead:`,
      { label: 'Pay now', url: inv.paymentLinkUrl ?? '' },
    ],
    table: { text: '', html: '' },
    outro: ['If your bank asks you to confirm the payment, you can do that on the same page.'],
  });
}

/** Charges one invoice, unless it is more than the customer agreed to. */
async function charge(
  ctx: Ctx,
  a: AgreementRow,
  invoiceId: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  await closePaymentLink(ctx, invoiceId, fetchImpl);
  const inv = getInvoice(ctx, invoiceId);
  if (inv.status !== 'open' || inv.balanceCents <= 0) return;
  const id = begin(ctx, a.id, inv);
  if (inv.balanceCents > a.max_cents) {
    const most = formatMoney(a.max_cents, a.currency);
    fail(ctx, id, `it is more than the ${most} the customer agreed to`);
    return;
  }
  await send(ctx, id, fetchImpl);
}

/** Everything about saved cards that is due now. Safe to run as often as you like. */
export async function runCardPayments(
  ctx: Ctx,
  transport: EmailTransport | null,
  fetchImpl: typeof fetch = fetch,
): Promise<{ saved: number; problems: string[] }> {
  if (!stripeStatus(ctx).connected) return { saved: 0, problems: [] };
  const problems: string[] = [];
  const attempt = async (work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  };
  let saved = 0;
  await attempt(async () => {
    ({ saved } = await checkCardAgreements(ctx, fetchImpl));
  });
  const open = ctx.db
    .prepare("SELECT id FROM card_charges WHERE status = 'sending' ORDER BY created_at, id")
    .pluck()
    .all() as string[];
  for (const id of open) await attempt(() => send(ctx, id, fetchImpl));
  // Only invoices the customer has had by email, and made after they agreed.
  const due = ctx.db
    .prepare(
      `SELECT i.id, a.id AS agreement FROM invoices i
       JOIN card_agreements a ON a.recurring_id = i.subscription_id AND a.status = 'active'
       WHERE i.status = 'open' AND i.due_date <= ? AND i.sent_at IS NOT NULL
         AND i.created_at >= a.agreed_at AND i.currency = a.currency
         AND NOT EXISTS (SELECT 1 FROM card_charges c WHERE c.invoice_id = i.id)
       ORDER BY i.due_date, i.id`,
    )
    .all(businessToday(ctx)) as { id: string; agreement: string }[];
  for (const d of due) {
    await attempt(async () => {
      const a = activeFor(ctx, getInvoice(ctx, d.id).subscriptionId);
      // Stopped a moment ago, while the one before was being charged.
      if (a?.id === d.agreement) await charge(ctx, a, d.id, fetchImpl);
    });
  }
  if (transport !== null) {
    for (const c of toTell(ctx)) await attempt(() => tellCustomer(ctx, c, transport, fetchImpl));
  }
  // The repeat invoice is over and paid: the card is not needed any more.
  const over = ctx.db
    .prepare(
      `SELECT a.id FROM card_agreements a JOIN recurring_invoices r ON r.id = a.recurring_id
       WHERE a.status <> 'stopped' AND r.status IN ('cancelled', 'ended') AND NOT EXISTS (
         SELECT 1 FROM invoices i WHERE i.subscription_id = r.id AND i.status = 'open')`,
    )
    .pluck()
    .all() as string[];
  for (const id of over) stopCardAgreement(ctx, id, 'finished');
  return { saved, problems };
}

/** A person tries the card once more after it failed. */
export async function retryCardCharge(
  ctx: Ctx,
  invoiceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CardCharge> {
  const inv = getInvoice(ctx, invoiceId);
  const a = activeFor(ctx, inv.subscriptionId);
  if (a === undefined) throw new SamError('CONFLICT', 'There is no saved card for this invoice');
  if (inv.status !== 'open')
    throw new SamError('CONFLICT', `${invoiceLabel(inv)} is ${inv.status}`);
  const last = () => listCardCharges(ctx, a.recurring_id).find((c) => c.invoiceId === inv.id);
  if (last()?.status !== 'failed') {
    throw new SamError('CONFLICT', 'The card did not fail for this invoice, so wait for its day');
  }
  await charge(ctx, a, inv.id, fetchImpl);
  const now = last();
  if (now === undefined) throw new SamError('CONFLICT', 'The card was not charged');
  return now;
}
