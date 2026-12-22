import { z } from 'zod';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { verifyTrackingToken } from '../security/tracking.js';

/**
 * Email topics (like HubSpot's subscription types): the kinds of marketing email a business
 * sends, such as "Newsletter" or "Offers". Each marketing email can belong to one, and
 * people choose which they still want on their email preferences page, instead of only
 * being able to unsubscribe from everything.
 */
export interface EmailTopic {
  key: string;
  name: string;
  description: string | null;
}

const topicInput = z
  .object({
    name: z.string().trim().min(1).max(60),
    description: z.string().trim().max(200).optional(),
  })
  .strict();

function keyFor(name: string): string {
  const key = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return key === '' ? 'topic' : key;
}

export function listTopics(ctx: Ctx): EmailTopic[] {
  return ctx.db
    .prepare('SELECT key, name, description FROM email_topics ORDER BY name')
    .all() as EmailTopic[];
}

export function getTopic(ctx: Ctx, key: string): EmailTopic {
  const row = ctx.db
    .prepare('SELECT key, name, description FROM email_topics WHERE key = ?')
    .get(key) as EmailTopic | undefined;
  if (row === undefined) throw notFound('Email topic', key);
  return row;
}

export function createTopic(ctx: Ctx, input: z.input<typeof topicInput>): EmailTopic {
  const v = parseInput(topicInput, input, 'email topic');
  const taken = ctx.db
    .prepare('SELECT 1 FROM email_topics WHERE name = ? COLLATE NOCASE')
    .get(v.name);
  if (taken !== undefined) throw new SamError('CONFLICT', `There is already a topic "${v.name}"`);
  let key = keyFor(v.name);
  for (let n = 2; ctx.db.prepare('SELECT 1 FROM email_topics WHERE key = ?').get(key); n += 1)
    key = `${keyFor(v.name)}_${String(n)}`;
  ctx.db
    .prepare('INSERT INTO email_topics (key, name, description, created_at) VALUES (?, ?, ?, ?)')
    .run(key, v.name, v.description ?? null, timestamp(ctx));
  return getTopic(ctx, key);
}

/** Removes a topic; its emails become general marketing email again. */
export function deleteTopic(ctx: Ctx, key: string): void {
  getTopic(ctx, key);
  ctx.db.prepare('DELETE FROM email_topics WHERE key = ?').run(key);
}

/** The topics, and whether this person still gets each. */
export function contactTopics(ctx: Ctx, contactId: string): (EmailTopic & { wanted: boolean })[] {
  getContact(ctx, contactId);
  const off = new Set(
    (
      ctx.db.prepare('SELECT topic_key FROM topic_optouts WHERE contact_id = ?').all(contactId) as {
        topic_key: string;
      }[]
    ).map((r) => r.topic_key),
  );
  return listTopics(ctx).map((t) => ({ ...t, wanted: !off.has(t.key) }));
}

/** Saves which topics a person wants (the others are turned off). */
export function saveTopicChoices(
  ctx: Ctx,
  contactId: string,
  wanted: readonly string[],
  source: string,
): void {
  const topics = contactTopics(ctx, contactId);
  const keep = new Set(wanted);
  ctx.db.transaction(() => {
    for (const t of topics) {
      if (keep.has(t.key) === t.wanted) continue;
      if (keep.has(t.key)) {
        ctx.db
          .prepare('DELETE FROM topic_optouts WHERE contact_id = ? AND topic_key = ?')
          .run(contactId, t.key);
      } else {
        ctx.db
          .prepare('INSERT INTO topic_optouts (contact_id, topic_key, updated_at) VALUES (?, ?, ?)')
          .run(contactId, t.key, timestamp(ctx));
      }
      recordEvent(ctx, {
        type: keep.has(t.key) ? 'email.topic_on' : 'email.topic_off',
        contactId,
        source: 'system',
        properties: { topic: t.key, source },
      });
    }
  })();
}

const choicesSchema = z.object({
  token: z.string().max(4096),
  on: z.array(z.string().max(60)).max(200),
  off: z.array(z.string().max(60)).max(200),
});

/**
 * Choices made on the relay's preferences page (see preferenceLink.ts). Only the topics that
 * page showed are touched; any added since stay as they are.
 */
export function receiveTopicChoices(ctx: Ctx, data: unknown): void {
  const v = parseInput(choicesSchema, data, 'email preferences');
  const p = verifyTrackingToken(ctx, v.token);
  if (p?.kind !== 'unsubscribe') {
    throw new SamError('VALIDATION', 'The preferences link is not genuine');
  }
  const wanted = contactTopics(ctx, p.contactId)
    .filter((t) => v.on.includes(t.key) || (t.wanted && !v.off.includes(t.key)))
    .map((t) => t.key);
  saveTopicChoices(ctx, p.contactId, wanted, 'preferences page');
}

/** Why an email of this topic may not go to this person, or null. */
export function topicBlocker(ctx: Ctx, contactId: string, topic: string | null): string | null {
  if (topic === null) return null;
  const row = ctx.db
    .prepare(
      `SELECT t.name FROM topic_optouts o JOIN email_topics t ON t.key = o.topic_key
       WHERE o.contact_id = ? AND o.topic_key = ?`,
    )
    .get(contactId, topic) as { name: string } | undefined;
  return row === undefined ? null : `the contact turned off "${row.name}" emails`;
}
