import { SamError } from '../errors.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { normalizePhone } from '../crm/normalize.js';
import { recordEvent } from '../events/events.js';
import { getSettings } from '../settings/settings.js';
import { RetryLater } from '../workflows/actions.js';
import { sendBlocker, subscribe, unsubscribe, type SendKind } from './consent.js';
import { getMessage, type Message } from './email.js';
import { fieldValues, fillFields } from './templates.js';

/**
 * Text messages (SMS, and WhatsApp through the same providers), sent from the business's own
 * account with a provider such as Twilio. Marketing texts follow the usual rules: only to
 * people who agreed, never at night in the business's time zone, and always with "Reply
 * STOP to opt out". Replying STOP is honoured straight away.
 */
export interface OutgoingSms {
  to: string;
  text: string;
  /** "whatsapp" sends through the provider's WhatsApp channel. */
  via: 'sms' | 'whatsapp';
  messageId: string;
}

export interface SmsTransport {
  send: (sms: OutgoingSms) => Promise<{ providerMessageId: string }>;
}

const STOP_WORDS = new Set(['stop', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit', 'optout']);
const START_WORDS = new Set(['start', 'unstop', 'yes']);
const OPT_OUT = 'Reply STOP to opt out';
/** Marketing texts are only sent between these hours, business time (common legal rule). */
const QUIET_FROM = 21;
const QUIET_UNTIL = 8;
const MAX_TEXT = 1600;

/** The hour of day (0-23) in a time zone; falls back to UTC for unknown zones. */
function hourIn(date: Date, timeZone: string | undefined): number {
  try {
    return Number(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: timeZone ?? 'UTC',
        hour: 'numeric',
        hourCycle: 'h23',
      }).format(date),
    );
  } catch {
    return date.getUTCHours();
  }
}

/** When marketing texts may next go out, or null if now is fine. */
export function quietHoursEnd(ctx: Ctx): Date | null {
  const tz = getSettings(ctx)?.timezone;
  const now = ctx.now();
  if (hourIn(now, tz) < QUIET_FROM && hourIn(now, tz) >= QUIET_UNTIL) return null;
  // Step forward by whole hours to the first allowed hour (handles any zone and DST).
  const next = new Date(now);
  next.setUTCMinutes(0, 0, 0);
  for (let i = 0; i < 24; i++) {
    next.setUTCHours(next.getUTCHours() + 1);
    const h = hourIn(next, tz);
    if (h >= QUIET_UNTIL && h < QUIET_FROM) return next;
  }
  /* v8 ignore next -- every time zone has daytime */
  return null;
}

/**
 * Sends a text to a contact, after checking consent, the do-not-send list and (for
 * marketing) quiet hours. Blocked sends are recorded as "suppressed"; during quiet hours it
 * throws RetryLater so workflows wait for the morning.
 */
export async function sendSms(
  ctx: Ctx,
  transport: SmsTransport,
  input: {
    contactId: string;
    text: string;
    kind?: SendKind;
    via?: 'sms' | 'whatsapp';
    idempotencyKey?: string;
  },
): Promise<Message> {
  const kind = input.kind ?? 'marketing';
  if (input.idempotencyKey !== undefined) {
    const existing = ctx.db
      .prepare('SELECT id, status FROM messages WHERE idempotency_key = ?')
      .get(input.idempotencyKey) as { id: string; status: string } | undefined;
    if (existing !== undefined && existing.status !== 'failed') return getMessage(ctx, existing.id);
    if (existing !== undefined)
      ctx.db.prepare('DELETE FROM messages WHERE id = ?').run(existing.id);
  }
  const contact = getContact(ctx, input.contactId);
  const id = ctx.newId();
  const insert = (status: Message['status'], reason: string | null, body: string | null) => {
    ctx.db
      .prepare(
        `INSERT INTO messages (id, channel, contact_id, template_id, to_address, subject, status, status_reason, idempotency_key, created_at)
         VALUES (?, 'sms', ?, NULL, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        contact.id,
        contact.phone ?? '',
        body,
        status,
        reason,
        input.idempotencyKey ?? null,
        timestamp(ctx),
      );
  };
  const blocker = sendBlocker(ctx, contact.id, 'sms', kind);
  if (blocker !== null) {
    ctx.db.transaction(() => {
      insert('suppressed', blocker, null);
      recordEvent(ctx, {
        type: 'sms.suppressed',
        contactId: contact.id,
        source: 'system',
        properties: { messageId: id, reason: blocker },
      });
    })();
    return getMessage(ctx, id);
  }
  if (kind === 'marketing') {
    const resume = quietHoursEnd(ctx);
    if (resume !== null) throw new RetryLater('It is night-time for your customers', resume);
  }
  const filled = fillFields(
    input.text,
    fieldValues(ctx, contact, getSettings(ctx)?.businessName ?? ''),
  ).trim();
  if (filled === '') throw new SamError('VALIDATION', 'The text is empty');
  const text = kind === 'marketing' && !filled.includes(OPT_OUT) ? `${filled}\n${OPT_OUT}` : filled;
  if (text.length > MAX_TEXT)
    throw new SamError('VALIDATION', `Texts can be at most ${String(MAX_TEXT)} characters`);
  // The text is kept in the subject column, so the timeline shows what was sent.
  insert('sending', null, text);
  try {
    const { providerMessageId } = await transport.send({
      to: contact.phone ?? '',
      text,
      via: input.via ?? 'sms',
      messageId: id,
    });
    ctx.db.transaction(() => {
      ctx.db
        .prepare(
          "UPDATE messages SET status = 'sent', provider_message_id = ?, sent_at = ? WHERE id = ?",
        )
        .run(providerMessageId, timestamp(ctx), id);
      recordEvent(ctx, {
        type: `${input.via ?? 'sms'}.sent`,
        contactId: contact.id,
        source: 'system',
        properties: { messageId: id, text },
      });
    })();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.db
      .prepare("UPDATE messages SET status = 'failed', status_reason = ? WHERE id = ?")
      .run(reason.slice(0, 500), id);
    throw new SamError('CONFLICT', `Text could not be sent: ${reason}`, { cause: error });
  }
  return getMessage(ctx, id);
}

/**
 * A text someone sent to the business. STOP (and similar words) unsubscribes them from
 * texts at once; START opts them back in. Everything else goes on their timeline.
 * Returns what was done, so the provider can be answered.
 */
export function receiveSms(
  ctx: Ctx,
  input: { from: string; text: string; via?: 'sms' | 'whatsapp'; key: string; at?: Date },
): {
  action: 'unsubscribed' | 'subscribed' | 'recorded' | 'unknown_sender';
  contactId: string | null;
} {
  const phone = normalizePhone(input.from);
  const row =
    phone === null
      ? undefined
      : (ctx.db
          .prepare(
            'SELECT id FROM contacts WHERE phone = ? ORDER BY archived_at IS NOT NULL, id LIMIT 1',
          )
          .get(phone) as { id: string } | undefined);
  if (row === undefined) return { action: 'unknown_sender', contactId: null };
  const word = input.text
    .trim()
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  const via = input.via ?? 'sms';
  return ctx.db.transaction(() => {
    const done = ctx.db
      .prepare('SELECT 1 FROM events WHERE idempotency_key = ?')
      .get(`sms:${input.key}`);
    let action: 'unsubscribed' | 'subscribed' | 'recorded' = 'recorded';
    if (done === undefined) {
      if (STOP_WORDS.has(word)) {
        unsubscribe(ctx, row.id, 'sms', `replied ${word.toUpperCase()}`);
        action = 'unsubscribed';
      } else if (START_WORDS.has(word)) {
        // Texting START is a clear opt-in; the do-not-send entry from STOP is lifted.
        ctx.db
          .prepare(
            "DELETE FROM suppressions WHERE channel = 'sms' AND address = ? AND reason = 'unsubscribed'",
          )
          .run(phone);
        subscribe(ctx, row.id, {
          channel: 'sms',
          basis: 'consent',
          source: `replied ${word.toUpperCase()}`,
        });
        action = 'subscribed';
      }
    }
    recordEvent(ctx, {
      type: `${via}.received`,
      contactId: row.id,
      source: 'api',
      properties: { text: input.text.slice(0, MAX_TEXT) },
      ...(input.at === undefined ? {} : { occurredAt: input.at.toISOString() }),
      idempotencyKey: `sms:${input.key}`,
    });
    return { action, contactId: row.id };
  })();
}
