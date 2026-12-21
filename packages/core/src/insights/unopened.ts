import type { Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import { emailBlocker } from '../channels/email.js';
import { getTemplate } from '../channels/templates.js';
import { getSettings } from '../settings/settings.js';

/** The automation step of a second send. Its id marks the emails and runs that are one. */
export const SEND_AGAIN_STEP = 'send_again';

/**
 * Who a marketing email can go to a second time: they last got it at least 24 hours ago,
 * did nothing with it (no open, click or reply), it didn't bounce or make them unsubscribe,
 * they aren't getting a second send already, and they may be emailed now.
 */
export function unopenedRecipients(ctx: Ctx, templateId: string): string[] {
  const template = getTemplate(ctx, templateId);
  if (template.kind !== 'marketing') {
    throw new SamError('VALIDATION', 'Only marketing emails can be sent again');
  }
  if (getSettings(ctx)?.publicBaseUrl === undefined) {
    throw new SamError(
      'CONFLICT',
      "SAM can't see who opens your emails yet. Add a tracking link address in Settings first",
    );
  }
  const rows = ctx.db
    .prepare(
      `SELECT m.contact_id AS id FROM messages m
       WHERE m.template_id = @templateId AND m.channel = 'email' AND m.status = 'sent'
         AND m.contact_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM events e JOIN messages x ON x.id = json_extract(e.properties, '$.messageId')
           WHERE e.contact_id = m.contact_id AND x.template_id = @templateId
             AND e.type IN ('email.opened', 'email.clicked', 'email.replied', 'email.bounced', 'email.unsubscribed'))
         AND NOT EXISTS (
           SELECT 1 FROM enrollments en
           JOIN workflow_versions v ON v.workflow_id = en.workflow_id AND v.version = en.version
           JOIN json_each(v.definition, '$.nodes') node
           WHERE en.contact_id = m.contact_id AND en.status = 'active'
             AND json_extract(node.value, '$.id') = @step
             AND json_extract(node.value, '$.params.templateId') = @templateId)
       GROUP BY m.contact_id
       HAVING MAX(m.sent_at) <= @before
         AND SUM(coalesce(substr(m.idempotency_key, -length(@step) - 1) = ':' || @step, 0)) = 0
       ORDER BY m.contact_id`,
    )
    .all({
      templateId,
      step: SEND_AGAIN_STEP,
      before: new Date(ctx.now().getTime() - 86_400_000).toISOString(),
    }) as { id: string }[];
  return rows.map((r) => r.id).filter((id) => emailBlocker(ctx, id, template) === null);
}
