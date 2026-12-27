import { z } from 'zod';
import { sendBlocker } from '../channels/consent.js';
import type { EmailTransport } from '../channels/email.js';
import { escapeHtml } from '../channels/templates.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { getSettings } from '../settings/settings.js';

/**
 * Asks customers for a review on the business's own review page (Google, Trustpilot...).
 * Everyone who finishes the chosen step gets the same email and the same link, whatever they
 * think of the business: review sites forbid asking only happy customers. There is no setting
 * to pick people by their survey score, on purpose.
 */
const EVENTS = {
  job: 'project.done',
  ticket: 'ticket.solved',
  survey: 'survey.answered',
  visit: 'visit.done',
} as const;

const settingsSchema = z
  .object({
    on: z.boolean(),
    url: z.url({ protocol: /^https$/ }).max(1000),
    after: z.enum(['job', 'ticket', 'survey', 'visit']),
    waitDays: z.number().int().min(0).max(30),
  })
  .strict();
export type ReviewSettings = z.infer<typeof settingsSchema> & {
  /** Only what happens after this counts, so turning it on never emails old customers. */
  since: string;
};

const KEY = 'review_requests';
/** Nobody is asked twice within this time. */
const AGAIN_DAYS = 180;
/** What finished longer ago than this (SAM was closed) is left alone. */
const LATE_DAYS = 14;
const DAY = 86_400_000;

export function getReviewSettings(ctx: Ctx): ReviewSettings | null {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row === undefined ? null : (JSON.parse(row.value) as ReviewSettings);
}

export function saveReviewSettings(ctx: Ctx, input: unknown): ReviewSettings {
  const v = parseInput(settingsSchema, input, 'review settings');
  const had = getReviewSettings(ctx);
  const same = had?.on === true && v.on && had.after === v.after;
  const saved: ReviewSettings = { ...v, since: same ? had.since : timestamp(ctx) };
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(saved));
  return saved;
}

export interface ReviewRequest {
  id: string;
  contactId: string | null;
  to: string;
  status: string;
  reason: string | null;
  at: string;
}

/** Who was asked, latest first. */
export function listReviewRequests(ctx: Ctx): ReviewRequest[] {
  return ctx.db
    .prepare(
      `SELECT id, contact_id AS contactId, to_address AS "to", status, status_reason AS reason,
         created_at AS at
       FROM messages WHERE idempotency_key LIKE 'review:%' ORDER BY created_at DESC, id DESC LIMIT 50`,
    )
    .all() as ReviewRequest[];
}

const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

/** Emails everyone whose turn it is. Safe to run often: each person is asked once. */
export async function sendReviewRequests(
  ctx: Ctx,
  transport: EmailTransport,
): Promise<{ sent: number; failed: number }> {
  const result = { sent: 0, failed: 0 };
  const review = getReviewSettings(ctx);
  if (review?.on !== true) return result;
  const settings = getSettings(ctx);
  if (settings === null) throw new SamError('VALIDATION', 'Add your business details first');
  const now = ctx.now().getTime();
  const before = (days: number) => new Date(now - days * DAY).toISOString();
  const due = ctx.db
    .prepare(
      `SELECT id, contact_id AS contactId FROM events
       WHERE type = ? AND contact_id IS NOT NULL AND occurred_at >= ? AND occurred_at > ?
         AND occurred_at <= ?
       ORDER BY occurred_at LIMIT 200`,
    )
    .all(
      EVENTS[review.after],
      review.since,
      before(review.waitDays + LATE_DAYS),
      before(review.waitDays),
    ) as { id: string; contactId: string }[];
  const asked = ctx.db.prepare(
    `SELECT 1 FROM messages WHERE contact_id = ? AND idempotency_key LIKE 'review:%'
       AND status != 'failed' AND created_at > ?`,
  );
  for (const { id: eventId, contactId } of due) {
    if (asked.get(contactId, before(AGAIN_DAYS)) !== undefined) continue;
    const key = `review:${eventId}`;
    ctx.db.prepare('DELETE FROM messages WHERE idempotency_key = ?').run(key);
    const contact = getContact(ctx, contactId);
    const id = ctx.newId();
    const subject = oneLine(`How did we do? (${settings.businessName})`);
    const blocker = sendBlocker(ctx, contactId, 'email', 'transactional');
    ctx.db
      .prepare(
        `INSERT INTO messages (id, channel, contact_id, to_address, subject, status, status_reason, idempotency_key, created_at)
         VALUES (?, 'email', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        contactId,
        contact.email ?? '',
        subject,
        blocker === null ? 'sending' : 'suppressed',
        blocker,
        key,
        timestamp(ctx),
      );
    if (blocker !== null) continue;
    const lines = [
      `Hi${contact.firstName === null ? '' : ` ${contact.firstName}`},`,
      `Thank you for choosing ${settings.businessName}. Would you tell others how it went? Good or bad, an honest review helps other people, and helps us do better.`,
      `Write a review: ${review.url}`,
      settings.businessName,
    ];
    try {
      const { providerMessageId } = await transport.send({
        from: { name: oneLine(settings.fromName), address: settings.fromEmail },
        ...(settings.replyTo === undefined ? {} : { replyTo: settings.replyTo }),
        to: contact.email ?? '',
        subject,
        text: lines.join('\n\n'),
        html: `<!doctype html><html><body>\n${lines
          .map((l) =>
            l.endsWith(review.url)
              ? `<p><a href="${escapeHtml(review.url)}">Write a review</a></p>`
              : `<p>${escapeHtml(l)}</p>`,
          )
          .join('\n')}\n</body></html>`,
        headers: { 'X-SAM-Message-Id': id },
        messageId: id,
      });
      ctx.db.transaction(() => {
        ctx.db
          .prepare(
            "UPDATE messages SET status = 'sent', provider_message_id = ?, sent_at = ? WHERE id = ?",
          )
          .run(providerMessageId, timestamp(ctx), id);
        recordEvent(ctx, {
          type: 'review.requested',
          contactId,
          source: 'system',
          properties: { messageId: id },
        });
      })();
      result.sent++;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      ctx.db
        .prepare("UPDATE messages SET status = 'failed', status_reason = ? WHERE id = ?")
        .run(reason.slice(0, 500), id);
      result.failed++;
    }
  }
  return result;
}
