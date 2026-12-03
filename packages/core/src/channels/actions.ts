import { z } from 'zod';
import type { ActionRegistry } from '../workflows/actions.js';
import { sendEmail, type EmailTransport } from './email.js';

/** Adds the "Send email" workflow step, delivering through the given transport. */
export function registerEmailActions(
  registry: ActionRegistry,
  transport: EmailTransport,
): ActionRegistry {
  return registry.register({
    name: 'send_email',
    label: 'Send email',
    description: 'Send an email template to the contact (checks consent and the do-not-send list).',
    params: z.object({ templateId: z.string().min(1) }).strict(),
    run: async ({ ctx, contactId, stepKey }, params) => {
      const message = await sendEmail(ctx, transport, {
        contactId,
        templateId: params.templateId,
        idempotencyKey: `wf:${stepKey}`,
      });
      return {
        messageId: message.id,
        status: message.status,
        ...(message.statusReason === null ? {} : { reason: message.statusReason }),
      };
    },
  });
}
