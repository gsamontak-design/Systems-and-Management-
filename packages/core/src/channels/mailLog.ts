import { SamError } from '../errors.js';
import { findContactByEmail } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { normalizeEmail } from '../crm/normalize.js';
import { contactForEmail } from '../inbound/inbound.js';
import { findUserByEmail } from '../team/users.js';
import { forwardedEmail } from './forwardedEmail.js';
import { neverSaveList, ownAddresses } from './mailboxes.js';
import { isNeverSaved } from './neverSaved.js';
import { mailId } from './replies.js';
import { saveMail, type MailToSave } from './teamInbox.js';

/**
 * Logging an email from a phone: a team member forwards or BCCs it to the business's own
 * mailbox with "+log" in the address (hello+log@shop.com), or with #log in the subject.
 *
 * Anyone can write any name in "From", so an email is only saved by itself when the mailbox
 * provider says it really came from that address. Everything else waits for a person to look
 * at it, and so does email with someone who is not a contact. What it says is only ever kept
 * as text: it never answers, changes or starts anything.
 */
const WORD = /(^|\s)#log\b/i;

/** hello+log@shop.com for hello@shop.com. */
export const logAddress = (email: string) => email.replace(/(\+[^@]*)?@/, '+log@');

const isOurLog = (address: string) => /\+log@[^@]+$/i.test(address);

/** Whether a team member sent this in to be logged. An ordinary customer never can. */
export function isLogMail(
  ctx: Ctx,
  mail: { from: string; subject: string; delivered: string[] },
): boolean {
  if (!WORD.test(mail.subject) && !mail.delivered.some(isOurLog)) return false;
  const from = normalizeEmail(mail.from);
  return from !== null && ownAddresses(ctx).has(from);
}

export interface HeldMail {
  id: string;
  reason: 'not_checked' | 'no_contact';
  sender: string;
  kind: 'in' | 'out';
  contactAddress: string | null;
  subject: string;
  body: string;
  sentAt: string;
}

/** More than this waiting is nobody's normal use, so the rest is dropped. */
const MAX_HELD = 200;

/** What a logged email is about: the email it copies, or the one forwarded inside it. */
function unwrap(
  ctx: Ctx,
  mail: MailToSave,
): { mail: MailToSave; kind: 'in' | 'out'; who: string[] } {
  const own = ownAddresses(ctx);
  const outside = (list: string[]) =>
    list.flatMap((a) => {
      const address = normalizeEmail(a);
      return address === null || isOurLog(address) || own.has(address) ? [] : [address];
    });
  const subject = mail.subject.replace(WORD, ' ').trim();
  const sentTo = outside([...mail.to, ...mail.cc]);
  if (sentTo.length > 0) return { mail: { ...mail, subject }, kind: 'out', who: sentTo };
  const inner = forwardedEmail(mail.text);
  if (inner === null) return { mail: { ...mail, subject }, kind: 'in', who: [] };
  const wrote = outside([inner.from]);
  return {
    mail: {
      ...mail,
      refs: [],
      from: inner.from,
      to: inner.to,
      cc: [],
      subject: inner.subject === '' ? subject : inner.subject,
      text: inner.body,
    },
    kind: wrote.length > 0 ? 'in' : 'out',
    who: wrote.length > 0 ? wrote : outside(inner.to),
  };
}

/**
 * Saves an email that was sent in, or keeps it for a person to look at. `checked` says the
 * mailbox provider vouched for the sender.
 */
export function logMail(
  ctx: Ctx,
  mail: MailToSave,
  options: { checked: boolean; mailboxId?: string },
): 'saved' | 'held' | 'ignored' {
  const id = mailId(mail);
  const about = unwrap(ctx, mail);
  const never = neverSaveList(ctx);
  if (about.who.some((a) => isNeverSaved(a, never))) return 'ignored';
  const known = about.who.find((a) => findContactByEmail(ctx, a) !== null);
  const contact = known === undefined ? null : findContactByEmail(ctx, known);
  const seen = ctx.db
    .prepare(
      'SELECT 1 FROM mail_messages WHERE message_id = @id UNION ALL SELECT 1 FROM mail_held WHERE message_id = @id',
    )
    .get({ id });
  return ctx.db.transaction(() => {
    if (options.checked && contact !== null) {
      ctx.db.prepare('DELETE FROM mail_held WHERE message_id = ?').run(id);
      const saved = saveMail(
        ctx,
        { ...about.mail, messageId: id },
        {
          sent: about.kind === 'out',
          contactId: contact.id,
          ...author(ctx, mail.from),
          ...(options.mailboxId === undefined ? {} : { mailboxId: options.mailboxId }),
        },
      );
      return saved === null ? 'ignored' : 'saved';
    }
    // Counted apart, so forged ones can't push out the team's own.
    const reason = options.checked ? 'no_contact' : 'not_checked';
    const waiting = ctx.db
      .prepare('SELECT count(*) FROM mail_held WHERE reason = ?')
      .pluck()
      .get(reason) as number;
    if (seen !== undefined || waiting >= MAX_HELD) return 'ignored';
    ctx.db
      .prepare(
        `INSERT INTO mail_held (id, message_id, reason, sender, kind, contact_address, subject, body, sent_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ctx.newId(),
        id,
        reason,
        mail.from,
        about.kind,
        known ?? about.who[0] ?? null,
        about.mail.subject.slice(0, 300) || '(no subject)',
        about.mail.text.slice(0, 50_000),
        (Number.isNaN(mail.at.getTime()) ? ctx.now() : mail.at).toISOString(),
        timestamp(ctx),
      );
    return 'held';
  })();
}

const author = (ctx: Ctx, from: string) => {
  const user = findUserByEmail(ctx, from);
  return user === null ? {} : { author: user.name };
};

interface HeldRow {
  id: string;
  message_id: string;
  reason: HeldMail['reason'];
  sender: string;
  kind: HeldMail['kind'];
  contact_address: string | null;
  subject: string;
  body: string;
  sent_at: string;
}

export function listHeldMail(ctx: Ctx): HeldMail[] {
  return (ctx.db.prepare('SELECT * FROM mail_held ORDER BY id').all() as HeldRow[]).map((r) => ({
    id: r.id,
    reason: r.reason,
    sender: r.sender,
    kind: r.kind,
    contactAddress: r.contact_address,
    subject: r.subject,
    body: r.body,
    sentAt: r.sent_at,
  }));
}

/** Someone looked at it and says whose it is. A new address becomes a contact. */
export function saveHeldMail(ctx: Ctx, id: string, email: string): { contactId: string } {
  const row = ctx.db.prepare('SELECT * FROM mail_held WHERE id = ?').get(id) as HeldRow | undefined;
  if (row === undefined) throw new SamError('NOT_FOUND', 'That email is not waiting any more');
  const address = normalizeEmail(email);
  if (address === null) throw new SamError('VALIDATION', 'Type the customer’s email address');
  return ctx.db.transaction(() => {
    const contact = contactForEmail(ctx, address, {}, 'email');
    saveMail(
      ctx,
      {
        messageId: row.message_id,
        refs: [],
        from: row.kind === 'in' ? address : row.sender,
        to: row.kind === 'in' ? [] : [address],
        cc: [],
        subject: row.subject,
        text: row.body,
        at: new Date(row.sent_at),
      },
      { sent: row.kind === 'out', contactId: contact.id, ...author(ctx, row.sender) },
    );
    ctx.db.prepare('DELETE FROM mail_held WHERE id = ?').run(id);
    return { contactId: contact.id };
  })();
}

export function discardHeldMail(ctx: Ctx, id: string): void {
  ctx.db.prepare('DELETE FROM mail_held WHERE id = ?').run(id);
}
