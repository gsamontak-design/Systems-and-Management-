import { sendBlocker } from '../channels/consent.js';
import type { EmailTransport } from '../channels/email.js';
import { quietHoursEnd, sendSms, type SmsTransport } from '../channels/sms.js';
import { noteSentText } from '../channels/textInbox.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import { addDays, businessToday, formatDate, sendDocumentEmail } from '../revenue/documents.js';
import { getSettings } from '../settings/settings.js';
import { textIfAgreed } from './bookingReminders.js';
import { getFieldJob, type FieldJob } from './fieldJobs.js';

/**
 * What customers hear about a visit: that it is planned (or moved), a reminder the day before,
 * and "on my way" when a person presses it. Nothing goes out at night.
 */
const planOf = (j: FieldJob) => `${j.day} ${j.atTime ?? ''}`.trim();
const whenOf = (j: FieldJob) => `${formatDate(j.day)}${j.atTime === null ? '' : ` at ${j.atTime}`}`;

async function tell(
  ctx: Ctx,
  t: { email: EmailTransport | null; sms: SmsTransport | null },
  j: FieldJob,
  kind: 'told' | 'reminded',
): Promise<void> {
  const settings = getSettings(ctx);
  if (settings === null) throw new SamError('VALIDATION', 'Add your business details first');
  if (j.contactId === null) throw new Error('the visit has no contact to write to');
  const who = j.userName === null ? '' : ` ${j.userName} is coming.`;
  const line =
    kind === 'told'
      ? `${settings.businessName}: your visit (${j.title}) is planned for ${whenOf(j)}.${who}`
      : `${settings.businessName}: a reminder of your visit (${j.title}) on ${whenOf(j)}.${who}`;
  const text = `${line} Another day suits you better? Just answer this message.`;
  if (await textIfAgreed(ctx, t.sms, j.contactId, text, `visit-${kind}:${j.id}:${planOf(j)}`))
    return;
  if (t.email === null) throw new Error('Connect your mailbox in Settings > Connections');
  const blocker = sendBlocker(ctx, j.contactId, 'email', 'transactional');
  if (blocker !== null) throw new Error(blocker);
  await sendDocumentEmail(ctx, t.email, {
    contactId: j.contactId,
    subject: `${kind === 'told' ? 'Your visit' : 'Reminder: your visit'} on ${whenOf(j)}`,
    intro: [`Hi ${getContact(ctx, j.contactId).firstName ?? 'there'},`, line],
    table: { text: '', html: '' },
    outro: [
      ...(j.address === null ? [] : [`Where: ${j.address}`]),
      'Does another day suit you better? Just reply to this email.',
    ],
  });
}

/** Sends what is due: one message for each day and time planned, one reminder the day before. */
export async function tellAboutVisits(
  ctx: Ctx,
  transports: { email: EmailTransport | null; sms: SmsTransport | null },
): Promise<{ sent: number; failed: number }> {
  const result = { sent: 0, failed: 0 };
  // With nothing connected they wait, instead of each one failing.
  if (transports.email === null && transports.sms === null) return result;
  if (quietHoursEnd(ctx) !== null) return result;
  const today = businessToday(ctx);
  const tomorrow = addDays(today, 1);
  const plan = "trim(day || ' ' || coalesce(at_time, ''))";
  const due = ctx.db
    .prepare(
      `SELECT id, (told_of IS NOT ${plan}) AS isNew FROM field_jobs
       WHERE status = 'planned' AND tell_customer = 1 AND contact_id IS NOT NULL AND tell_error IS NULL
         AND ((day >= @today AND told_of IS NOT ${plan}
               -- Of visits that repeat, people are told of the next; the others get their reminder.
               AND (series_id IS NULL OR day <= date(@today, '+14 days')))
           OR (day = @tomorrow AND reminded_of IS NOT ${plan}))
       ORDER BY day, at_time LIMIT 200`,
    )
    .all({ today, tomorrow }) as { id: string; isNew: number }[];
  for (const { id, isNew } of due) {
    const j = getFieldJob(ctx, id);
    const kind = isNew === 1 ? 'told' : 'reminded';
    let error: string | null = null;
    try {
      await tell(ctx, transports, j, kind);
      result.sent++;
    } catch (e) {
      error = (e instanceof Error ? e.message : String(e)).slice(0, 500);
      result.failed++;
    }
    // Told only now of a visit tomorrow: that is the reminder too.
    const both = kind === 'reminded' || j.day <= tomorrow;
    ctx.db
      .prepare(
        `UPDATE field_jobs SET tell_error = ?,
           told_of = CASE WHEN ? THEN ? ELSE told_of END,
           reminded_of = CASE WHEN ? THEN ? ELSE reminded_of END WHERE id = ?`,
      )
      .run(error, error === null ? 1 : 0, planOf(j), error === null && both ? 1 : 0, planOf(j), id);
  }
  return result;
}

/** Texts the customer that someone is on the way, once a person pressed the button. */
export async function onMyWay(
  ctx: Ctx,
  sms: SmsTransport,
  jobId: string,
  minutes: number,
): Promise<FieldJob> {
  const j = getFieldJob(ctx, jobId);
  if (j.status !== 'planned') throw new SamError('CONFLICT', 'This visit is not planned any more');
  if (j.contactId === null) throw new SamError('VALIDATION', 'Say who the visit is for first');
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 600) {
    throw new SamError('VALIDATION', 'Say in how many minutes you are there (1 to 600)');
  }
  if (quietHoursEnd(ctx) !== null) {
    throw new SamError('CONFLICT', 'It is night-time for your customers. Call them instead.');
  }
  const business = getSettings(ctx)?.businessName;
  const from = [j.userName, business].filter((x) => x != null).join(' from ');
  const sent = await sendSms(ctx, sms, {
    contactId: j.contactId,
    text: `${from === '' ? 'We are' : `${from} is`} on the way and will be with you in about ${String(minutes)} minutes. You can answer this text.`,
    kind: 'transactional',
  });
  if (sent.status !== 'sent') {
    throw new SamError('CONFLICT', `The text was not sent: ${sent.statusReason ?? 'not allowed'}`);
  }
  // Their answer lands in the same conversation in the team inbox.
  noteSentText(ctx, sent);
  ctx.db.prepare('UPDATE field_jobs SET on_way_at = ? WHERE id = ?').run(timestamp(ctx), jobId);
  return getFieldJob(ctx, jobId);
}
