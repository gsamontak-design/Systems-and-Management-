import { z } from 'zod';
import { dataQualityRecords } from '../crm/dataQuality.js';
import type { AiTool } from './tools.js';

/** A contact's name and email, as the other tools give them. */
const contactIdentity = `coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' ||
  coalesce(c.last_name, '')), ''), c.email, c.phone) AS contact, c.email`;

const nothing = z.object({}).strict();

/** Looking things up that only agents need: who is new, what is untidy, which deals wait. */
export function agentReadTools(): AiTool[] {
  return [
    {
      name: 'new_contacts',
      description:
        'Contacts added in the last days (7 unless you say), newest first, with their stage, where they came from and who looks after them.',
      kind: 'read',
      params: z.object({ days: z.number().int().min(1).max(90).optional() }).strict(),
      run: (ctx, p) => {
        const { days } = p as { days?: number };
        const since = new Date(ctx.now().getTime() - (days ?? 7) * 86_400_000).toISOString();
        return ctx.db
          .prepare(
            `SELECT ${contactIdentity}, c.lifecycle_stage AS stage, c.source, u.name AS owner,
               substr(c.created_at, 1, 10) AS added
             FROM contacts c LEFT JOIN users u ON u.id = c.owner_id
             WHERE c.archived_at IS NULL AND c.created_at >= ? ORDER BY c.created_at DESC LIMIT 25`,
          )
          .all(since);
      },
    },
    {
      name: 'records_to_tidy',
      description:
        'Contacts whose details look wrong, or who have no email, no phone or no owner. Use get_contact to see one in full.',
      kind: 'read',
      params: nothing,
      run: (ctx) => {
        const some = (issue: string) =>
          dataQualityRecords(ctx, { type: 'contact', issue, limit: 10 }).items;
        return {
          looksWrong: some('wrong').map((r) => ({ contact: r.name, wrong: r.wrong })),
          noEmail: some('missing:email').map((r) => r.name),
          noPhone: some('missing:phone').map((r) => r.name),
          noOwner: some('missing:ownerId').map((r) => r.name),
        };
      },
    },
    {
      name: 'deals_without_follow_up',
      description:
        'Open deals with no open task on the deal or its contact, the ones left alone longest first.',
      kind: 'read',
      params: nothing,
      run: (ctx) =>
        ctx.db
          .prepare(
            `SELECT d.name AS deal, ${contactIdentity}, s.name AS stage,
               substr(d.updated_at, 1, 10) AS lastChanged
             FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id
             LEFT JOIN contacts c ON c.id = d.contact_id
             WHERE d.archived_at IS NULL AND s.outcome = 'open' AND NOT EXISTS
               (SELECT 1 FROM tasks t WHERE t.status = 'open'
                  AND (t.deal_id = d.id OR t.contact_id = d.contact_id))
             ORDER BY d.updated_at LIMIT 20`,
          )
          .all(),
    },
  ];
}
