import { createHash } from 'node:crypto';
import type { Ctx } from '../crm/context.js';
import { findContactByEmail } from '../crm/contacts.js';
import { normalizeEmail } from '../crm/normalize.js';
import { recordEvent } from '../events/events.js';
import { contactForEmail } from '../inbound/inbound.js';
import {
  addCustomerMessage,
  createTicket,
  findTicketByNumber,
  getTicket,
} from '../service/tickets.js';
import { suppress, unsubscribe } from './consent.js';

/**
 * Email that arrives in the business's own mailbox (read with IMAP). SAM looks for three
 * things: real replies (which stop sequences and show on the timeline), "unsubscribe"
 * replies (honoured at once, as every email footer promises), and bounces (the address is
 * dead, so it is never emailed again). Out-of-office replies are noted but don't count.
 */
export interface IncomingEmail {
  /** The Message-ID header of the email that arrived. */
  messageId: string | null;
  from: string;
  subject: string;
  /** Message ids from In-Reply-To and References. */
  replyTo: string[];
  /** The plain-text body. */
  text: string;
  /** Headers, with lower-case names. */
  headers: Record<string, string>;
  at?: Date;
}

export type ReplyAction =
  'replied' | 'auto_reply' | 'unsubscribed' | 'bounced' | 'unknown_sender' | 'duplicate';

const UNSUBSCRIBE = /^(unsubscribe|stop|remove me|opt out|optout)\b[\s.!]*$/i;
const AUTO_SUBJECT =
  /^(automatic reply|auto(matic)?[- ]?(reply|response)|auto:|out of (the )?office|ooo\b|abwesenheit|r[ée]ponse automatique)/i;
const DAEMON = /^(mailer-daemon|postmaster|mail-daemon)@/i;
const MAX_TEXT = 2000;

/** The part of a reply the person wrote, without the quoted email below it. */
export function replyText(text: string): string {
  const out: string[] = [];
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (
      line.startsWith('>') ||
      /^On .{1,200} wrote:\s*$/.test(line) ||
      /^-{2,}\s*Original Message\s*-{2,}/i.test(line) ||
      /^_{10,}$/.test(line) ||
      /^From: .+/.test(line)
    ) {
      break;
    }
    out.push(line);
  }
  return out.join('\n').trim().slice(0, MAX_TEXT);
}

function isAutoReply(mail: IncomingEmail): boolean {
  const h = mail.headers;
  const auto = h['auto-submitted'];
  if (auto !== undefined && auto.trim().toLowerCase() !== 'no') return true;
  if (h['x-autoreply'] !== undefined || h['x-autorespond'] !== undefined) return true;
  if (/^(auto_reply|bulk|junk)$/i.test(h.precedence?.trim() ?? '')) return true;
  return AUTO_SUBJECT.test(mail.subject.trim());
}

/** Our own messages this email refers to (we send ids as <messageId@domain>). */
function originalMessage(
  ctx: Ctx,
  mail: IncomingEmail,
): { id: string; contactId: string | null; to: string; ticketId: string | null } | null {
  const ids = mail.replyTo.map((r) => /^<?([^@<>\s]+)@/.exec(r.trim())?.[1]).filter(Boolean);
  const fromBody = /X-SAM-Message-Id:\s*([A-Za-z0-9_-]+)/i.exec(mail.text)?.[1];
  if (fromBody !== undefined) ids.push(fromBody);
  for (const id of ids) {
    const row = ctx.db
      .prepare(
        "SELECT id, contact_id, to_address, ticket_id FROM messages WHERE id = ? AND channel = 'email'",
      )
      .get(id) as
      | { id: string; contact_id: string | null; to_address: string; ticket_id: string | null }
      | undefined;
    if (row !== undefined) {
      return { id: row.id, contactId: row.contact_id, to: row.to_address, ticketId: row.ticket_id };
    }
  }
  return null;
}

export interface ReceiveEmailOptions {
  /** For a support mailbox: new emails (not replies) become tickets, from anyone. */
  newMailTickets?: boolean;
}

/**
 * Handles one email from the mailbox. Safe to repeat: each email counts once. Replies to a
 * ticket's emails (or with its [#number] in the subject) go onto that ticket.
 */
export function receiveEmail(
  ctx: Ctx,
  mail: IncomingEmail,
  options: ReceiveEmailOptions = {},
): { action: ReplyAction; contactId: string | null; ticketId?: string } {
  const key = `mail:${
    mail.messageId ??
    createHash('sha256')
      .update(`${mail.from}\n${mail.subject}\n${mail.at?.toISOString() ?? ''}\n${mail.text}`)
      .digest('hex')
  }`;
  if (ctx.db.prepare('SELECT 1 FROM events WHERE idempotency_key = ?').get(key) !== undefined) {
    return { action: 'duplicate', contactId: null };
  }
  // Mail clocks can be wrong; never record things in the future.
  const at =
    mail.at === undefined || Number.isNaN(mail.at.getTime())
      ? {}
      : { occurredAt: new Date(Math.min(mail.at.getTime(), ctx.now().getTime())).toISOString() };
  const original = originalMessage(ctx, mail);
  const from = normalizeEmail(mail.from);

  if (from !== null && DAEMON.test(from)) {
    // A bounce. The dead address comes from the report, or from the email we sent.
    const recipient =
      /Final-Recipient:\s*rfc822;\s*(\S+)/i.exec(mail.text)?.[1] ?? original?.to ?? null;
    const status = /^Status:\s*([245]\.\d{1,3}\.\d{1,3})/im.exec(mail.text)?.[1] ?? null;
    const address = recipient === null ? null : normalizeEmail(recipient);
    const contact = address === null ? null : findContactByEmail(ctx, address);
    const contactId = original?.contactId ?? contact?.id ?? null;
    if (address === null) return { action: 'unknown_sender', contactId: null };
    const hard = status === null || status.startsWith('5');
    ctx.db.transaction(() => {
      if (hard) suppress(ctx, 'email', address, 'hard_bounce');
      if (contactId !== null) {
        recordEvent(ctx, {
          type: 'email.bounced',
          contactId,
          source: 'system',
          properties: { address, hard, status, messageId: original?.id ?? null },
          idempotencyKey: key,
          ...at,
        });
      }
    })();
    return { action: 'bounced', contactId };
  }

  let contactId =
    (from === null ? null : findContactByEmail(ctx, from)?.id) ?? original?.contactId ?? null;
  const auto = isAutoReply(mail);
  if (contactId === null && from !== null && options.newMailTickets === true && !auto) {
    contactId = contactForEmail(ctx, from, {}, 'email').id;
  }
  if (contactId === null) return { action: 'unknown_sender', contactId: null };
  const text = replyText(mail.text);
  const properties = { messageId: original?.id ?? null, subject: mail.subject.slice(0, 300), text };
  if (auto) {
    recordEvent(ctx, {
      type: 'email.auto_reply',
      contactId,
      source: 'system',
      properties,
      idempotencyKey: key,
      ...at,
    });
    return { action: 'auto_reply', contactId };
  }
  const firstLine = text.split('\n')[0]?.trim() ?? '';
  const wantsOut = UNSUBSCRIBE.test(firstLine) || UNSUBSCRIBE.test(mail.subject.trim());
  const who = contactId;
  const ticketId = ctx.db.transaction(() => {
    recordEvent(ctx, {
      type: 'email.replied',
      contactId: who,
      source: 'api',
      properties,
      idempotencyKey: key,
      ...at,
    });
    if (wantsOut) {
      unsubscribe(ctx, who, 'email', 'replied unsubscribe', original?.id);
      return undefined;
    }
    const body = text === '' ? mail.subject.trim() || '(no text)' : text;
    const when = at.occurredAt === undefined ? {} : { at: new Date(at.occurredAt) };
    const ticket = ticketFor(ctx, original?.ticketId ?? null, mail.subject, who);
    if (ticket !== null) {
      addCustomerMessage(ctx, ticket, { body, externalId: key, ...when });
      return ticket;
    }
    if (options.newMailTickets !== true || original !== null) return undefined;
    const created = createTicket(ctx, {
      subject: mail.subject.trim().slice(0, 300) || '(no subject)',
      body,
      channel: 'email',
      contactId: who,
      sourceRef: key,
    });
    ctx.db
      .prepare(
        "UPDATE ticket_messages SET external_id = ? WHERE ticket_id = ? AND kind = 'customer'",
      )
      .run(key, created.id);
    return created.id;
  })();
  return {
    action: wantsOut ? 'unsubscribed' : 'replied',
    contactId,
    ...(ticketId === undefined ? {} : { ticketId }),
  };
}

/** The ticket an email belongs to: the one we emailed from, or "[#1234]" in the subject. */
function ticketFor(
  ctx: Ctx,
  fromMessage: string | null,
  subject: string,
  contactId: string,
): string | null {
  if (fromMessage !== null) return getTicket(ctx, fromMessage).id;
  const number = /\[#(\d{1,9})\]/.exec(subject)?.[1];
  if (number === undefined) return null;
  const ticket = findTicketByNumber(ctx, Number(number));
  // Only the ticket's own customer can add to it this way.
  return ticket !== null && ticket.contactId === contactId ? ticket.id : null;
}
