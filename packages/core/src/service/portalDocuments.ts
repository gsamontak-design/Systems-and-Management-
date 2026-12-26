import type { Ctx } from '../crm/context.js';
import { invoiceDoc, quoteDoc, type Doc } from '../revenue/documentPdf.js';
import { businessToday, formatDate } from '../revenue/documents.js';
import { invoiceLabel, listInvoices, rightPaymentLink } from '../revenue/invoices.js';
import { formatMoney } from '../revenue/money.js';
import { shownPayWays, type ShownPayWay } from '../revenue/payDetails.js';
import { listQuotes, quoteLabel, quoteLink } from '../revenue/quotes.js';
import { createPaymentLink, stripeStatus } from '../revenue/stripe.js';

/**
 * A customer's own quotes and invoices, for their portal page. Only ones made out to this
 * very contact: not a colleague's, not ones made out to just their company, and never drafts.
 */
export interface PortalDocument {
  id: string;
  label: string;
  title: string;
  /** "sent", "open"...; the page puts it in words. */
  status: string;
  overdue?: boolean;
  total: string;
  /** What is still owed, on an unpaid invoice. */
  owed?: string;
  /** "Valid until 3 Dec 2026" or "Due 3 Dec 2026". */
  when: string | null;
  /** Where a sent quote is accepted, or an open invoice paid by card. */
  url: string | null;
  lines: { name: string; about: string | null; quantity: string; price: string; amount: string }[];
  sums: [string, string][];
  facts: [string, string][];
  notes: string[];
  /** The ways to pay an open invoice without a card. */
  pay?: ShownPayWay[];
}

const NEWEST = 50;

const contents = (doc: Doc): Pick<PortalDocument, 'lines' | 'sums' | 'facts' | 'notes'> => {
  const money = (cents: number) => formatMoney(cents, doc.currency);
  return {
    lines: doc.lines.map((l) => ({
      name: l.name,
      about: l.description,
      quantity: String(l.quantity),
      price: money(l.unitPriceCents),
      amount: money(l.netCents),
    })),
    sums: [
      ['Subtotal', money(doc.subtotalCents)],
      ...(doc.discountCents > 0
        ? [['Discount', money(-doc.discountCents)] satisfies [string, string]]
        : []),
      ['Tax', money(doc.taxCents)],
      ['Total', money(doc.totalCents)],
      ...doc.after.map(([k, cents]): [string, string] => [k, money(cents)]),
    ],
    facts: doc.facts,
    notes: doc.notes,
  };
};

const webOnly = (url: string | null) => (url?.startsWith('https://') === true ? url : null);

export function portalQuotes(ctx: Ctx, contactId: string): PortalDocument[] {
  const today = businessToday(ctx);
  return listQuotes(ctx, { contactId })
    .filter((q) => q.contactId === contactId && q.status !== 'draft')
    .slice(0, NEWEST)
    .map((q) => {
      const late = q.status === 'sent' && q.validUntil !== null && q.validUntil < today;
      return {
        id: q.id,
        label: quoteLabel(q),
        title: q.title,
        status: late ? 'expired' : q.status,
        total: formatMoney(q.totalCents, q.currency),
        when: q.validUntil === null ? null : `Valid until ${formatDate(q.validUntil)}`,
        url: q.status === 'sent' && !late ? webOnly(quoteLink(ctx, q)) : null,
        ...contents(quoteDoc(ctx, q)),
      };
    });
}

export function portalInvoices(ctx: Ctx, contactId: string): PortalDocument[] {
  return listInvoices(ctx, { contactId })
    .filter((i) => i.contactId === contactId && i.status !== 'draft')
    .slice(0, NEWEST)
    .map((i) => ({
      id: i.id,
      label: invoiceLabel(i),
      title: 'Invoice',
      status: i.status,
      overdue: i.overdue,
      total: formatMoney(i.totalCents, i.currency),
      ...(i.status === 'open' ? { owed: formatMoney(i.balanceCents, i.currency) } : {}),
      when: i.status !== 'open' || i.dueDate === null ? null : `Due ${formatDate(i.dueDate)}`,
      url: webOnly(rightPaymentLink(ctx, i)),
      ...contents(invoiceDoc(i)),
      ...(i.status === 'open' ? { pay: shownPayWays(ctx, i) } : {}),
    }));
}

/**
 * Makes the missing pay links for what customers with a working portal link still owe, when
 * Stripe is connected. Stops at the first problem: the page then shows the invoice without a
 * pay button, and it is tried again at the next turn.
 */
export async function preparePortalPayments(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
): Promise<{ made: number }> {
  if (!stripeStatus(ctx).connected) return { made: 0 };
  const people = ctx.db
    .prepare(
      `SELECT DISTINCT contact_id FROM portal_links WHERE revoked_at IS NULL AND expires_at > ?`,
    )
    .pluck()
    .all(ctx.now().toISOString()) as string[];
  let made = 0;
  for (const contactId of people) {
    for (const inv of listInvoices(ctx, { contactId, status: 'open' })) {
      if (inv.balanceCents <= 0 || rightPaymentLink(ctx, inv) !== null) continue;
      try {
        await createPaymentLink(ctx, inv.id, fetchImpl);
        made++;
      } catch {
        return { made };
      }
    }
  }
  return { made };
}
