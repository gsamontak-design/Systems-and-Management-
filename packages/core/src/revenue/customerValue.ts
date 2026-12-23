import { getCompany } from '../crm/companies.js';
import { getContact } from '../crm/contacts.js';
import type { Ctx } from '../crm/context.js';

/** What a customer has been worth so far, in one currency. What happened, not a forecast. */
export interface CustomerValue {
  currency: string;
  /** Paid, less what was credited back after it was paid. */
  paidCents: number;
  /** Invoices with a payment on them. */
  invoices: number;
  /** Paid orders from the business's online shops. */
  orders: number;
  firstPaidAt: string;
  lastPaidAt: string;
}

/** One row per currency they have paid in, the largest first. */
export function customerValue(ctx: Ctx, type: 'contact' | 'company', id: string): CustomerValue[] {
  if (type === 'contact') getContact(ctx, id);
  else getCompany(ctx, id);
  const theirs = '(SELECT c.id FROM contacts c WHERE c.company_id = @id)';
  const [whose, whoseOrder] =
    type === 'contact'
      ? ['i.contact_id = @id', 'o.contact_id = @id']
      : [
          `(i.company_id = @id OR (i.company_id IS NULL AND i.contact_id IN ${theirs}))`,
          `o.contact_id IN ${theirs}`,
        ];
  return ctx.db
    .prepare(
      `SELECT currency, sum(invoice) AS invoices, sum(1 - invoice) AS orders, min(first) AS firstPaidAt,
         max(last) AS lastPaidAt, sum(kept) AS paidCents
       FROM (SELECT i.currency, 1 AS invoice, p.first, p.last,
         p.paid - coalesce((SELECT sum(n.refund_cents) FROM credit_notes n
                            WHERE n.invoice_id = i.id), 0) AS kept
       FROM invoices i JOIN (SELECT invoice_id, sum(amount_cents) AS paid, min(paid_at) AS first,
           max(paid_at) AS last FROM payments GROUP BY invoice_id) p ON p.invoice_id = i.id
       WHERE ${whose}
       UNION ALL SELECT o.currency, 0, o.paid_at, o.paid_at, o.paid_cents - o.refunded_cents
       FROM shop_orders o WHERE o.paid_at IS NOT NULL AND ${whoseOrder})
       GROUP BY currency ORDER BY paidCents DESC, currency`,
    )
    .all({ id }) as CustomerValue[];
}
