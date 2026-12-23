import { SamError } from '../errors.js';
import { sendBlocker, subscribe } from '../channels/consent.js';
import type { EmailTransport } from '../channels/email.js';
import { escapeHtml } from '../channels/templates.js';
import { allEmails, getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { normalizeEmail } from '../crm/normalize.js';
import { recordEvent } from '../events/events.js';
import { signTrackingToken, verifyTrackingToken } from '../security/tracking.js';
import { getSettings } from '../settings/settings.js';

/**
 * Double opt-in for marketing email: a form that asks people to confirm sends them an email
 * with a signed link, and only clicking it subscribes them. The link works through the relay
 * while this computer is off (the relay keeps the click until the app collects it). Links
 * nobody clicks within a week stop working and nothing happens.
 */
export const OPT_IN_DAYS = 7;

interface RequestRow {
  id: string;
  contact_id: string;
  form_id: string;
  created_at: string;
  expires_at: string;
  sent_at: string | null;
  confirmed_at: string | null;
  email: string | null;
}

/** Notes that a contact must confirm their email; the email goes out with sendOptInEmails. */
export function requestOptIn(
  ctx: Ctx,
  contactId: string,
  formId: string,
  /** The address they typed, which is the one asked to confirm. Default: their main one. */
  email?: string,
): void {
  const now = ctx.now();
  ctx.db
    .prepare(
      'INSERT INTO opt_in_requests (id, contact_id, form_id, created_at, expires_at, email) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(
      ctx.newId(),
      contactId,
      formId,
      now.toISOString(),
      new Date(now.getTime() + OPT_IN_DAYS * 86_400_000).toISOString(),
      email === undefined ? null : normalizeEmail(email),
    );
}

const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

/**
 * Emails a confirm link to everyone still waiting for one. A failed send is tried again on
 * the next run until the request expires. Safe to run often.
 */
export async function sendOptInEmails(
  ctx: Ctx,
  transport: EmailTransport,
): Promise<{ sent: number; failed: number }> {
  const rows = ctx.db
    .prepare(
      'SELECT * FROM opt_in_requests WHERE sent_at IS NULL AND expires_at > ? ORDER BY created_at LIMIT 100',
    )
    .all(timestamp(ctx)) as RequestRow[];
  if (rows.length === 0) return { sent: 0, failed: 0 };
  const settings = getSettings(ctx);
  if (settings === null) throw new SamError('VALIDATION', 'Add your business details first');
  const base = settings.publicBaseUrl?.replace(/\/+$/, '');
  let sent = 0;
  let failed = 0;
  for (const r of rows) {
    const fail = (error: string, retry: boolean) => {
      ctx.db
        .prepare('UPDATE opt_in_requests SET sent_at = ?, send_error = ? WHERE id = ?')
        .run(retry ? null : timestamp(ctx), error.slice(0, 500), r.id);
      failed++;
    };
    const contact = getContact(ctx, r.contact_id);
    // An address that was taken off them since then is no longer asked.
    const to = allEmails(ctx, contact).find((a) => a === r.email) ?? contact.email;
    // No public address means nobody could click the link; a blocked address can't be emailed.
    const blocker =
      base === undefined
        ? 'Set your public web address first'
        : sendBlocker(ctx, r.contact_id, 'email', 'transactional', to ?? undefined);
    if (blocker !== null) {
      fail(blocker, false);
      continue;
    }
    const token = signTrackingToken(ctx, {
      kind: 'confirm',
      contactId: r.contact_id,
      messageId: r.id,
      expiresAt: r.expires_at,
    });
    const link = `${base ?? ''}/c/${token}`;
    const lines = [
      'Hi,',
      '',
      `Please confirm you want to get emails from ${settings.businessName}:`,
      link,
      '',
      'If you didn’t ask for this, ignore this email and nothing will happen.',
      '',
      settings.businessName,
    ];
    try {
      await transport.send({
        from: { name: oneLine(settings.fromName), address: settings.fromEmail },
        ...(settings.replyTo === undefined ? {} : { replyTo: settings.replyTo }),
        to: to ?? '',
        subject: oneLine(`Please confirm your email for ${settings.businessName}`),
        text: lines.join('\n'),
        html: `<!doctype html><html><body>\n${lines
          .map((l) =>
            l === link
              ? `<p><a href="${escapeHtml(link)}">Yes, send me emails</a></p>`
              : l === ''
                ? ''
                : `<p>${escapeHtml(l)}</p>`,
          )
          .join('\n')}\n</body></html>`,
        headers: { 'X-SAM-Opt-In-Id': r.id },
        messageId: r.id,
      });
      ctx.db
        .prepare('UPDATE opt_in_requests SET sent_at = ?, send_error = NULL WHERE id = ?')
        .run(timestamp(ctx), r.id);
      sent++;
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error), true);
    }
  }
  return { sent, failed };
}

/**
 * Applies a click on a confirm link: subscribes the contact to marketing email (source
 * "double_opt_in") and records "email.confirmed". Returns false when the link is not
 * genuine, has expired, or its contact was deleted. Safe to repeat.
 */
export function confirmOptIn(ctx: Ctx, token: string, at?: Date): boolean {
  const p = verifyTrackingToken(ctx, token);
  if (p?.kind !== 'confirm') return false;
  const row = ctx.db
    .prepare('SELECT * FROM opt_in_requests WHERE id = ? AND contact_id = ?')
    .get(p.messageId, p.contactId) as RequestRow | undefined;
  const when = at ?? ctx.now();
  if (row === undefined || when.toISOString() > row.expires_at) return false;
  if (row.confirmed_at !== null) return true;
  ctx.db.transaction(() => {
    subscribe(ctx, row.contact_id, {
      channel: 'email',
      basis: 'consent',
      source: 'double_opt_in',
    });
    ctx.db
      .prepare('UPDATE opt_in_requests SET confirmed_at = ? WHERE id = ?')
      .run(when.toISOString(), row.id);
    recordEvent(ctx, {
      type: 'email.confirmed',
      contactId: row.contact_id,
      source: 'tracking',
      occurredAt: when.toISOString(),
      properties: { form: row.form_id, requestId: row.id },
      idempotencyKey: `optin:${row.id}`,
    });
  })();
  return true;
}
