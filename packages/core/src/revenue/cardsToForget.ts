import type { Ctx } from '../crm/context.js';

/** Someone is erased: Stripe has to forget their cards too. */
export function forgetCardsOf(ctx: Ctx, contactId: string): void {
  ctx.db
    .prepare(
      `INSERT OR IGNORE INTO cards_to_forget (payment_method)
       SELECT payment_method FROM card_agreements WHERE contact_id = ? AND payment_method IS NOT NULL
       UNION SELECT payment_method FROM booking_cards WHERE contact_id = ? AND payment_method IS NOT NULL`,
    )
    .run(contactId, contactId);
}
