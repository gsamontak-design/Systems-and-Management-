import type { Ctx } from '../crm/context.js';
import { signTrackingToken } from '../security/tracking.js';
import { getSettings } from '../settings/settings.js';

/** What the customer's saved card will do for an invoice, for the emails about it. */
export interface CardNote {
  cardLabel: string;
  /** Where the customer stops automatic payments. */
  stopUrl: string;
}

export function cardStopUrl(ctx: Ctx, agreement: { id: string; contactId: string }): string | null {
  const base = getSettings(ctx)?.publicBaseUrl?.replace(/\/+$/, '');
  if (base === undefined) return null;
  const token = signTrackingToken(ctx, {
    kind: 'card',
    contactId: agreement.contactId,
    messageId: agreement.id,
  });
  return `${base}/card/${token}`;
}

/** Null unless this invoice is one the card pays by itself, and that has not failed. */
export function cardNote(
  ctx: Ctx,
  inv: { id: string; balanceCents: number; currency: string },
): CardNote | null {
  const row = ctx.db
    .prepare(
      `SELECT a.id, a.contact_id AS contactId, a.card_label AS label FROM card_agreements a
       JOIN invoices i ON i.subscription_id = a.recurring_id
       WHERE i.id = ? AND a.status = 'active' AND i.created_at >= a.agreed_at
         AND a.max_cents >= ? AND a.currency = ?
         AND NOT EXISTS (SELECT 1 FROM card_charges c WHERE c.invoice_id = i.id AND c.status = 'failed')`,
    )
    .get(inv.id, inv.balanceCents, inv.currency) as
    { id: string; contactId: string; label: string } | undefined;
  if (row === undefined) return null;
  const stopUrl = cardStopUrl(ctx, row);
  return stopUrl === null ? null : { cardLabel: row.label, stopUrl };
}
