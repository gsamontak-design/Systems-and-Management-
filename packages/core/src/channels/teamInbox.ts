import { createHash } from 'node:crypto';
import { z } from 'zod';
import { SamError } from '../errors.js';
import { findContactByEmail, getContact, allEmails } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { normalizeEmail } from '../crm/normalize.js';
import { parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { addCustomerMessage, createTicket, type Ticket } from '../service/tickets.js';
import { needSettings } from '../revenue/documents.js';
import { findMentions } from '../team/mentions.js';
import { listUsers } from '../team/users.js';
import { sendBlocker } from './consent.js';
import { copiesFor, type EmailTransport } from './email.js';
import { neverSaveList, ownAddresses, senderFor } from './mailboxes.js';
import { isNeverSaved } from './neverSaved.js';
import { mailId, replyText } from './replies.js';
import { signatureParts } from './signature.js';
import { renderBody } from './templates.js';
import { giveTextToAi } from './textAnswers.js';

/**
 * The team inbox: email with contacts, sent and received by the connected mailboxes, kept as
 * conversations with an owner, open or done. Each email is also on the contact's timeline
 * (see recordSavedEmail). Only email with people who are contacts is ever saved, and never
 * email with an address on the private list.
 */
export interface MailToSave {
  messageId: string | null;
  /** Message ids from In-Reply-To and References. */
  refs: string[];
  from: string;
  to: string[];
  cc: string[];
  /** Only known for email we sent. */
  bcc?: string[];
  subject: string;
  text: string;
  at: Date;
  /** The names of its files; the files stay in the mailbox. */
  attachments?: string[];
}

const MAX_BODY = 50_000;

/**
 * Puts one saved email on a contact's timeline, once: an `email.saved` event with what the
 * person wrote. A reply that is already there as `email.replied` (or `email.auto_reply`) is
 * left as it is, so whoever reads emails from the timeline listens for those types too.
 */
export function recordSavedEmail(
  ctx: Ctx,
  input: {
    contactId: string;
    /** From mailId(): the same email is recorded once for each contact. */
    mailId: string;
    /** Its row in mail_messages. */
    emailId: string;
    direction: 'in' | 'out';
    subject: string;
    text: string;
    from: string;
    to: string[];
    at: string;
  },
): void {
  const known = ctx.db
    .prepare('SELECT 1 FROM events WHERE idempotency_key = ? AND contact_id = ?')
    .get(`mail:${input.mailId}`, input.contactId);
  if (known !== undefined) return;
  const { contactId, mailId: id, at, ...about } = input;
  recordEvent(ctx, {
    type: 'email.saved',
    contactId,
    source: 'system',
    occurredAt: at,
    properties: {
      ...about,
      subject: about.subject.slice(0, 300),
      to: about.to.slice(0, 20),
      text: replyText(about.text),
    },
    idempotencyKey: `saved:${contactId}:${createHash('sha256').update(id).digest('hex')}`,
  });
}

const clean = (addresses: readonly string[]) =>
  [...new Set(addresses.map((a) => normalizeEmail(a)))].filter((a) => a !== null);

/** The contacts an email is with: who wrote it, or everyone it was sent to. */
function contactsOf(ctx: Ctx, sent: boolean, mail: Pick<MailToSave, 'from' | 'to' | 'cc' | 'bcc'>) {
  const people = clean(sent ? [...mail.to, ...mail.cc, ...(mail.bcc ?? [])] : [mail.from]);
  if (people.length === 0) return [];
  const own = ownAddresses(ctx);
  const ids = people.flatMap((a) => (own.has(a) ? [] : (findContactByEmail(ctx, a)?.id ?? [])));
  return [...new Set(ids)];
}

/**
 * Whether an email may be saved, from its addresses alone: it is with a contact, and nobody on
 * the private list is in it. So private mail is never even downloaded.
 */
export function maySaveMail(
  ctx: Ctx,
  sent: boolean,
  mail: Pick<MailToSave, 'messageId' | 'from' | 'to' | 'cc' | 'bcc'>,
): boolean {
  const never = neverSaveList(ctx);
  if (
    [mail.from, ...mail.to, ...mail.cc, ...(mail.bcc ?? [])].some((a) => isNeverSaved(a, never))
  ) {
    return false;
  }
  if (mail.messageId !== null) {
    const saved = ctx.db
      .prepare('SELECT 1 FROM mail_messages WHERE message_id = ?')
      .get(mailId({ ...mail, subject: '', text: '' }));
    // Someone may have been added to contacts since a colleague's copy, but once is enough.
    if (saved !== undefined) return false;
    if (sent && sentBySam(ctx, mail.messageId)) return false;
    if (repliedContact(ctx, mail.messageId) !== null) return true;
  }
  return contactsOf(ctx, sent, mail).length > 0;
}

/** Email SAM sent itself is on the timeline already. */
function sentBySam(ctx: Ctx, messageId: string): boolean {
  const id = /^<?([^@<>\s]+)@/.exec(messageId)?.[1];
  return (
    id !== undefined && ctx.db.prepare('SELECT 1 FROM messages WHERE id = ?').get(id) !== undefined
  );
}

/** The contact receiveEmail put an answer on, also when it came from another address. */
function repliedContact(ctx: Ctx, messageId: string): string | null {
  return (
    (ctx.db
      .prepare('SELECT contact_id FROM events WHERE idempotency_key = ?')
      .pluck()
      .get(`mail:${messageId}`) as string | null | undefined) ?? null
  );
}

/**
 * Saves one email. Safe to repeat. Returns the conversation, or null when it is not to be saved.
 */
export function saveMail(
  ctx: Ctx,
  mail: MailToSave,
  options: {
    /** We wrote it (it was in the Sent folder, or a team member logged it). */
    sent: boolean;
    mailboxId?: string;
    /** Whose mailbox it is: they look after new conversations in it. */
    ownerId?: string | null;
    /** New mail, to be answered. Without it, it is only kept (older mail, automatic replies). */
    fresh?: boolean;
    /** The contact, when a person said whose email it is. */
    contactId?: string;
    /** Who logged it. */
    author?: string;
  },
): string | null {
  if (options.contactId === undefined && !maySaveMail(ctx, options.sent, mail)) return null;
  const replied = mail.messageId === null ? null : repliedContact(ctx, mail.messageId);
  const contactIds =
    options.contactId !== undefined
      ? [options.contactId]
      : !options.sent && replied !== null
        ? [replied]
        : contactsOf(ctx, options.sent, mail);
  const [contactId] = contactIds;
  const id = mailId(mail);
  if (contactId === undefined) return null;
  if (ctx.db.prepare('SELECT 1 FROM mail_messages WHERE message_id = ?').get(id) !== undefined) {
    return null;
  }
  // Mail clocks can be wrong; never record things in the future.
  const at = new Date(
    Math.min(Number.isNaN(mail.at.getTime()) ? Infinity : mail.at.getTime(), ctx.now().getTime()),
  ).toISOString();
  const body = mail.text.replace(/\r\n/g, '\n').trim().slice(0, MAX_BODY);
  const refs = [...new Set(mail.refs)].slice(-50);
  return ctx.db.transaction(() => {
    const subject = mail.subject.trim().slice(0, 300) || '(no subject)';
    const conversationId =
      findConversation(ctx, contactId, refs) ??
      startConversation(ctx, {
        contactId,
        subject,
        mailboxId: options.mailboxId ?? null,
        assigneeId: options.ownerId ?? null,
        at,
      });
    const emailId = ctx.newId();
    const to = clean(mail.to);
    insertMessage(ctx, {
      id: emailId,
      conversationId,
      kind: options.sent ? 'out' : 'in',
      messageId: id,
      refs,
      from: normalizeEmail(mail.from) ?? mail.from.slice(0, 254),
      to,
      cc: clean(mail.cc),
      body,
      attachments: (mail.attachments ?? []).slice(0, 50).map((n) => n.slice(0, 200)),
      author: options.author ?? null,
      at,
    });
    ctx.db
      .prepare(
        'UPDATE mail_conversations SET last_message_at = max(last_message_at, ?) WHERE id = ?',
      )
      .run(at, conversationId);
    for (const who of contactIds) {
      recordSavedEmail(ctx, {
        contactId: who,
        mailId: id,
        emailId,
        direction: options.sent ? 'out' : 'in',
        subject,
        text: mail.text,
        from: mail.from,
        to,
        at,
      });
    }
    if (options.sent) {
      // Answered from somewhere else, like a phone.
      if (options.fresh === true) {
        ctx.db.prepare('UPDATE mail_conversations SET unread = 0 WHERE id = ?').run(conversationId);
      }
    } else if (options.fresh === true) {
      arrived(ctx, conversationId, `mail:${id}`, replyText(mail.text) || subject, at);
    }
    return conversationId;
  })();
}

/** New mail (or a text) from a customer: it waits for an answer, in the inbox or on its ticket. */
export function arrived(ctx: Ctx, id: string, key: string, text: string, at: string): void {
  // A support mailbox has just made a ticket of it, or added it to one.
  const made = ctx.db
    .prepare('SELECT ticket_id FROM ticket_messages WHERE external_id = ?')
    .pluck()
    .get(key) as string | undefined;
  const ticketId = made ?? conversationRow(ctx, id).ticket_id;
  if (ticketId === null) {
    ctx.db
      .prepare("UPDATE mail_conversations SET status = 'open', unread = unread + 1 WHERE id = ?")
      .run(id);
    return;
  }
  if (made === undefined) {
    addCustomerMessage(ctx, ticketId, { body: text, externalId: key, at: new Date(at) });
  }
  ctx.db.prepare('UPDATE mail_conversations SET ticket_id = ? WHERE id = ?').run(ticketId, id);
}

/**
 * The conversation an email belongs to: one with the same contact that has an email it answers,
 * or that answers the same one. Never another contact's, whatever the email says it answers.
 */
function findConversation(ctx: Ctx, contactId: string, refs: string[]): string | null {
  if (refs.length === 0) return null;
  const found = ctx.db
    .prepare(
      `SELECT c.id FROM mail_conversations c JOIN mail_messages m ON m.conversation_id = c.id
       WHERE c.contact_id = @contactId AND (m.message_id IN (SELECT value FROM json_each(@refs))
         OR EXISTS (SELECT 1 FROM json_each(m.refs) r
                    WHERE r.value IN (SELECT value FROM json_each(@refs))))
       ORDER BY m.created_at DESC LIMIT 1`,
    )
    .pluck()
    .get({ contactId, refs: JSON.stringify(refs) }) as string | undefined;
  return found ?? null;
}

export function startConversation(
  ctx: Ctx,
  c: {
    contactId: string;
    channel?: MailConversation['channel'];
    subject: string;
    mailboxId: string | null;
    assigneeId: string | null;
    at: string;
  },
): string {
  const id = ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO mail_conversations (id, contact_id, mailbox_id, subject, assignee_id, status, created_at, last_message_at, channel)
       VALUES (?, ?, ?, ?, ?, 'done', ?, ?, ?)`,
    )
    .run(id, c.contactId, c.mailboxId, c.subject, c.assigneeId, c.at, c.at, c.channel ?? 'email');
  return id;
}

export function insertMessage(
  ctx: Ctx,
  m: {
    id: string;
    conversationId: string;
    kind: 'in' | 'out' | 'note';
    messageId?: string;
    refs?: string[];
    from: string;
    to?: string[];
    cc?: string[];
    body: string;
    attachments?: string[];
    author: string | null;
    at: string;
  },
): void {
  ctx.db
    .prepare(
      `INSERT INTO mail_messages (id, conversation_id, kind, message_id, refs, from_address,
         to_addresses, cc, body, attachments, author, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      m.id,
      m.conversationId,
      m.kind,
      m.messageId ?? null,
      JSON.stringify(m.refs ?? []),
      m.from,
      JSON.stringify(m.to ?? []),
      JSON.stringify(m.cc ?? []),
      m.body,
      JSON.stringify(m.attachments ?? []),
      m.author,
      m.at,
    );
}

const INBOX_CHANNELS = ['email', 'sms', 'whatsapp', 'facebook', 'instagram', 'telegram'] as const;

export interface MailConversation {
  id: string;
  /** Null when the contact is hidden from whoever is looking. */
  contactId: string | null;
  contactName: string;
  /** Emails, texts, or messages on WhatsApp and the social networks (see socialInbox.ts). */
  channel: (typeof INBOX_CHANNELS)[number];
  mailboxId: string | null;
  mailboxName: string | null;
  subject: string;
  assigneeId: string | null;
  status: 'open' | 'done';
  unread: number;
  ticketId: string | null;
  lastMessageAt: string;
  /** The start of the last email. */
  preview: string;
}

export interface MailMessage {
  id: string;
  kind: 'in' | 'out' | 'note';
  from: string;
  to: string[];
  cc: string[];
  body: string;
  attachments: string[];
  author: string | null;
  /** Why it was not sent, or null. */
  problem: string | null;
  createdAt: string;
}

export interface ConversationRow {
  id: string;
  contact_id: string | null;
  channel: MailConversation['channel'];
  mailbox_id: string | null;
  subject: string;
  assignee_id: string | null;
  status: 'open' | 'done';
  unread: number;
  ticket_id: string | null;
  last_message_at: string;
  mailbox_name: string | null;
  contact_name: string | null;
  contact_email: string | null;
  contact_phone: string | null;
  preview: string | null;
}

const SELECT = `SELECT c.id, c.contact_id, c.channel, c.mailbox_id, c.subject, c.assignee_id, c.status, c.unread,
    c.ticket_id, c.last_message_at, b.name AS mailbox_name, p.email AS contact_email,
    p.phone AS contact_phone,
    trim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')) AS contact_name,
    (SELECT substr(m.body, 1, 200) FROM mail_messages m WHERE m.conversation_id = c.id
       AND m.kind <> 'note' ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS preview
  FROM mail_conversations c LEFT JOIN contacts p ON p.id = c.contact_id
  LEFT JOIN mailboxes b ON b.id = c.mailbox_id`;

export const mailFromRow = (r: ConversationRow): MailConversation => ({
  id: r.id,
  contactId: r.contact_id,
  contactName:
    (r.contact_name === '' ? null : r.contact_name) ??
    r.contact_email ??
    r.contact_phone ??
    'A customer',
  channel: r.channel,
  mailboxId: r.mailbox_id,
  mailboxName: r.mailbox_name,
  subject: r.subject,
  assigneeId: r.assignee_id,
  status: r.status,
  unread: r.unread,
  ticketId: r.ticket_id,
  lastMessageAt: r.last_message_at,
  preview: (r.preview ?? '').replace(/\s+/g, ' ').trim(),
});

export function conversationRow(ctx: Ctx, id: string): ConversationRow {
  const row = ctx.db.prepare(`${SELECT} WHERE c.id = ?`).get(id) as ConversationRow | undefined;
  if (row === undefined) throw new SamError('NOT_FOUND', 'That conversation was not found');
  return row;
}

const listSchema = z
  .object({
    status: z.enum(['open', 'done']).optional(),
    /** Someone's id, or "none" for the ones nobody looks after yet. */
    assignee: z.string().min(1).optional(),
    contactId: z.string().min(1).optional(),
    channel: z.enum(INBOX_CHANNELS).optional(),
    search: z.string().trim().max(200).optional(),
    limit: z.number().int().min(1).max(1000).optional(),
  })
  .strict();

/** Conversations, the latest first. `more` says there are others beyond the limit. */
export function listMail(
  ctx: Ctx,
  options: z.input<typeof listSchema> = {},
): { items: MailConversation[]; more: boolean } {
  const v = parseInput(listSchema, options, 'inbox filter');
  const limit = v.limit ?? 50;
  const where = ['1'];
  if (v.status !== undefined) where.push('c.status = @status');
  if (v.assignee !== undefined) {
    where.push(v.assignee === 'none' ? 'c.assignee_id IS NULL' : 'c.assignee_id = @assignee');
  }
  if (v.contactId !== undefined) where.push('c.contact_id = @contactId');
  if (v.channel !== undefined) where.push('c.channel = @channel');
  if (v.search !== undefined && v.search !== '') {
    where.push(`(instr(lower(c.subject), lower(@search)) > 0
      OR instr(lower(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '') || ' ' || coalesce(p.email, '') || ' ' || coalesce(p.phone, '')), lower(@search)) > 0
      OR EXISTS (SELECT 1 FROM mail_messages m WHERE m.conversation_id = c.id
                 AND instr(lower(m.body), lower(@search)) > 0))`);
  }
  const rows = ctx.db
    .prepare(
      `${SELECT} WHERE ${where.join(' AND ')} ORDER BY c.last_message_at DESC, c.id LIMIT @limit`,
    )
    .all({
      status: null,
      assignee: null,
      contactId: null,
      channel: null,
      search: null,
      ...v,
      limit: limit + 1,
    });
  return {
    items: (rows as ConversationRow[]).slice(0, limit).map(mailFromRow),
    more: rows.length > limit,
  };
}

interface MessageRow {
  id: string;
  kind: MailMessage['kind'];
  message_id: string | null;
  from_address: string;
  to_addresses: string;
  cc: string;
  body: string;
  attachments: string;
  author: string | null;
  problem: string | null;
  created_at: string;
}

const messageRows = (ctx: Ctx, id: string) =>
  ctx.db
    .prepare('SELECT * FROM mail_messages WHERE conversation_id = ? ORDER BY created_at, id')
    .all(id) as MessageRow[];

const list = (json: string) => JSON.parse(json) as string[];

export function getMail(
  ctx: Ctx,
  id: string,
): {
  conversation: MailConversation;
  messages: MailMessage[];
  /** Who an answer goes to, and who else was on the last email. */
  replyTo: string | null;
  others: string[];
} {
  const conversation = mailFromRow(conversationRow(ctx, id));
  const rows = messageRows(ctx, id);
  const mails = rows.filter((m) => m.kind !== 'note' && m.problem === null);
  const replyTo =
    conversation.channel === 'email'
      ? answerAddress(ctx, conversation.contactId, mails)
      : conversation.contactId === null
        ? null
        : conversation.channel === 'sms' || conversation.channel === 'whatsapp'
          ? getContact(ctx, conversation.contactId).phone
          : conversation.contactName;
  const last = mails.at(-1);
  const own = ownAddresses(ctx);
  const others =
    last === undefined || conversation.channel !== 'email'
      ? []
      : clean([...list(last.to_addresses), ...list(last.cc)]).filter(
          (a) => a !== replyTo && !own.has(a) && a !== last.from_address,
        );
  return {
    conversation,
    messages: rows.map((m) => ({
      id: m.id,
      kind: m.kind,
      from: m.from_address,
      to: list(m.to_addresses),
      cc: list(m.cc),
      body: m.body,
      attachments: list(m.attachments),
      author: m.author,
      problem: m.problem,
      createdAt: m.created_at,
    })),
    replyTo,
    others,
  };
}

/** The address the customer last wrote from, else the one we last wrote to, else their main one. */
function answerAddress(ctx: Ctx, contactId: string | null, mails: MessageRow[]): string | null {
  const wrote = mails.findLast((m) => m.kind === 'in')?.from_address;
  if (wrote !== undefined) return wrote;
  if (contactId === null) return null;
  const contact = getContact(ctx, contactId);
  const theirs = allEmails(ctx, contact);
  const sentTo = mails.at(-1);
  return (
    (sentTo === undefined ? [] : list(sentTo.to_addresses)).find((a) => theirs.includes(a)) ??
    contact.email
  );
}

const bodySchema = z.string().trim().min(1, 'write something first').max(MAX_BODY);

const replySchema = z
  .object({
    body: bodySchema,
    cc: z.array(z.string()).optional(),
    /** Nothing more to do here once it is sent. */
    done: z.boolean().optional(),
  })
  .strict();

/**
 * Answers by email, from the mailbox the conversation came in through. Mail apps show it in
 * the same conversation, and the customer's next answer comes back to it here.
 */
export async function replyToMail(
  ctx: Ctx,
  transport: EmailTransport,
  id: string,
  input: z.input<typeof replySchema>,
): Promise<MailConversation> {
  const v = parseInput(replySchema, input, 'answer');
  const c = conversationRow(ctx, id);
  if (c.channel === 'sms' || c.channel === 'whatsapp') {
    throw new SamError('CONFLICT', 'They wrote by text. Answer by text.');
  }
  if (c.channel !== 'email') {
    throw new SamError('CONFLICT', 'They wrote on a social network. Answer there.');
  }
  if (c.ticket_id !== null) {
    throw new SamError('CONFLICT', 'This is a ticket now. Answer it there.');
  }
  // Only the covered view of someone limited has none, and changes don't run on that.
  const contactId = c.contact_id ?? '';
  const settings = needSettings(ctx);
  const mails = messageRows(ctx, id).filter((m) => m.kind !== 'note' && m.problem === null);
  const to = answerAddress(ctx, contactId, mails);
  if (to === null) throw new SamError('VALIDATION', 'The customer has no email address');
  const blocker = sendBlocker(ctx, contactId, 'email', 'transactional', to);
  if (blocker !== null) throw new SamError('CONFLICT', `This can't be emailed: ${blocker}`);
  const { cc, left } = copiesFor(ctx, [to], 'transactional', { cc: v.cc });
  const by = ctx.actor?.kind === 'user' ? (ctx.actor.id ?? undefined) : undefined;
  const sender = senderFor(ctx, settings, { mailboxId: c.mailbox_id, userId: by });
  const body = renderBody(v.body);
  const signature = signatureParts(ctx, by);
  const subject = /^re:/i.test(c.subject) ? c.subject : `Re: ${c.subject}`;
  const refs = mails.flatMap((m) =>
    /^<\S+>$/.test(m.message_id ?? '') ? [m.message_id ?? ''] : [],
  );
  const emailId = ctx.newId();
  const at = timestamp(ctx);
  const domain = sender.from.address.slice(sender.from.address.lastIndexOf('@') + 1);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO messages (id, channel, contact_id, to_address, subject, status, cc, created_at)
         VALUES (?, 'email', ?, ?, ?, 'sending', ?, ?)`,
      )
      .run(emailId, contactId, to, subject, cc.length === 0 ? null : JSON.stringify(cc), at);
    insertMessage(ctx, {
      id: emailId,
      conversationId: id,
      kind: 'out',
      messageId: `<${emailId}@${domain}>`,
      refs: refs.slice(-20),
      from: sender.from.address,
      to: [to],
      cc,
      body: v.body,
      author: ctx.actor?.name ?? null,
      at,
    });
  })();
  try {
    const { providerMessageId } = await transport.send({
      ...sender,
      to,
      ...(cc.length === 0 ? {} : { cc }),
      subject: subject.replace(/[\r\n]+/g, ' '),
      text: body.text + signature.text,
      html: `<!doctype html><html><body>\n${body.html}${signature.html}\n</body></html>`,
      headers: {
        'X-SAM-Message-Id': emailId,
        ...(refs.length === 0
          ? {}
          : { 'In-Reply-To': refs.at(-1) ?? '', References: refs.slice(-20).join(' ') }),
      },
      messageId: emailId,
    });
    ctx.db.transaction(() => {
      ctx.db
        .prepare(
          `UPDATE messages SET status = 'sent', provider_message_id = ?, sent_at = ?,
             status_reason = ? WHERE id = ?`,
        )
        .run(
          providerMessageId,
          timestamp(ctx),
          left.length === 0 ? null : left.join('. ').slice(0, 500),
          emailId,
        );
      ctx.db
        .prepare(
          `UPDATE mail_conversations SET unread = 0, last_message_at = ?, assignee_id = coalesce(assignee_id, ?),
             status = ? WHERE id = ?`,
        )
        .run(at, by ?? null, v.done === true ? 'done' : 'open', id);
      recordSavedEmail(ctx, {
        contactId,
        mailId: `<${emailId}@${domain}>`,
        emailId,
        direction: 'out',
        subject,
        text: v.body,
        from: sender.from.address,
        to: [to],
        at,
      });
    })();
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    ctx.db
      .prepare("UPDATE messages SET status = 'failed', status_reason = ? WHERE id = ?")
      .run(reason, emailId);
    ctx.db.prepare('UPDATE mail_messages SET problem = ? WHERE id = ?').run(reason, emailId);
    throw new SamError('CONFLICT', `The answer could not be sent: ${reason}`, { cause: error });
  }
  return mailFromRow(conversationRow(ctx, id));
}

/** Something only the team sees. "@Kim" tells Kim, like in other notes. */
export function addMailNote(ctx: Ctx, id: string, text: string): MailConversation {
  const body = parseInput(bodySchema, text, 'note');
  const c = conversationRow(ctx, id);
  ctx.db.transaction(() => {
    insertMessage(ctx, {
      id: ctx.newId(),
      conversationId: id,
      kind: 'note',
      from: '',
      body,
      author: ctx.actor?.name ?? null,
      at: timestamp(ctx),
    });
    const mentioned = findMentions(ctx, body);
    if (mentioned.length > 0) {
      recordEvent(ctx, {
        type: 'team.mentioned',
        contactId: c.contact_id ?? undefined,
        source: 'system',
        properties: {
          conversationId: id,
          userIds: mentioned.map((m) => m.id),
          by: ctx.actor?.name ?? null,
          preview: body.slice(0, 200),
        },
      });
    }
  })();
  return mailFromRow(conversationRow(ctx, id));
}

/** Gives a conversation to someone (or to nobody), and tells them. */
export function assignMail(ctx: Ctx, id: string, userId: string | null): MailConversation {
  const before = conversationRow(ctx, id).assignee_id;
  if (userId === before) return mailFromRow(conversationRow(ctx, id));
  if (userId !== null && !listUsers(ctx).some((u) => u.id === userId && u.disabledAt === null)) {
    throw new SamError('NOT_FOUND', 'That person is not on the team');
  }
  ctx.db.transaction(() => {
    ctx.db.prepare('UPDATE mail_conversations SET assignee_id = ? WHERE id = ?').run(userId, id);
    if (userId !== null && userId !== ctx.actor?.id) {
      // About the conversation, not the contact: whoever gets it may not see the contact.
      recordEvent(ctx, {
        type: 'mail.assigned',
        source: 'system',
        anonymousId: `mail:${id}`,
        properties: { conversationId: id, userId, by: ctx.actor?.name ?? null },
      });
    }
  })();
  return mailFromRow(conversationRow(ctx, id));
}

export function setMailStatus(ctx: Ctx, id: string, status: 'open' | 'done'): MailConversation {
  conversationRow(ctx, id);
  ctx.db
    .prepare(
      "UPDATE mail_conversations SET status = @status, unread = CASE @status WHEN 'done' THEN 0 ELSE unread END WHERE id = @id",
    )
    .run({ status: parseInput(z.enum(['open', 'done']), status, 'state'), id });
  if (status === 'done') giveTextToAi(ctx, id);
  return mailFromRow(conversationRow(ctx, id));
}

export function markMail(ctx: Ctx, id: string, read: boolean): MailConversation {
  conversationRow(ctx, id);
  ctx.db.prepare('UPDATE mail_conversations SET unread = ? WHERE id = ?').run(read ? 0 : 1, id);
  return mailFromRow(conversationRow(ctx, id));
}

/** Turns a conversation into a ticket with its emails so far. From then on it goes on there. */
export function ticketFromMail(ctx: Ctx, id: string, input: { assignee?: string } = {}): Ticket {
  const c = conversationRow(ctx, id);
  if (c.ticket_id !== null) throw new SamError('CONFLICT', 'This is already a ticket');
  return ctx.db.transaction(() => {
    const ticket = createTicket(ctx, {
      subject: c.subject,
      channel:
        c.channel === 'email'
          ? 'email'
          : c.channel === 'sms' || c.channel === 'whatsapp'
            ? 'sms'
            : 'chat',
      sourceRef: `conversation:${id}`,
      ...(c.contact_id === null ? {} : { contactId: c.contact_id }),
      ...(input.assignee === undefined ? {} : { assignee: input.assignee }),
    });
    const insert = ctx.db.prepare(
      `INSERT OR IGNORE INTO ticket_messages (id, ticket_id, kind, author, body, external_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const kinds = { in: 'customer', out: 'reply', note: 'note' } as const;
    for (const m of messageRows(ctx, id)) {
      if (m.problem !== null) continue;
      insert.run(
        ctx.newId(),
        ticket.id,
        kinds[m.kind],
        m.author,
        (m.kind === 'in' && c.channel === 'email' ? replyText(m.body) : m.body) || '(no text)',
        m.message_id === null
          ? null
          : c.channel === 'email'
            ? `mail:${m.message_id}`
            : m.message_id,
        m.created_at,
      );
    }
    ctx.db
      .prepare(
        "UPDATE mail_conversations SET ticket_id = ?, status = 'done', unread = 0 WHERE id = ?",
      )
      .run(ticket.id, id);
    return ticket;
  })();
}
