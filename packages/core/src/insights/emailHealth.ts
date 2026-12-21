import type { Ctx } from '../crm/context.js';
import { getSettings } from '../settings/settings.js';

/** How the marketing email of the last 30 days is doing, and what to do about any problem. */
export interface EmailHealth {
  sent: number;
  /** Percentages of the emails sent, to one decimal place. */
  bounceRate: number;
  unsubscribeRate: number;
  /** Null when opens can't be seen, because SAM has no tracking address. */
  openRate: number | null;
  verdict: Verdict;
  /** One sentence for each problem. */
  advice: string[];
}
type Verdict = 'too_few' | 'good' | 'watch' | 'bad';

const DAYS = 30;

export function emailVerdict(
  sent: number,
  bounced: number,
  unsubscribed: number,
): { verdict: Verdict; advice: string[] } {
  if (sent < 50) return { verdict: 'too_few', advice: [] };
  const bounceRate = bounced / sent;
  const unsubscribeRate = unsubscribed / sent;
  const levels: Verdict[] = [
    bounceRate >= 0.05 ? 'bad' : bounceRate >= 0.02 ? 'watch' : 'good',
    unsubscribeRate >= 0.02 ? 'bad' : unsubscribeRate >= 0.005 ? 'watch' : 'good',
  ];
  const advice: string[] = [];
  if (levels[0] !== 'good') {
    advice.push(
      'Too many emails bounce: take old or bought addresses off your lists before you send again.',
    );
  }
  if (levels[1] !== 'good') {
    advice.push(
      'Too many people unsubscribe: send less often, or only to people who care about the topic.',
    );
  }
  return {
    verdict: levels.includes('bad') ? 'bad' : levels.includes('watch') ? 'watch' : 'good',
    advice,
  };
}

export function emailHealth(ctx: Ctx): EmailHealth {
  const since = new Date(ctx.now().getTime() - DAYS * 86_400_000).toISOString();
  // Each outcome counts once per email. Events can't be older than the emails they are about.
  const n = ctx.db
    .prepare(
      `WITH hits AS (
         SELECT DISTINCT type, json_extract(properties, '$.messageId') AS id FROM events
         WHERE type IN ('email.bounced', 'email.unsubscribed', 'email.opened') AND occurred_at > @since)
       SELECT COUNT(*) AS sent,
         coalesce(SUM(m.id IN (SELECT id FROM hits WHERE type = 'email.bounced')), 0) AS bounced,
         coalesce(SUM(m.id IN (SELECT id FROM hits WHERE type = 'email.unsubscribed')), 0) AS unsubscribed,
         coalesce(SUM(m.id IN (SELECT id FROM hits WHERE type = 'email.opened')), 0) AS opened
       FROM messages m JOIN email_templates t ON t.id = m.template_id
       WHERE m.channel = 'email' AND m.status = 'sent' AND t.kind = 'marketing' AND m.sent_at > @since`,
    )
    .get({ since }) as { sent: number; bounced: number; unsubscribed: number; opened: number };
  const rate = (count: number) => (n.sent === 0 ? 0 : Math.round((1000 * count) / n.sent) / 10);
  return {
    sent: n.sent,
    bounceRate: rate(n.bounced),
    unsubscribeRate: rate(n.unsubscribed),
    openRate:
      n.opened === 0 && getSettings(ctx)?.publicBaseUrl === undefined ? null : rate(n.opened),
    ...emailVerdict(n.sent, n.bounced, n.unsubscribed),
  };
}
