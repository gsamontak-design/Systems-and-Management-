import { SamError } from '../errors.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { sendBlocker } from '../channels/consent.js';
import { getMessage, type EmailTransport, type Message } from '../channels/email.js';
import type { EmailFile } from '../channels/attachments.js';
import { escapeHtml } from '../channels/templates.js';
import { wallTime } from '../service/calendar.js';
import { getSettings, type Settings } from '../settings/settings.js';

/** The date (YYYY-MM-DD) of a moment, where the business is. */
export function businessDate(ctx: Ctx, at: Date): string {
  const w = wallTime(at, getSettings(ctx)?.timezone ?? 'UTC');
  return `${String(w.y)}-${String(w.m).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`;
}

/** Today's date (YYYY-MM-DD) where the business is. */
export const businessToday = (ctx: Ctx): string => businessDate(ctx, ctx.now());

/** A YYYY-MM-DD date plus some days. */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "3 Dec 2026" */
export function formatDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return `${String(d)} ${MONTHS[(m ?? 1) - 1] ?? ''} ${String(y)}`;
}

export function needSettings(ctx: Ctx): Settings {
  const settings = getSettings(ctx);
  if (settings === null) throw new SamError('VALIDATION', 'Add your business details first');
  return settings;
}

const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

export type Paragraph = string | { label: string; url: string };

/**
 * Emails a quote or invoice to a contact, recorded with the contact's other messages.
 * These are service emails: they go even without marketing consent, but never to an
 * address on the do-not-send list.
 */
export async function sendDocumentEmail(
  ctx: Ctx,
  transport: EmailTransport,
  input: {
    contactId: string;
    subject: string;
    /** Paragraphs before and after the table; a link is shown as a button. */
    intro: Paragraph[];
    table: { text: string; html: string };
    outro: Paragraph[];
    /** Files that go with it, such as a statement. */
    attachments?: EmailFile[];
  },
): Promise<Message> {
  const settings = needSettings(ctx);
  const contact = getContact(ctx, input.contactId);
  const blocker = sendBlocker(ctx, contact.id, 'email', 'transactional');
  if (blocker !== null) throw new SamError('CONFLICT', `Can't email this contact: ${blocker}`);
  const id = ctx.newId();
  const subject = oneLine(input.subject);
  const asText = (p: Paragraph) => (typeof p === 'string' ? p : `${p.label}: ${p.url}`);
  const text = [
    ...input.intro.map(asText),
    '',
    input.table.text,
    '',
    ...input.outro.map(asText),
    '',
    settings.businessName,
  ].join('\n');
  const para = (list: Paragraph[]) =>
    list
      .map((p) =>
        typeof p === 'string'
          ? `<p>${escapeHtml(p)}</p>`
          : `<p><a href="${escapeHtml(p.url)}" style="display:inline-block;padding:.6em 1.2em;background:#222;color:#fff;border-radius:6px;text-decoration:none">${escapeHtml(p.label)}</a></p>`,
      )
      .join('\n');
  const html =
    `<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#222">\n${para(input.intro)}\n` +
    `${input.table.html}\n${para(input.outro)}\n<p>${escapeHtml(settings.businessName)}<br>` +
    `<span style="color:#666;font-size:13px">${escapeHtml(settings.postalAddress)}</span></p>\n</body></html>`;
  ctx.db
    .prepare(
      `INSERT INTO messages (id, channel, contact_id, to_address, subject, status, created_at)
       VALUES (?, 'email', ?, ?, ?, 'sending', ?)`,
    )
    .run(id, contact.id, contact.email ?? '', subject, timestamp(ctx));
  if (input.attachments !== undefined) {
    ctx.db
      .prepare('UPDATE messages SET attachments = ? WHERE id = ?')
      .run(JSON.stringify(input.attachments.map((a) => a.filename)), id);
  }
  try {
    const { providerMessageId } = await transport.send({
      from: { name: oneLine(settings.fromName), address: settings.fromEmail },
      ...(settings.replyTo === undefined ? {} : { replyTo: settings.replyTo }),
      to: contact.email ?? '',
      subject,
      text,
      html,
      headers: { 'X-SAM-Message-Id': id },
      messageId: id,
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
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
    throw new SamError('CONFLICT', `The email could not be sent: ${reason}`, { cause: error });
  }
  return getMessage(ctx, id);
}
