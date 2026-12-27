import { z } from 'zod';
import { missedCalls } from '../calls/missedCalls.js';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { readMeta, writeMeta } from '../util/meta.js';

/**
 * Everybody who has no answer yet, in one list across all channels, the longest wait first.
 * An answer from a person, the AI or a ready-made reply takes someone off it.
 */
export interface Waiting {
  /** Where to answer: a page of SAM, such as "chats/01J…". */
  path: string;
  channel: string;
  name: string;
  contactId: string | null;
  since: string;
  waitedMinutes: number;
  preview: string;
}

const NAME = `coalesce(nullif(trim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')), ''), p.email, p.phone)`;

/** The first message since the last answer, for each open conversation where there is one. */
const OPEN = `
  SELECT 'inbox/' || c.id AS path, c.channel AS channel, ${NAME} AS name, c.contact_id AS contactId,
    (SELECT min(m.created_at) FROM mail_messages m WHERE m.conversation_id = c.id AND m.kind = 'in'
       AND m.created_at > coalesce((SELECT max(o.created_at) FROM mail_messages o
         WHERE o.conversation_id = c.id AND o.kind = 'out' AND o.problem IS NULL), '')) AS since,
    (SELECT m.body FROM mail_messages m WHERE m.conversation_id = c.id AND m.kind = 'in'
       ORDER BY m.created_at DESC LIMIT 1) AS preview
  FROM mail_conversations c LEFT JOIN contacts p ON p.id = c.contact_id
  WHERE c.status = 'open' AND c.ticket_id IS NULL
  UNION ALL
  SELECT 'chats/' || c.id, 'chat', coalesce(${NAME}, c.visitor_name, c.visitor_email), c.contact_id,
    (SELECT min(m.created_at) FROM chat_messages m WHERE m.chat_id = c.id AND m.direction = 'in'
       AND m.created_at > coalesce((SELECT max(o.created_at) FROM chat_messages o
         WHERE o.chat_id = c.id AND o.direction = 'out' AND o.status <> 'failed'), '')),
    (SELECT m.text FROM chat_messages m WHERE m.chat_id = c.id AND m.direction = 'in'
       ORDER BY m.created_at DESC LIMIT 1)
  FROM chats c LEFT JOIN contacts p ON p.id = c.contact_id WHERE c.status = 'open'
  UNION ALL
  SELECT 'tickets/' || t.id, 'ticket', ${NAME}, t.contact_id,
    CASE WHEN EXISTS (SELECT 1 FROM ticket_messages m WHERE m.ticket_id = t.id AND m.kind = 'reply')
      THEN (SELECT min(m.created_at) FROM ticket_messages m WHERE m.ticket_id = t.id
        AND m.kind = 'customer' AND m.created_at > (SELECT max(o.created_at) FROM ticket_messages o
          WHERE o.ticket_id = t.id AND o.kind = 'reply'))
      ELSE t.created_at END,
    t.subject
  FROM tickets t LEFT JOIN contacts p ON p.id = t.contact_id WHERE t.status IN ('new', 'open')`;

export function whoWaits(ctx: Ctx): Waiting[] {
  const now = ctx.now().getTime();
  const rows = ctx.db.prepare(`SELECT * FROM (${OPEN}) WHERE since IS NOT NULL`).all() as (Omit<
    Waiting,
    'waitedMinutes' | 'name'
  > & { name: string | null })[];
  const calls = missedCalls(ctx).map((c) => ({
    path: 'calls',
    channel: 'call',
    name: c.name ?? c.number,
    contactId: c.contactId,
    since: c.cameAt,
    preview: c.message ?? 'Missed call',
  }));
  return [...rows, ...calls]
    .map((r) => ({
      ...r,
      name: r.name ?? 'A customer',
      preview: r.preview.replace(/\s+/g, ' ').trim().slice(0, 200),
      waitedMinutes: Math.max(0, Math.floor((now - Date.parse(r.since)) / 60_000)),
    }))
    .sort((a, b) => a.since.localeCompare(b.since));
}

export interface FirstAnswers {
  days: number;
  channels: { channel: string; answered: number; averageMinutes: number }[];
}
/** How long customers waited for the first answer, for conversations begun lately. */
export function firstAnswers(ctx: Ctx, days = 30): FirstAnswers {
  const from = new Date(ctx.now().getTime() - days * 86_400_000).toISOString();
  const first = (table: string, key: string, kind: string, to: string) =>
    `(SELECT min(m.created_at) FROM ${table} m WHERE m.${key} = c.id AND m.${kind} = '${to}')`;
  const rows = ctx.db
    .prepare(
      `SELECT channel, count(*) AS answered,
         round(avg((julianday(answered) - julianday(asked)) * 1440)) AS averageMinutes
       FROM (
         SELECT c.channel, ${first('mail_messages', 'conversation_id', 'kind', 'in')} AS asked,
           ${first('mail_messages', 'conversation_id', 'kind', 'out')} AS answered
         FROM mail_conversations c WHERE c.created_at >= @from
         UNION ALL
         SELECT 'chat', ${first('chat_messages', 'chat_id', 'direction', 'in')},
           ${first('chat_messages', 'chat_id', 'direction', 'out')}
         FROM chats c WHERE c.created_at >= @from
         UNION ALL
         SELECT 'ticket', c.created_at, ${first('ticket_messages', 'ticket_id', 'kind', 'reply')}
         FROM tickets c WHERE c.created_at >= @from
       ) WHERE answered > asked GROUP BY channel ORDER BY channel`,
    )
    .all({ from }) as FirstAnswers['channels'];
  return { days, channels: rows };
}

const KEY = 'waiting_alert';
interface Alert {
  /** Null: no alert. */
  afterMinutes: number | null;
  /** Who was told about: "path since". */
  told: string[];
}
const alert = (ctx: Ctx) =>
  (readMeta(ctx, KEY) as Alert | null) ?? { afterMinutes: null, told: [] };

export const getWaitingAlert = (ctx: Ctx): number | null => alert(ctx).afterMinutes;
export function setWaitingAlert(ctx: Ctx, minutes: unknown): number | null {
  const afterMinutes = parseInput(z.number().int().min(5).max(10_080).nullable(), minutes, 'time');
  writeMeta(ctx, KEY, { ...alert(ctx), afterMinutes });
  return afterMinutes;
}

/** Tells the team, once for each wait, who has waited longer than the time they chose. */
export function warnWhoWaits(ctx: Ctx): number {
  const { afterMinutes, told } = alert(ctx);
  if (afterMinutes === null) return 0;
  const late = whoWaits(ctx).filter((w) => w.waitedMinutes >= afterMinutes);
  const key = (w: Waiting) => `${w.path} ${w.since}`;
  const fresh = late.filter((w) => !told.includes(key(w)));
  for (const w of fresh) {
    recordEvent(ctx, {
      type: 'customer.waiting',
      ...(w.contactId === null ? { anonymousId: `waiting:${w.path}` } : { contactId: w.contactId }),
      source: 'system',
      properties: { name: w.name, channel: w.channel, minutes: w.waitedMinutes },
    });
  }
  writeMeta(ctx, KEY, { afterMinutes, told: late.map(key) });
  return fresh.length;
}
