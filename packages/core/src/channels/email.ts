import { SamError } from '../errors.js';
import type { Workspace } from '../config/workspace.js';
import { allEmails, getContact, marketingEmail } from '../crm/contacts.js';
import { normalizeEmail } from '../crm/normalize.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { recordEvent } from '../events/events.js';
import { getSettings, type Settings } from '../settings/settings.js';
import { signTrackingToken } from '../security/tracking.js';
import { RetryLater } from '../workflows/actions.js';
import { z } from 'zod';
import { parseInput } from '../crm/validation.js';
import { emailFiles, type EmailFile } from './attachments.js';
import {
  getSubscription,
  marketingSuppression,
  sendBlocker,
  suppressionReason,
  type SendKind,
} from './consent.js';
import { getEmailPicture, pictureIds } from './emailPictures.js';
import { emailContent, sampleContent, type EmailContent } from './emailContent.js';
import type { RecordChoice } from './recordFields.js';
import { bulkSender, warmUpLimit } from './bulkMail.js';
import { senderFor, type SendAs } from './mailboxes.js';
import { signatureParts } from './signature.js';
import { listTopics, topicBlocker } from './topics.js';
import { emailApprovalBlocker } from '../marketing/contentApprovals.js';
import {
  escapeHtml,
  fillFields,
  getTemplate,
  renderBody,
  type EmailTemplate,
} from './templates.js';

/** One email ready to hand to a provider. */
export interface OutgoingEmail {
  from: { name: string; address: string };
  replyTo?: string;
  to: string;
  /** People shown as getting a copy. Hidden copies are never named anywhere in the email. */
  cc?: string[];
  /**
   * Who this really goes to, when that isn't just `to`: the person and the people copied get
   * separate sends, because only the person's has their tracking and unsubscribe links.
   */
  deliverTo?: string[];
  subject: string;
  text: string;
  html: string;
  headers: Record<string, string>;
  /** SAM's own id for this message; providers echo it back in bounce reports. */
  messageId: string;
  /** A calendar invitation (iCalendar text) that mail apps show with Add to calendar. */
  calendar?: { method: 'REQUEST' | 'CANCEL'; content: string };
  /** Pictures added in the designer, shown in the email from `cid:<cid>`. */
  inline?: { cid: string; filename: string; contentType: string; content: Buffer }[];
  /** Files to open or save. */
  attachments?: EmailFile[];
  /** Which mailbox delivers it (see mailboxes.ts); left out for the default one. */
  mailbox?: string;
}

/** The added pictures an email body uses, as inline attachments (see renderBody's cid:). */
function inlinePictures(ctx: Ctx, body: string): Pick<OutgoingEmail, 'inline'> {
  const ids = pictureIds(body);
  if (ids.length === 0) return {};
  return {
    inline: ids.map((id) => {
      const p = getEmailPicture(ctx, id);
      return { cid: `${id}@sam`, filename: p.name, contentType: p.mime, content: p.data };
    }),
  };
}

/** Anything that can deliver email: SMTP, an email API, or a fake one in tests. */
export interface EmailTransport {
  send: (email: OutgoingEmail) => Promise<{ providerMessageId: string }>;
}

export interface Message {
  id: string;
  channel: 'email' | 'sms';
  contactId: string | null;
  templateId: string | null;
  toAddress: string;
  subject: string | null;
  status: 'sending' | 'sent' | 'failed' | 'suppressed';
  statusReason: string | null;
  providerMessageId: string | null;
  /** Who else got a one-to-one email, openly and hidden, and the names of its files. */
  cc: string[];
  bcc: string[];
  attachments: string[];
  /** The deal and ticket whose details it used, if any. */
  dealId: string | null;
  ticketId: string | null;
  createdAt: string;
  sentAt: string | null;
}

interface MessageRow {
  id: string;
  channel: 'email' | 'sms';
  contact_id: string | null;
  template_id: string | null;
  to_address: string;
  subject: string | null;
  status: Message['status'];
  status_reason: string | null;
  provider_message_id: string | null;
  idempotency_key: string | null;
  cc: string | null;
  bcc: string | null;
  attachments: string | null;
  deal_id: string | null;
  ticket_id: string | null;
  created_at: string;
  sent_at: string | null;
}

const list = (json: string | null) => JSON.parse(json ?? '[]') as string[];

const fromRow = (r: MessageRow): Message => ({
  id: r.id,
  channel: r.channel,
  contactId: r.contact_id,
  templateId: r.template_id,
  toAddress: r.to_address,
  subject: r.subject,
  status: r.status,
  statusReason: r.status_reason,
  providerMessageId: r.provider_message_id,
  cc: list(r.cc),
  bcc: list(r.bcc),
  attachments: list(r.attachments),
  dealId: r.deal_id,
  ticketId: r.ticket_id,
  createdAt: r.created_at,
  sentAt: r.sent_at,
});

export function getMessage(ctx: Ctx, id: string): Message {
  const row = ctx.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as
    MessageRow | undefined;
  if (row === undefined) throw new SamError('NOT_FOUND', `Message ${id} was not found`);
  return fromRow(row);
}

export function listMessages(ctx: Ctx, contactId: string): Message[] {
  return (
    ctx.db
      .prepare('SELECT * FROM messages WHERE contact_id = ? ORDER BY id DESC')
      .all(contactId) as MessageRow[]
  ).map(fromRow);
}

function requireSettings(ctx: Ctx): Settings {
  const settings = getSettings(ctx);
  if (settings === null) {
    throw new SamError(
      'VALIDATION',
      'Add your business details (name, sender email, postal address) before sending email',
    );
  }
  return settings;
}

const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

/**
 * Builds the email for one contact: personal fields, a legal footer and unsubscribe for
 * marketing, and (when SAM has a public address) tracked links and an open pixel.
 */
export function composeEmail(
  ctx: Ctx,
  templateId: string,
  contactId: string,
  messageId: string,
  /** Another subject line to use instead of the template's (an A/B test). */
  subjectOverride?: string,
  extra: {
    /** The team member sending it to one person, whose signature goes below it. */
    signatureOf?: string | undefined;
    /** For the people copied: no tracking, and no way to unsubscribe the person it is for. */
    copy?: boolean;
    /** Whose email it is; left out, it comes from the default mailbox. */
    sendAs?: SendAs | undefined;
    /** Only to look at: no open pixel, and links that lead nowhere, so nothing is recorded. */
    preview?: boolean;
    /** Already made for this person (sendEmail does); left out, it is made here. */
    content?: EmailContent;
    /** The deal and ticket whose details to use, when the content is made here. */
    about?: RecordChoice;
  } = {},
): OutgoingEmail {
  const settings = requireSettings(ctx);
  const marketing = getTemplate(ctx, templateId).kind === 'marketing';
  const sender =
    (marketing && extra.sendAs === undefined ? bulkSender(ctx, settings) : null) ??
    senderFor(ctx, settings, extra.sendAs);
  const answers = sender.replyTo ?? sender.from.address;
  const template = getTemplate(ctx, templateId);
  const contact = getContact(ctx, contactId);
  const to = marketing ? marketingEmail(ctx, contact) : contact.email;
  if (to === null) throw new SamError('VALIDATION', 'The contact has no email address');
  const { source, subject } =
    extra.content ??
    emailContent(
      ctx,
      { subject: subjectOverride ?? template.subject, body: template.body },
      contact,
      settings.businessName,
      extra.about,
    );
  const base = extra.copy === true ? undefined : settings.publicBaseUrl?.replace(/\/+$/, '');
  const track = (url: string) =>
    base === undefined || extra.preview === true
      ? url
      : `${base}/t/c/${signTrackingToken(ctx, { kind: 'click', contactId, messageId, url })}`;
  const body = renderBody(source, track);
  const headers: Record<string, string> = { 'X-SAM-Message-Id': messageId };
  // In a colleague's name, it ends with their signature too.
  const signs = !marketing || extra.sendAs?.inTheirName === true;
  const signature = signatureParts(ctx, signs ? extra.signatureOf : undefined);
  let text = body.text + signature.text;
  let html = body.html + signature.html;
  if (marketing && extra.copy === true) {
    const note = `This is a copy of an email to ${to}.`;
    text += `\n\n--\n${settings.businessName}, ${settings.postalAddress}\n${note}`;
    html +=
      `\n<p style="font-size:12px;color:#666">${escapeHtml(settings.businessName)}, ` +
      `${escapeHtml(settings.postalAddress)}<br>${escapeHtml(note)}</p>`;
  } else if (marketing) {
    const mailto = `mailto:${answers}?subject=unsubscribe`;
    const unsubscribeUrl =
      base === undefined
        ? null
        : `${base}/u/${signTrackingToken(ctx, { kind: 'unsubscribe', contactId, messageId })}`;
    headers['List-Unsubscribe'] =
      unsubscribeUrl === null ? `<${mailto}>` : `<${unsubscribeUrl}>, <${mailto}>`;
    if (unsubscribeUrl !== null) headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
    const how = unsubscribeUrl ?? `reply with "unsubscribe" to ${answers}`;
    // With email topics, the link opens a page to choose which emails to keep.
    const choose = unsubscribeUrl !== null && listTopics(ctx).length > 0;
    const linkText = choose ? 'Unsubscribe or choose which emails you get' : 'Unsubscribe';
    text += `\n\n--\n${settings.businessName}, ${settings.postalAddress}\n${linkText}: ${how}`;
    html +=
      `\n<p style="font-size:12px;color:#666">${escapeHtml(settings.businessName)}, ${escapeHtml(settings.postalAddress)}<br>` +
      (unsubscribeUrl === null
        ? `To unsubscribe, ${escapeHtml(how)}.`
        : `<a href="${escapeHtml(unsubscribeUrl)}">${linkText}</a>`) +
      '</p>';
  }
  if (base !== undefined && extra.preview !== true) {
    const pixel = `${base}/t/o/${signTrackingToken(ctx, { kind: 'open', contactId, messageId })}`;
    html += `\n<img src="${escapeHtml(pixel)}" width="1" height="1" alt="" style="display:none">`;
  }
  return {
    ...sender,
    to,
    subject: oneLine(subject),
    text,
    html: `<!doctype html><html><body>\n${html}\n</body></html>`,
    headers,
    messageId,
    ...inlinePictures(ctx, source),
  };
}

const testSchema = z
  .object({
    subject: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(100_000),
    to: z.email().max(200),
  })
  .strict();

/**
 * Sends an email that isn't saved yet to one address, to see it in a real inbox. Personal
 * fields show their fallbacks; nothing is tracked or recorded.
 */
export async function sendTestEmail(
  ctx: Ctx,
  transport: EmailTransport,
  input: unknown,
): Promise<{ sentTo: string }> {
  const v = parseInput(testSchema, input, 'test email');
  const settings = requireSettings(ctx);
  const filled = fillFields(sampleContent(ctx, v.body), {
    'business.name': settings.businessName,
  });
  const body = renderBody(filled);
  await transport.send({
    from: { name: oneLine(settings.fromName), address: settings.fromEmail },
    to: v.to,
    subject: oneLine(`[Test] ${fillFields(v.subject, { 'business.name': settings.businessName })}`),
    text: body.text,
    html: `<!doctype html><html><body>\n${body.html}\n</body></html>`,
    headers: {},
    messageId: `test-${ctx.newId()}`,
    ...inlinePictures(ctx, filled),
  });
  return { sentTo: v.to };
}

const HOUR_MS = 3_600_000;

/** Why this person can't get another marketing email yet (the limit per person), or null. */
function weeklyLimitBlocker(ctx: Ctx, contactId: string): string | null {
  const limit = getSettings(ctx)?.emailsPerPersonPerWeek;
  if (limit === undefined) return null;
  const since = new Date(ctx.now().getTime() - 7 * 24 * HOUR_MS).toISOString();
  const { n } = ctx.db
    .prepare(
      `SELECT COUNT(*) AS n FROM messages m JOIN email_templates t ON t.id = m.template_id
       WHERE m.contact_id = ? AND m.channel = 'email' AND m.status = 'sent'
         AND t.kind = 'marketing' AND m.sent_at > ?`,
    )
    .get(contactId, since) as { n: number };
  if (n < limit) return null;
  return `the contact already got ${String(limit)} marketing ${limit === 1 ? 'email' : 'emails'} in the last 7 days, your limit per person`;
}

/** Why this email may not go to this contact now, in plain words, or null when it may. */
export function emailBlocker(
  ctx: Ctx,
  contactId: string,
  template: Pick<EmailTemplate, 'kind' | 'topic'>,
  /**
   * A first email to a company, sent by a person who was shown the law of its country
   * (companies/find.ts): nobody was asked for a yes yet. A no still stops it.
   */
  firstByHand = false,
): string | null {
  const blocker =
    firstByHand && getSubscription(ctx, contactId, 'email') === null
      ? (sendBlocker(ctx, contactId, 'email', 'transactional') ??
        (marketingSuppression(ctx, getContact(ctx, contactId)) === null
          ? null
          : 'the address is on the do-not-send list'))
      : sendBlocker(ctx, contactId, 'email', template.kind);
  if (blocker !== null || template.kind !== 'marketing') return blocker;
  return topicBlocker(ctx, contactId, template.topic) ?? weeklyLimitBlocker(ctx, contactId);
}

/**
 * Keeps marketing email under the business's hourly limit, which protects their mailbox
 * from being flagged as spam (Gmail and Outlook cap sending too). Over the limit, throws
 * RetryLater with the time the next email may go; workflows simply wait until then.
 */
function checkHourlyLimit(ctx: Ctx): void {
  const limits = [getSettings(ctx)?.emailsPerHour, warmUpLimit(ctx)].filter((n) => n != null);
  const limit = limits.length === 0 ? undefined : Math.min(...limits);
  if (limit === undefined) return;
  const since = new Date(ctx.now().getTime() - HOUR_MS).toISOString();
  const sent = ctx.db
    .prepare(
      `SELECT m.sent_at FROM messages m JOIN email_templates t ON t.id = m.template_id
       WHERE m.channel = 'email' AND m.status = 'sent' AND t.kind = 'marketing' AND m.sent_at > ?
       ORDER BY m.sent_at`,
    )
    .all(since) as { sent_at: string }[];
  if (sent.length < limit) return;
  const oldest = sent[sent.length - limit]?.sent_at ?? since;
  throw new RetryLater(
    `The limit of ${String(limit)} marketing emails an hour is reached`,
    new Date(new Date(oldest).getTime() + HOUR_MS),
  );
}

/** The most people one email can be copied to. */
export const MAX_COPIES = 10;

const copySchema = z.array(z.email().max(254)).max(MAX_COPIES, 'at most 10 people');

/**
 * Who gets a copy: each address once, not the person themselves, and nobody who must not be
 * emailed (`left` says who that was and why).
 */
export function copiesFor(
  ctx: Ctx,
  own: string[],
  kind: SendKind,
  input: { cc?: readonly string[] | undefined; bcc?: readonly string[] | undefined },
): { cc: string[]; bcc: string[]; left: string[] } {
  const seen = new Set(own);
  const left: string[] = [];
  const clean = (addresses: readonly string[] | undefined, what: string) =>
    parseInput(copySchema, addresses ?? [], what)
      .map((a) => normalizeEmail(a) ?? a.toLowerCase())
      .filter((a) => {
        if (seen.has(a)) return false;
        seen.add(a);
        const reason = suppressionReason(ctx, 'email', a);
        if (reason === null || (kind !== 'marketing' && reason === 'unsubscribed')) return true;
        left.push(`${a} got no copy: on the do-not-send list (${reason.replace('_', ' ')})`);
        return false;
      });
  const cc = clean(input.cc, 'copy address');
  const bcc = clean(input.bcc, 'hidden copy address');
  if (cc.length + bcc.length > MAX_COPIES) {
    throw new SamError('VALIDATION', 'One email can be copied to at most 10 people');
  }
  return { cc, bcc, left };
}

/**
 * Sends a template to a contact, after checking consent and the do-not-send list.
 * A blocked send is recorded as "suppressed" (not an error), so workflows carry on.
 * With an idempotency key, a message that was already sent is never sent again.
 * Marketing email over the hourly limit, or still waiting for an admin's approval, throws
 * RetryLater and records nothing.
 */
export async function sendEmail(
  ctx: Ctx,
  transport: EmailTransport,
  input: {
    contactId: string;
    templateId: string;
    idempotencyKey?: string;
    subject?: string;
    /** People who get a copy: named in the email, or hidden. */
    cc?: readonly string[] | undefined;
    bcc?: readonly string[] | undefined;
    /** Files of this person to attach, besides the saved email's own. */
    fileIds?: readonly string[] | undefined;
    signatureOf?: string | undefined;
    sendAs?: SendAs | undefined;
    /** The deal and ticket whose details to use; left out, the person's newest open ones. */
    about?: RecordChoice | undefined;
    /** Whether a deal or ticket of someone else is refused (the default) or passed over. */
    strictAbout?: boolean | undefined;
    /** Where the files are; needed when there are any. */
    workspace?: Workspace | undefined;
    /** More text for this person alone, written like a template, put under the email's own. */
    addBelow?: string | undefined;
    /** See emailBlocker. */
    firstByHand?: boolean | undefined;
  },
): Promise<Message> {
  if (input.idempotencyKey !== undefined) {
    const existing = ctx.db
      .prepare('SELECT * FROM messages WHERE idempotency_key = ?')
      .get(input.idempotencyKey) as MessageRow | undefined;
    if (existing !== undefined && existing.status !== 'failed') return fromRow(existing);
    if (existing !== undefined)
      ctx.db.prepare('DELETE FROM messages WHERE id = ?').run(existing.id);
  }
  const template = getTemplate(ctx, input.templateId);
  const contact = getContact(ctx, input.contactId);
  const to = template.kind === 'marketing' ? marketingEmail(ctx, contact) : contact.email;
  const copies = copiesFor(ctx, allEmails(ctx, contact), template.kind, input);
  const id = ctx.newId();
  const content = emailContent(
    ctx,
    { subject: input.subject ?? template.subject, body: template.body },
    contact,
    getSettings(ctx)?.businessName ?? '',
    input.about,
    input.strictAbout,
  );
  if (input.addBelow !== undefined && content.source !== '') {
    content.source += `\n\n${input.addBelow}`;
  }
  const blocker = emailBlocker(ctx, contact.id, template, input.firstByHand) ?? content.problem;
  const insert = (status: Message['status'], reason: string | null, subject: string | null) => {
    ctx.db
      .prepare(
        `INSERT INTO messages (id, channel, contact_id, template_id, to_address, subject, status, status_reason, idempotency_key, created_at, variant, deal_id, ticket_id)
         VALUES (?, 'email', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        contact.id,
        template.id,
        to ?? '',
        subject,
        status,
        reason,
        input.idempotencyKey ?? null,
        timestamp(ctx),
        input.subject ?? null,
        content.deal?.id ?? null,
        content.ticket?.id ?? null,
      );
  };
  if (blocker !== null) {
    ctx.db.transaction(() => {
      insert('suppressed', blocker, null);
      recordEvent(ctx, {
        type: 'email.suppressed',
        contactId: contact.id,
        source: 'system',
        properties: { messageId: id, templateId: template.id, reason: blocker },
      });
    })();
    return getMessage(ctx, id);
  }
  const unapproved = emailApprovalBlocker(ctx, template.id, input.subject);
  if (unapproved !== null) {
    // Automations wait and try again; nothing is sent until an admin says yes.
    throw new RetryLater(unapproved, new Date(ctx.now().getTime() + HOUR_MS));
  }
  if (template.kind === 'marketing') checkHourlyLimit(ctx);
  const attachments = emailFiles(ctx, input.workspace, {
    templateId: template.id,
    contactId: contact.id,
    fileIds: input.fileIds,
  });
  const copied = [...copies.cc, ...copies.bcc];
  const compose = (copy: boolean): OutgoingEmail => ({
    ...composeEmail(ctx, template.id, contact.id, id, input.subject, {
      signatureOf: input.signatureOf,
      sendAs: input.sendAs,
      content,
      copy,
    }),
    ...(copies.cc.length === 0 ? {} : { cc: copies.cc }),
    ...(attachments.length === 0 ? {} : { attachments }),
  });
  const email = compose(false);
  insert('sending', null, email.subject);
  ctx.db
    .prepare('UPDATE messages SET cc = ?, bcc = ?, attachments = ? WHERE id = ?')
    .run(
      ...[copies.cc, copies.bcc, attachments.map((a) => a.filename)].map((l) =>
        l.length === 0 ? null : JSON.stringify(l),
      ),
      id,
    );
  try {
    const { providerMessageId } = await transport.send(
      copied.length === 0 ? email : { ...email, deliverTo: [email.to] },
    );
    ctx.db.transaction(() => {
      ctx.db
        .prepare(
          "UPDATE messages SET status = 'sent', provider_message_id = ?, sent_at = ? WHERE id = ?",
        )
        .run(providerMessageId, timestamp(ctx), id);
      recordEvent(ctx, {
        type: 'email.sent',
        contactId: contact.id,
        source: 'system',
        properties: { messageId: id, templateId: template.id, subject: email.subject },
      });
    })();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.db
      .prepare("UPDATE messages SET status = 'failed', status_reason = ? WHERE id = ?")
      .run(reason.slice(0, 500), id);
    throw new SamError('CONFLICT', `Email could not be sent: ${reason}`, { cause: error });
  }
  const notes = [...copies.left];
  if (copied.length > 0) {
    try {
      await transport.send({ ...compose(true), deliverTo: copied });
    } catch (error) {
      // The person has their email, so this is a note and not a failure that sends it again.
      notes.push(
        `The copies could not be sent: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (notes.length > 0) {
    ctx.db
      .prepare('UPDATE messages SET status_reason = ? WHERE id = ?')
      .run(notes.join('. ').slice(0, 500), id);
  }
  return getMessage(ctx, id);
}
