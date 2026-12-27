import { z } from 'zod';
import { invoiceFromJob } from '../service/visitWork.js';
import { bestSubject } from '../insights/emailResults.js';
import { RetryLater, type ActionRegistry } from '../workflows/actions.js';
import { bestHour, nextInHour, USUAL_HOUR } from './bestTime.js';
import { sendSurvey } from '../service/surveys.js';
import { SamError } from '../errors.js';
import {
  invoiceFromQuote,
  invoiceLabel,
  issueInvoice,
  listInvoices,
  sendInvoice,
  sendPaymentReminder,
} from '../revenue/invoices.js';
import type { Workspace } from '../config/workspace.js';
import { MAX_COPIES, sendEmail, type EmailTransport } from './email.js';
import { runRecord } from './recordFields.js';
import { pdfsOfRun } from '../workflows/pdfLayouts.js';
import { sequenceSender } from './mailboxes.js';
import { sendSms, type SmsTransport } from './sms.js';

/** Adds the "Send email" and "Send a survey" steps, delivering through the given transport. */
export function registerEmailActions(
  registry: ActionRegistry,
  transport: EmailTransport,
  /** Where files that go with an email are kept. */
  workspace?: Workspace,
): ActionRegistry {
  registry.register({
    name: 'send_survey',
    label: 'Send a survey',
    description:
      'Ask how satisfied the contact is (CSAT, 1-5) or how likely they are to recommend you (NPS, 0-10).',
    params: z
      .object({
        survey: z.enum(['csat', 'nps']),
        question: z.string().trim().min(5).max(300).optional(),
      })
      .strict(),
    run: async ({ ctx, contactId, stepKey }, params) => {
      const message = await sendSurvey(ctx, transport, {
        contactId,
        survey: params.survey,
        ...(params.question === undefined ? {} : { question: params.question }),
        idempotencyKey: `wf:${stepKey}`,
      });
      return {
        messageId: message.id,
        status: message.status,
        ...(message.statusReason === null ? {} : { reason: message.statusReason }),
      };
    },
  });
  registry.register({
    name: 'invoice_accepted_quote',
    label: 'Invoice the accepted quote',
    description:
      "Turn the contact's latest accepted quote into an invoice (once), issue it and, unless send is false, email it.",
    params: z
      .object({
        send: z.boolean().optional(),
        dueDays: z.number().int().min(0).max(365).optional(),
      })
      .strict(),
    run: async ({ ctx, contactId }, params) => {
      const quote = ctx.db
        .prepare(
          `SELECT q.id FROM quotes q WHERE q.contact_id = ? AND q.status = 'accepted'
           ORDER BY q.decided_at DESC, q.number DESC LIMIT 1`,
        )
        .get(contactId) as { id: string } | undefined;
      if (quote === undefined) {
        throw new SamError('NOT_FOUND', 'This contact has no accepted quote');
      }
      const draft = invoiceFromQuote(
        ctx,
        quote.id,
        params.dueDays === undefined ? {} : { dueDays: params.dueDays },
      );
      const invoice = issueInvoice(ctx, draft.id);
      if (params.send !== false && invoice.sentAt === null && invoice.status === 'open') {
        await sendInvoice(ctx, transport, invoice.id);
      }
      return { invoiceId: invoice.id, number: invoiceLabel(invoice) };
    },
  });
  registry.register({
    name: 'invoice_visit',
    label: 'Invoice the finished visit',
    description:
      "Turn the products and time of the contact's latest finished visit into an invoice (once), issue it and, unless send is false, email it.",
    params: z.object({ send: z.boolean().optional() }).strict(),
    run: async ({ ctx, contactId }, params) => {
      const visit = ctx.db
        .prepare(
          `SELECT id, invoice_id AS invoiceId FROM field_jobs
           WHERE contact_id = ? AND status = 'done' AND lines <> '[]' ORDER BY done_at DESC LIMIT 1`,
        )
        .get(contactId) as { id: string; invoiceId: string | null } | undefined;
      // Nothing to charge for is no mistake: some visits are free.
      if (visit === undefined) return { invoiceId: null };
      const invoice = issueInvoice(ctx, visit.invoiceId ?? invoiceFromJob(ctx, visit.id).id);
      if (params.send !== false && invoice.sentAt === null && invoice.status === 'open') {
        await sendInvoice(ctx, transport, invoice.id);
      }
      return { invoiceId: invoice.id, number: invoiceLabel(invoice) };
    },
  });
  registry.register({
    name: 'remind_unpaid_invoices',
    label: 'Remind about unpaid invoices',
    description:
      'Email the contact a reminder for each of their overdue invoices (or every open one if overdueOnly is false), with the pay link.',
    params: z.object({ overdueOnly: z.boolean().optional() }).strict(),
    run: async ({ ctx, contactId }, params) => {
      const invoices = listInvoices(ctx, {
        status: 'open',
        contactId,
        ...(params.overdueOnly === false ? {} : { overdue: true }),
      });
      for (const inv of invoices) await sendPaymentReminder(ctx, transport, inv.id);
      return { reminded: invoices.map(invoiceLabel) };
    },
  });
  return registry.register({
    name: 'send_email',
    label: 'Send email',
    description: 'Send an email template to the contact (checks consent and the do-not-send list).',
    params: z
      .object({
        templateId: z.string().min(1),
        /** Another subject line, for an A/B test. */
        subject: z.string().trim().min(1).max(300).optional(),
        /** Send whichever of these subject lines has had the most opens in this automation. */
        bestOf: z.array(z.string().trim().min(1).max(300)).min(2).max(5).optional(),
        /** Wait for the hour this person usually reads, counted from this moment on. */
        bestTimeAfter: z.iso.datetime({ offset: true }).optional(),
        /** The hour for people SAM knows too little about. */
        usualHour: z.number().int().min(0).max(23).optional(),
        copyTo: z
          .array(z.email().max(254))
          .max(MAX_COPIES)
          .meta({ title: 'Also send a copy to these email addresses, like a colleague' })
          .optional(),
        attachPdfs: z
          .boolean()
          .meta({ title: 'Attach the PDFs this automation made for them' })
          .optional(),
      })
      .strict(),
    run: async ({ ctx, contactId, stepKey, workflowId, enrollmentId }, params) => {
      if (params.bestTimeAfter !== undefined) {
        const usual = params.usualHour ?? USUAL_HOUR;
        const { hour } = bestHour(ctx, contactId, { hour: usual, from: 'usual' });
        const at = nextInHour(ctx, hour, new Date(params.bestTimeAfter));
        if (at > ctx.now()) throw new RetryLater('Waiting for the best time for this person', at);
      }
      const subject =
        params.bestOf === undefined
          ? params.subject
          : bestSubject(
              ctx,
              params.templateId,
              workflowId,
              params.bestOf,
              stepKey.slice(stepKey.indexOf(':') + 1),
            );
      const sender = sequenceSender(ctx, enrollmentId);
      const message = await sendEmail(ctx, transport, {
        contactId,
        templateId: params.templateId,
        idempotencyKey: `wf:${stepKey}`,
        ...(subject === undefined ? {} : { subject }),
        cc: [...sender.cc, ...(params.copyTo ?? [])].slice(0, MAX_COPIES),
        ...(sender.userId === null
          ? {}
          : {
              signatureOf: sender.userId,
              sendAs: { userId: sender.userId, inTheirName: true },
            }),
        workspace,
        ...(params.attachPdfs === true ? { fileIds: pdfsOfRun(ctx, enrollmentId) } : {}),
        about: runRecord(ctx, enrollmentId),
        strictAbout: false,
      });
      return {
        messageId: message.id,
        status: message.status,
        ...(subject === undefined ? {} : { subject }),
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
