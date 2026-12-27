import { getSubscription, sendBlocker } from '../channels/consent.js';
import type { EmailTransport } from '../channels/email.js';
import { quietHoursEnd, sendSms, type SmsTransport } from '../channels/sms.js';
import { escapeHtml } from '../channels/templates.js';
import type { Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { getSettings } from '../settings/settings.js';
import {
  bookingCancelLink,
  formatBookingTime,
  getBooking,
  type Booking,
  type BookingPage,
} from './booking.js';

/**
 * Reminders before a booked time, once for each time booked: a moved booking is reminded
 * again. A text goes only to people who agreed to texts, with Twilio connected, and not at
 * night; anyone else gets the email instead.
 */
interface DueRow {
  id: string;
  starts_at: string;
  updated_at: string;
  remind_minutes: number;
  remind_by: BookingPage['remindBy'];
}

const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

/** Texts someone who agreed to texts, by day. False when it did not go, so an email can. */
export async function textIfAgreed(
  ctx: Ctx,
  sms: SmsTransport | null,
  contactId: string | null,
  text: string,
  idempotencyKey: string,
): Promise<boolean> {
  if (sms === null || contactId === null || quietHoursEnd(ctx) !== null) return false;
  if (sendBlocker(ctx, contactId, 'sms', 'transactional') !== null) return false;
  if (getSubscription(ctx, contactId, 'sms')?.status !== 'subscribed') return false;
  try {
    const sent = await sendSms(ctx, sms, {
      contactId,
      text,
      kind: 'transactional',
      idempotencyKey,
    });
    return sent.status === 'sent';
  } catch {
    return false; // Twilio said no; the email goes instead.
  }
}

/** Sends the reminders that are due. Safe to run often. */
export async function sendBookingReminders(
  ctx: Ctx,
  transports: { email: EmailTransport | null; sms: SmsTransport | null },
): Promise<{ sent: number; failed: number }> {
  const now = ctx.now();
  const rows = ctx.db
    .prepare(
      `SELECT b.id, b.starts_at, b.updated_at, p.remind_minutes, p.remind_by
       FROM bookings b JOIN booking_pages p ON p.id = b.page_id
       WHERE b.status = 'confirmed' AND p.remind_minutes IS NOT NULL AND b.starts_at > ?
         AND b.reminded_start IS NOT b.starts_at
       ORDER BY b.starts_at LIMIT 500`,
    )
    .all(now.toISOString()) as DueRow[];
  const result = { sent: 0, failed: 0 };
  const mark = (row: DueRow, error: string | null) =>
    ctx.db
      .prepare('UPDATE bookings SET reminded_start = ?, remind_error = ? WHERE id = ?')
      .run(error === null ? row.starts_at : null, error?.slice(0, 500) ?? null, row.id);
  for (const row of rows) {
    const due = Date.parse(row.starts_at) - row.remind_minutes * 60_000;
    if (due > now.getTime()) continue;
    // Booked or moved after the reminder was due: the confirmation has only just gone out.
    if (Date.parse(row.updated_at) > due) {
      mark(row, null);
      continue;
    }
    const b = getBooking(ctx, row.id);
    try {
      await remind(ctx, transports, b, row.remind_by);
      mark(row, null);
      if (b.contactId !== null) {
        recordEvent(ctx, {
          type: 'booking.reminded',
          contactId: b.contactId,
          source: 'system',
          properties: { bookingId: b.id, startsAt: b.startsAt },
          idempotencyKey: `booking-reminded:${b.id}:${b.startsAt}`,
        });
      }
      result.sent++;
    } catch (error) {
      mark(row, error instanceof Error ? error.message : String(error));
      result.failed++;
    }
  }
  return result;
}

async function remind(
  ctx: Ctx,
  { email, sms }: { email: EmailTransport | null; sms: SmsTransport | null },
  b: Booking,
  by: BookingPage['remindBy'],
): Promise<void> {
  const settings = getSettings(ctx);
  if (settings === null) throw new SamError('VALIDATION', 'Add your business details first');
  const when = formatBookingTime(b.startsAt, settings.timezone ?? 'UTC');
  const line = `Reminder: ${b.title} with ${settings.businessName} on ${when}.`;
  if (by !== 'email') {
    const texted = await textIfAgreed(
      ctx,
      sms,
      b.contactId,
      line,
      `booking-reminder:${b.id}:${b.startsAt}`,
    );
    if (texted && by === 'text') return;
    if (texted && email === null) return;
  }
  if (email === null) throw new Error('Connect your mailbox in Settings > Connections');
  if (b.contactId === null) throw new Error('the contact was deleted');
  const blocker = sendBlocker(ctx, b.contactId, 'email', 'transactional');
  if (blocker !== null) throw new Error(blocker);
  const link = bookingCancelLink(ctx, b);
  const lines = [
    `Hi ${b.name},`,
    line,
    ...(b.location === null ? [] : [`Where: ${b.location}`]),
    ...(link === null ? [] : [`Can’t make it? Move or cancel it here: ${link}`]),
    settings.businessName,
  ];
  await email.send({
    from: { name: oneLine(settings.fromName), address: settings.fromEmail },
    ...(settings.replyTo === undefined ? {} : { replyTo: settings.replyTo }),
    to: b.email,
    subject: oneLine(`Reminder: ${b.title} with ${settings.businessName}`),
    text: lines.join('\n\n'),
    html: `<!doctype html><html><body>\n${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('\n')}\n</body></html>`,
    headers: { 'X-SAM-Booking-Id': b.id },
    messageId: `${b.id}.reminder.${String(Date.parse(b.startsAt))}`,
  });
}
