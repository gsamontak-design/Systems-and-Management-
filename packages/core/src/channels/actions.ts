import { z } from 'zod';
import type { ActionRegistry } from '../workflows/actions.js';
import { sendEmail, type EmailTransport } from './email.js';
import { sendSms, type SmsTransport } from './sms.js';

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

/** Adds the "Send a text" workflow step (SMS or WhatsApp), through the given transport. */
export function registerSmsActions(
  registry: ActionRegistry,
  transport: SmsTransport,
): ActionRegistry {
  return registry.register({
    name: 'send_sms',
    label: 'Send a text',
    description:
      'Text the contact (SMS or WhatsApp). Checks consent, skips night-time, adds "Reply STOP to opt out".',
    params: z
      .object({
        text: z.string().trim().min(1).max(1500),
        via: z.enum(['sms', 'whatsapp']).optional(),
        kind: z.enum(['marketing', 'transactional']).optional(),
      })
      .strict(),
    run: async ({ ctx, contactId, stepKey }, params) => {
      const message = await sendSms(ctx, transport, {
        contactId,
        text: params.text,
        ...(params.via === undefined ? {} : { via: params.via }),
        ...(params.kind === undefined ? {} : { kind: params.kind }),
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
