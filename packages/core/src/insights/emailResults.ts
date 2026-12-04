import type { Ctx } from '../crm/context.js';
import { getTemplate } from '../channels/templates.js';

/**
 * How one email did: how many were sent, and how many of those were opened, clicked,
 * replied to, bounced or led to an unsubscribe. Each is counted once per email sent, so
 * someone who opens it five times counts once, and rates are out of the emails sent.
 */
export interface EmailResults {
  templateId: string;
  sent: number;
  /** Not sent: the address was unsubscribed or bounced before, or sending failed. */
  notSent: number;
  opened: number;
  clicked: number;
  replied: number;
  bounced: number;
  unsubscribed: number;
  /** Percentages of the emails sent, to one decimal place; 0 when none were sent. */
  rates: {
    opened: number;
    clicked: number;
    replied: number;
    bounced: number;
    unsubscribed: number;
  };
  /** Links people clicked, most clicked first, counted once per person. */
  links: { url: string; people: number }[];
  /** The latest people it went to, newest first. */
  recipients: EmailRecipient[];
  firstSentAt: string | null;
  lastSentAt: string | null;
}

export interface EmailRecipient {
  messageId: string;
  contactId: string | null;
  name: string;
  to: string;
  status: 'sending' | 'sent' | 'failed' | 'suppressed';
  sentAt: string | null;
  opened: boolean;
  clicked: boolean;
  replied: boolean;
  bounced: boolean;
  unsubscribed: boolean;
}

const OUTCOMES = {
  opened: 'email.opened',
  clicked: 'email.clicked',
  replied: 'email.replied',
  bounced: 'email.bounced',
  unsubscribed: 'email.unsubscribed',
} as const;
type Outcome = keyof typeof OUTCOMES;
const NAMES = Object.keys(OUTCOMES) as Outcome[];

const RECIPIENTS = 100;

export function emailResults(ctx: Ctx, templateId: string): EmailResults {
  getTemplate(ctx, templateId);
  const totals = ctx.db
    .prepare(
      `SELECT SUM(status = 'sent') AS sent, SUM(status <> 'sent' AND status <> 'sending') AS notSent,
              MIN(sent_at) AS firstSentAt, MAX(sent_at) AS lastSentAt
       FROM messages WHERE template_id = ? AND channel = 'email'`,
    )
    .get(templateId) as {
    sent: number | null;
    notSent: number | null;
    firstSentAt: string | null;
    lastSentAt: string | null;
  };
  const sent = totals.sent ?? 0;

  // Which messages of this email had each outcome.
  const hits = ctx.db
    .prepare(
      `SELECT DISTINCT e.type AS type, m.id AS id
       FROM events e JOIN messages m ON m.id = json_extract(e.properties, '$.messageId')
       WHERE m.template_id = ? AND m.channel = 'email' AND m.status = 'sent'
         AND e.type IN (${NAMES.map(() => '?').join(', ')})`,
    )
    .all(templateId, ...NAMES.map((n) => OUTCOMES[n])) as { type: string; id: string }[];
  const byOutcome = new Map<Outcome, Set<string>>(NAMES.map((n) => [n, new Set<string>()]));
  for (const h of hits) {
    const name = NAMES.find((n) => OUTCOMES[n] === h.type);
    if (name !== undefined) byOutcome.get(name)?.add(h.id);
  }
  const count = (n: Outcome) => byOutcome.get(n)?.size ?? 0;
  const rate = (n: Outcome) => (sent === 0 ? 0 : Math.round((1000 * count(n)) / sent) / 10);

  const links = ctx.db
    .prepare(
      `SELECT json_extract(e.properties, '$.url') AS url, COUNT(DISTINCT e.contact_id) AS people
       FROM events e JOIN messages m ON m.id = json_extract(e.properties, '$.messageId')
       WHERE m.template_id = ? AND e.type = 'email.clicked'
       GROUP BY url ORDER BY people DESC, url LIMIT 20`,
    )
    .all(templateId) as { url: string; people: number }[];

  const rows = ctx.db
    .prepare(
      `SELECT m.id, m.contact_id, m.to_address, m.status, m.sent_at,
              trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')) AS name
       FROM messages m LEFT JOIN contacts c ON c.id = m.contact_id
       WHERE m.template_id = ? AND m.channel = 'email'
       ORDER BY m.created_at DESC, m.id DESC LIMIT ?`,
    )
    .all(templateId, RECIPIENTS) as {
    id: string;
    contact_id: string | null;
    to_address: string;
    status: EmailRecipient['status'];
    sent_at: string | null;
    name: string | null;
  }[];
  const did = (n: Outcome, id: string) => byOutcome.get(n)?.has(id) ?? false;

  return {
    templateId,
    sent,
    notSent: totals.notSent ?? 0,
    opened: count('opened'),
    clicked: count('clicked'),
    replied: count('replied'),
    bounced: count('bounced'),
    unsubscribed: count('unsubscribed'),
    rates: {
      opened: rate('opened'),
      clicked: rate('clicked'),
      replied: rate('replied'),
      bounced: rate('bounced'),
      unsubscribed: rate('unsubscribed'),
    },
    links,
    recipients: rows.map((r) => ({
      messageId: r.id,
      contactId: r.contact_id,
      name: r.name === null || r.name === '' ? r.to_address : r.name,
      to: r.to_address,
      status: r.status,
      sentAt: r.sent_at,
      opened: did('opened', r.id),
      clicked: did('clicked', r.id),
      replied: did('replied', r.id),
      bounced: did('bounced', r.id),
      unsubscribed: did('unsubscribed', r.id),
    })),
    firstSentAt: totals.firstSentAt,
    lastSentAt: totals.lastSentAt,
  };
}
