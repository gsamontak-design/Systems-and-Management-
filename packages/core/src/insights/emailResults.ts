import type { Ctx } from '../crm/context.js';
import { robotCounts, type RobotCounts } from '../inbound/robots.js';
import { subjectVerdict, type SubjectVerdict } from './subjectTest.js';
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
  /** Left out of the numbers above: emails only a program opened or clicked (see robots.ts). */
  robots: RobotCounts;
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
  /** With an A/B test of subject lines: how each subject did. Empty otherwise. */
  subjects: SubjectResult[];
  /** What the test shows, or null without one. */
  subjectTest: SubjectVerdict | null;
}

export interface SubjectResult {
  subject: string;
  sent: number;
  opened: number;
  /** Percent of the sent ones opened, to one decimal place. */
  openRate: number;
}

export interface EmailRecipient {
  messageId: string;
  contactId: string | null;
  name: string;
  to: string;
  status: 'sending' | 'sent' | 'failed' | 'suppressed';
  /** Why it wasn't sent, in plain words. */
  reason: string | null;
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
      `SELECT m.id, m.contact_id, m.to_address, m.status, m.status_reason, m.sent_at,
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
    status_reason: string | null;
    sent_at: string | null;
    name: string | null;
  }[];
  const did = (n: Outcome, id: string) => byOutcome.get(n)?.has(id) ?? false;

  const subjects = subjectResults(ctx, templateId);
  return {
    templateId,
    sent,
    notSent: totals.notSent ?? 0,
    opened: count('opened'),
    clicked: count('clicked'),
    replied: count('replied'),
    bounced: count('bounced'),
    unsubscribed: count('unsubscribed'),
    robots: robotCounts(ctx, templateId),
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
      reason: r.status_reason,
      sentAt: r.sent_at,
      opened: did('opened', r.id),
      clicked: did('clicked', r.id),
      replied: did('replied', r.id),
      bounced: did('bounced', r.id),
      unsubscribed: did('unsubscribed', r.id),
    })),
    firstSentAt: totals.firstSentAt,
    lastSentAt: totals.lastSentAt,
    subjects,
    subjectTest: subjectVerdict(subjects),
  };
}

/** The enrollment an automation's email came from (its key is "wf:<enrollment>:<step>"). */
const FROM_RUN = `substr(m.idempotency_key, 4, instr(substr(m.idempotency_key, 4), ':') - 1)`;

/**
 * How each subject line of an email did. Only emails sent with a subject line of their own
 * (an A/B test) are split out; with `workflowId`, only that automation's sends count.
 */
export function subjectResults(
  ctx: Ctx,
  templateId: string,
  workflowId?: string,
  /** Leaves out what this step sent (the step sending the winner). */
  exceptStep?: string,
): SubjectResult[] {
  const template = getTemplate(ctx, templateId);
  const scope =
    workflowId === undefined
      ? ''
      : `AND m.idempotency_key LIKE 'wf:%' AND EXISTS (SELECT 1 FROM enrollments en WHERE en.id = ${FROM_RUN} AND en.workflow_id = @workflowId)${exceptStep === undefined ? '' : ` AND m.idempotency_key NOT LIKE '%:' || @exceptStep`}`;
  const rows = ctx.db
    .prepare(
      `SELECT coalesce(m.variant, @subject) AS subject, COUNT(*) AS sent,
              SUM(EXISTS (SELECT 1 FROM events e WHERE e.type = 'email.opened'
                           AND json_extract(e.properties, '$.messageId') = +m.id)) AS opened
       FROM messages m
       WHERE m.template_id = @templateId AND m.channel = 'email' AND m.status = 'sent' ${scope}
       GROUP BY coalesce(m.variant, @subject) ORDER BY MIN(m.created_at)`,
    )
    .all({
      templateId,
      subject: template.subject,
      ...(workflowId === undefined ? {} : { workflowId }),
      ...(exceptStep === undefined ? {} : { exceptStep }),
    }) as {
    subject: string;
    sent: number;
    opened: number;
  }[];
  if (workflowId === undefined && rows.length < 2) return [];
  return rows.map((r) => ({
    subject: r.subject,
    sent: r.sent,
    opened: r.opened,
    openRate: r.sent === 0 ? 0 : Math.round((1000 * r.opened) / r.sent) / 10,
  }));
}

/** The subject line with the best open rate so far in this automation (the first on a tie). */
export function bestSubject(
  ctx: Ctx,
  templateId: string,
  workflowId: string,
  subjects: readonly string[],
  exceptStep?: string,
): string {
  const results = subjectResults(ctx, templateId, workflowId, exceptStep);
  let best = subjects[0] ?? '';
  let bestRate = -1;
  for (const subject of subjects) {
    const r = results.find((x) => x.subject === subject);
    const rate = r === undefined || r.sent === 0 ? 0 : r.opened / r.sent;
    if (rate > bestRate) {
      best = subject;
      bestRate = rate;
    }
  }
  return best;
}
