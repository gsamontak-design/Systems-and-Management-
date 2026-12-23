import type { Ctx } from '../crm/context.js';

/** Email addresses that can't exist: ".invalid" is reserved, so no mail server takes them. */
export const SAMPLE_DOMAIN = 'sample.invalid';

/** Whether SAM made this contact up. Given a real address, it is the business's own. */
export function isSampleContact(ctx: Ctx, contactId: string): boolean {
  return (
    ctx.db
      .prepare(
        `SELECT 1 FROM sample_records s JOIN contacts c ON c.id = s.record_id
         WHERE s.kind = 'contact' AND s.record_id = ? AND c.email LIKE '%@${SAMPLE_DOMAIN}'`,
      )
      .get(contactId) !== undefined
  );
}
