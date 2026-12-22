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
  firstPaidAt: string;
  lastPaidAt: string;
}

/** One row per currency they have paid in, the largest first. */
export function customerValue(ctx: Ctx, type: 'contact' | 'company', id: string): CustomerValue[] {
  if (type === 'contact') getContact(ctx, id);
  else getCompany(ctx, id);
  const whose =
    type === 'contact'
      ? 'i.contact_id = @id'
      : `(i.company_id = @id OR (i.company_id IS NULL
          AND i.contact_id IN (SELECT c.id FROM contacts c WHERE c.company_id = @id)))`;
  return ctx.db
    .prepare(
      `SELECT i.currency, count(*) AS invoices, min(p.first) AS firstPaidAt, max(p.last) AS lastPaidAt,
         sum(p.paid - coalesce((SELECT sum(n.refund_cents) FROM credit_notes n
                                WHERE n.invoice_id = i.id), 0)) AS paidCents
       FROM invoices i JOIN (SELECT invoice_id, sum(amount_cents) AS paid, min(paid_at) AS first,
           max(paid_at) AS last FROM payments GROUP BY invoice_id) p ON p.invoice_id = i.id
       WHERE ${whose} GROUP BY i.currency ORDER BY paidCents DESC, i.currency`,
    )
    .all({ id }) as CustomerValue[];
}
