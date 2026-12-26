import { SamError } from '../errors.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { chatMessages, getChat } from '../channels/chat.js';
import { replyAsTeam } from '../channels/chatAnswers.js';
import type { EmailTransport } from '../channels/email.js';
import { senderFor } from '../channels/mailboxes.js';
import { signatureParts } from '../channels/signature.js';
import { sendSms, type SmsTransport } from '../channels/sms.js';
import { assertMayAnswer, sendNoted, socialConversationOf } from '../channels/socialInbox.js';
import { renderBody } from '../channels/templates.js';
import type { SocialDeps } from '../marketing/socialNetworks.js';
import { getSettings } from '../settings/settings.js';
import {
  createTicket,
  getTicket,
  replyToTicket,
  type CreateTicketInput,
  type TicketMessage,
  type TicketStatus,
} from './tickets.js';

/**
 * Tickets meet the channels here: a chat becomes a ticket, and an answer goes back the way
 * the customer wrote (chat, email or text).
 */

/** Turns a website chat into a ticket, with its messages so far. */
export function ticketFromChat(
  ctx: Ctx,
  chatId: string,
  input: Partial<Pick<CreateTicketInput, 'subject' | 'priority' | 'assignee' | 'tags'>> = {},
) {
  const chat = getChat(ctx, chatId);
  const messages = chatMessages(ctx, chatId);
  const first = messages.find((m) => m.direction === 'in')?.text ?? 'Website chat';
  return ctx.db.transaction(() => {
    const ticket = createTicket(ctx, {
      subject: input.subject ?? (first.length > 80 ? `${first.slice(0, 77)}...` : first),
      channel: 'chat',
      sourceRef: `chat:${chat.id}`,
      ...(chat.contactId === null ? {} : { contactId: chat.contactId }),
      ...(input.priority === undefined ? {} : { priority: input.priority }),
      ...(input.assignee === undefined ? {} : { assignee: input.assignee }),
      ...(input.tags === undefined ? {} : { tags: input.tags }),
    });
    const insert = ctx.db.prepare(
      `INSERT INTO ticket_messages (id, ticket_id, kind, body, external_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const m of messages) {
      insert.run(
        ctx.newId(),
        ticket.id,
        m.direction === 'in' ? 'customer' : 'reply',
        m.text,
        `chat:${m.id}`,
        m.createdAt,
      );
    }
    return ticket;
  })();
}

export interface AnswerDeps {
  email?: EmailTransport;
  sms?: SmsTransport;
  social?: SocialDeps;
}

/**
 * Answers a ticket and sends the answer the way the customer wrote: into their chat, by
 * email (threaded with their emails, so their reply comes back to this ticket), by text, or on
 * the social network they used.
 * Internal notes are only saved.
 */
export async function answerTicket(
  ctx: Ctx,
  ticketId: string,
  input: { body: string; author?: string; internal?: boolean; status?: TicketStatus },
  deps: AnswerDeps = {},
): Promise<{ message: TicketMessage; sentBy: 'chat' | 'email' | 'sms' | 'social' | null }> {
  const ticket = getTicket(ctx, ticketId);
  const social = input.internal === true ? null : socialConversationOf(ctx, ticketId);
  if (social !== null) assertMayAnswer(ctx, social, input.body.trim());
  const message = replyToTicket(ctx, ticketId, input);
  if (input.internal === true) return { message, sentBy: null };
  if (social !== null) {
    await sendNoted(ctx, social, message.body, deps.social ?? {});
    return { message, sentBy: 'social' };
  }
  if (ticket.channel === 'chat' && ticket.sourceRef?.startsWith('chat:') === true) {
    const chat = replyAsTeam(ctx, ticket.sourceRef.slice('chat:'.length), message.body);
    ctx.db
      .prepare('UPDATE ticket_messages SET external_id = ? WHERE id = ?')
      .run(`chat:${chat.id}`, message.id);
    return { message, sentBy: 'chat' };
  }
  if (ticket.channel === 'sms' && deps.sms !== undefined && ticket.contactId !== null) {
    await sendSms(ctx, deps.sms, {
      contactId: ticket.contactId,
      text: message.body,
      kind: 'transactional',
      // A ticket made from a WhatsApp conversation is answered on WhatsApp.
      via:
        ctx.db
          .prepare("SELECT 1 FROM mail_conversations WHERE ticket_id = ? AND channel = 'whatsapp'")
          .get(ticketId) === undefined
          ? 'sms'
          : 'whatsapp',
      idempotencyKey: `ticket:${message.id}`,
    });
    return { message, sentBy: 'sms' };
  }
  if (deps.email !== undefined && ticket.contactId !== null) {
    await sendTicketEmail(ctx, deps.email, ticket.id, message);
    return { message, sentBy: 'email' };
  }
  return { message, sentBy: null };
}

const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

async function sendTicketEmail(
  ctx: Ctx,
  transport: EmailTransport,
  ticketId: string,
  message: TicketMessage,
): Promise<void> {
  const settings = getSettings(ctx);
  if (settings === null) throw new SamError('VALIDATION', 'Add your business details first');
  const ticket = getTicket(ctx, ticketId);
  const contact = getContact(ctx, ticket.contactId ?? '');
  if (contact.email === null) throw new SamError('VALIDATION', 'The customer has no email address');
  // Thread with the customer's last email, so mail apps show one conversation.
  const last = ctx.db
    .prepare(
      `SELECT external_id FROM ticket_messages WHERE ticket_id = ? AND kind = 'customer'
         AND external_id LIKE 'mail:%' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(ticketId) as { external_id: string } | undefined;
  // A ticket made from an email is answered from the mailbox that email came to.
  const mailboxId = ctx.db
    .prepare('SELECT mailbox_id FROM mail_conversations WHERE ticket_id = ? LIMIT 1')
    .pluck()
    .get(ticketId) as string | null | undefined;
  const lastMail = last?.external_id.slice('mail:'.length);
  const id = message.id;
  const subject = oneLine(`Re: ${ticket.subject} [#${String(ticket.number)}]`);
  const body = renderBody(message.body);
  const by = ctx.actor?.kind === 'user' ? ctx.actor.id : null;
  const signature = signatureParts(ctx, by ?? undefined);
  const headers: Record<string, string> = { 'X-SAM-Message-Id': id };
  if (lastMail !== undefined) {
    headers['In-Reply-To'] = lastMail;
    headers.References = lastMail;
  }
  ctx.db
    .prepare(
      `INSERT INTO messages (id, channel, contact_id, to_address, subject, status, ticket_id, created_at)
       VALUES (?, 'email', ?, ?, ?, 'sending', ?, ?)`,
    )
    .run(id, contact.id, contact.email, subject, ticket.id, timestamp(ctx));
  try {
    const { providerMessageId } = await transport.send({
      ...senderFor(ctx, settings, { mailboxId }),
      to: contact.email,
      subject,
      text: body.text + signature.text,
      html: `<!doctype html><html><body>\n${body.html}${signature.html}\n</body></html>`,
      headers,
      messageId: id,
    });
    ctx.db
      .prepare(
        "UPDATE messages SET status = 'sent', provider_message_id = ?, sent_at = ? WHERE id = ?",
      )
      .run(providerMessageId, timestamp(ctx), id);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.db
      .prepare("UPDATE messages SET status = 'failed', status_reason = ? WHERE id = ?")
      .run(reason.slice(0, 500), id);
    throw new SamError('CONFLICT', `The answer was saved but not emailed: ${reason}`, {
      cause: error,
    });
  }
}
