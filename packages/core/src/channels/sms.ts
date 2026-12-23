import { SamError } from '../errors.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { normalizePhone } from '../crm/normalize.js';
import { recordEvent } from '../events/events.js';
import { getSettings } from '../settings/settings.js';
import { RetryLater } from '../workflows/actions.js';
import { answerAge } from './ageCheck.js';
import {
  getSubscription,
  sendBlocker,
  subscribe,
  suppress,
  unsubscribe,
  type SendKind,
} from './consent.js';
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
  /** An approved WhatsApp template, sent instead of `text` (which is how it reads). */
  template?: { id: string; variables: Record<string, string> };
  /** A picture, at an address the provider can fetch it from. */
  mediaUrl?: string;
}

/** A WhatsApp message Meta has to approve before it may be sent to people out of the blue. */
export interface WhatsAppTemplate {
  id: string;
  name: string;
  language: string;
  body: string;
  /** The gaps, "1", "2"..., with the example each was approved with. */
  variables: Record<string, string>;
  /** "approved", or what Meta says instead ("pending", "rejected", "paused"...). */
  status: string;
  category: string | null;
}

export interface SmsTransport {
  send: (sms: OutgoingSms) => Promise<{ providerMessageId: string }>;
  /** What became of a text; null while it is still on its way. */
  delivery?: (
    providerMessageId: string,
  ) => Promise<{ result: 'delivered' | 'undelivered'; reason: string | null } | null>;
  templates?: () => Promise<WhatsAppTemplate[]>;
  /** Fetches a picture someone sent. Null when it has gone or is too large. */
  media?: (url: string) => Promise<Buffer | null>;
}

const STOP_WORDS = new Set(['stop', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit', 'optout']);
const START_WORDS = new Set(['start', 'unstop', 'yes']);
export const OPT_OUT = 'Reply STOP to opt out';
/** Marketing texts are only sent between these hours, business time (common legal rule). */
const QUIET_FROM = 21;
const QUIET_UNTIL = 8;
export const MAX_TEXT = 1600;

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
    /** An approved WhatsApp template, with its gaps filled in; `text` is how it reads. */
    template?: OutgoingSms['template'];
    mediaUrl?: string;
  },
): Promise<Message> {
  const kind = input.kind ?? 'marketing';
  const via = input.via ?? 'sms';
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
        `INSERT INTO messages (id, channel, contact_id, template_id, to_address, subject, status, status_reason, idempotency_key, created_at, via)
         VALUES (?, 'sms', ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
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
        via,
      );
  };
  const blocker = sendBlocker(ctx, contact.id, via, kind);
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
  // A template's words are fixed: what goes in its gaps was filled in already.
  const filled =
    input.template !== undefined
      ? input.text
      : fillFields(
          input.text,
          fieldValues(ctx, contact, getSettings(ctx)?.businessName ?? ''),
        ).trim();
  if (filled === '') throw new SamError('VALIDATION', 'The text is empty');
  const text =
    kind === 'marketing' && input.template === undefined && !filled.includes(OPT_OUT)
      ? `${filled}\n${OPT_OUT}`
      : filled;
  if (text.length > MAX_TEXT)
    throw new SamError('VALIDATION', `Texts can be at most ${String(MAX_TEXT)} characters`);
  // The text is kept in the subject column, so the timeline shows what was sent.
  insert('sending', null, text);
  try {
    const { providerMessageId } = await transport.send({
      to: contact.phone ?? '',
      text,
      via,
      messageId: id,
      ...(input.template === undefined ? {} : { template: input.template }),
      ...(input.mediaUrl === undefined ? {} : { mediaUrl: input.mediaUrl }),
    });
    ctx.db.transaction(() => {
      ctx.db
        .prepare(
          "UPDATE messages SET status = 'sent', provider_message_id = ?, sent_at = ? WHERE id = ?",
        )
        .run(providerMessageId, timestamp(ctx), id);
      recordEvent(ctx, {
        type: `${via}.sent`,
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
  input: {
    from: string;
    text: string;
    via?: 'sms' | 'whatsapp';
    key: string;
    at?: Date;
    /** Where the provider keeps the pictures that came with it. */
    media?: string[];
  },
): {
  action: 'unsubscribed' | 'subscribed' | 'age_answered' | 'recorded' | 'unknown_sender';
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
  const word = input.text
    .trim()
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  const via = input.via ?? 'sms';
  const media = input.media ?? [];
  if (row === undefined) {
    // STOP counts for the number, whoever has it; anything else waits for someone to look.
    if (phone !== null && STOP_WORDS.has(word)) suppress(ctx, 'sms', phone, 'unsubscribed');
    else if (phone !== null) {
      ctx.db
        .prepare(
          `INSERT INTO text_held (id, message_id, phone, via, body, media, received_at)
           VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(message_id) DO NOTHING`,
        )
        .run(
          ctx.newId(),
          input.key,
          phone,
          via,
          input.text.slice(0, MAX_TEXT),
          JSON.stringify(media),
          (input.at ?? ctx.now()).toISOString(),
        );
    }
    return { action: 'unknown_sender', contactId: null };
  }
  return ctx.db.transaction(() => {
    const done = ctx.db
      .prepare('SELECT 1 FROM events WHERE idempotency_key = ?')
      .get(`sms:${input.key}`);
    let action: 'unsubscribed' | 'subscribed' | 'age_answered' | 'recorded' = 'recorded';
    if (done === undefined) {
      if (STOP_WORDS.has(word)) {
        for (const channel of ['sms', 'whatsapp'] as const) {
          if (channel === 'sms' || getSubscription(ctx, row.id, channel) !== null)
            unsubscribe(ctx, row.id, channel, `replied ${word.toUpperCase()}`);
        }
        action = 'unsubscribed';
      } else if (answerAge(ctx, row.id, input.text) !== null) {
        action = 'age_answered';
      } else if (START_WORDS.has(word)) {
        // Texting START is a clear opt-in; the do-not-send entry from STOP is lifted.
        ctx.db
          .prepare(
            "DELETE FROM suppressions WHERE channel IN ('sms', 'whatsapp') AND address = ? AND reason = 'unsubscribed'",
          )
          .run(phone);
        // For where they wrote it, and what their STOP ended.
        for (const channel of ['sms', 'whatsapp'] as const) {
          if (channel === via || getSubscription(ctx, row.id, channel)?.status === 'unsubscribed')
            subscribe(ctx, row.id, {
              channel,
              basis: 'consent',
              source: `replied ${word.toUpperCase()}`,
            });
        }
        action = 'subscribed';
      }
    }
    recordEvent(ctx, {
      type: `${via}.received`,
      contactId: row.id,
      source: 'api',
      properties: {
        // A date of birth is not kept on the timeline (see ageCheck.ts).
        text:
          action === 'age_answered' ? 'Answered the age question' : input.text.slice(0, MAX_TEXT),
        ...(media.length === 0 ? {} : { media }),
        ...(action === 'recorded' ? {} : { handled: true }),
        ...(action === 'age_answered' ? { age: true } : {}),
      },
      ...(input.at === undefined ? {} : { occurredAt: input.at.toISOString() }),
      idempotencyKey: `sms:${input.key}`,
    });
    return { action, contactId: row.id };
  })();
}
