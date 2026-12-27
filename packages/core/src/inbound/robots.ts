import { createHash } from 'node:crypto';
import type { Ctx } from '../crm/context.js';
import { recordEvent } from '../events/events.js';

/**
 * Opens and clicks made by programs, not people. They are kept in the event log under names
 * of their own (`robot.email_opened`, `robot.email_clicked`), so nothing that reads
 * `email.opened` or `email.clicked` (results, scores, automations) ever counts them.
 *
 *   privacy  Apple Mail's privacy protection loads pictures whether or not anyone looks
 *   scanner  a mail security program or web crawler that says what it is
 *   instant  within seconds of sending, before a person could have read it
 *   burst    three or more different links of one email within seconds
 *
 * This is a best guess: a scanner that waits and looks like a browser still counts as a person.
 */
export const ROBOT_REASONS = ['privacy', 'scanner', 'instant', 'burst'] as const;
export type RobotReason = (typeof ROBOT_REASONS)[number];

const SCANNER =
  /barracuda|mimecast|proofpoint|messagelabs|symantec|trendmicro|forcepoint|urlscan|crawler|spider|headless|python-requests|python-urllib|go-http-client|^curl\/|^wget\/|bot[/;)]/i;

/**
 * What the program asking says about itself. Google's and Yahoo's picture servers are not
 * robots here: they ask when a person opens the email. Twin of relay/src/robots.ts.
 */
export function robotAgent(userAgent: string | null | undefined): 'privacy' | 'scanner' | null {
  const ua = (userAgent ?? '').trim();
  if (ua === 'Mozilla/5.0') return 'privacy';
  return SCANNER.test(ua) ? 'scanner' : null;
}

const SECONDS = 5_000;
const LINKS = 3;

/** Whether this open or click of a message came from a program, and why SAM thinks so. */
export function robotReason(
  ctx: Ctx,
  hit: { kind: 'open' | 'click'; messageId: string; url?: string },
  at: Date,
  agent: string | null | undefined,
): RobotReason | null {
  const said = robotAgent(agent);
  if (said !== null) return said;
  const sent = ctx.db
    .prepare('SELECT coalesce(sent_at, created_at) AS at FROM messages WHERE id = ?')
    .get(hit.messageId) as { at: string } | undefined;
  // Both ways, as the relay's clock may be a little behind this computer's.
  if (sent !== undefined && Math.abs(at.getTime() - Date.parse(sent.at)) < SECONDS) {
    return 'instant';
  }
  if (hit.kind === 'open') return null;
  const urls = new Set(clicksAround(ctx, hit.messageId, at).map((c) => c.url));
  return urls.add(hit.url ?? '').size >= LINKS ? 'burst' : null;
}

interface Click {
  id: string;
  contact_id: string;
  occurred_at: string;
  url: string;
}

function clicksAround(ctx: Ctx, messageId: string, at: Date): Click[] {
  const near = (ms: number) => new Date(at.getTime() + ms).toISOString();
  return ctx.db
    .prepare(
      `SELECT id, contact_id, occurred_at, json_extract(properties, '$.url') AS url FROM events
       WHERE type = 'email.clicked' AND occurred_at BETWEEN ? AND ?
         AND json_extract(properties, '$.messageId') = ? AND contact_id IS NOT NULL`,
    )
    .all(near(-SECONDS), near(SECONDS), messageId) as Click[];
}

/** One hit a minute counts, whatever the length of the link. */
export function hitKey(
  hit: { kind: 'open' | 'click'; contactId: string; messageId: string; url?: string },
  at: Date,
): string {
  const url = hit.url ?? '';
  const link = url.length > 100 ? createHash('sha256').update(url).digest('hex') : url;
  const who = `${hit.kind}:${hit.messageId}:${hit.contactId}`;
  return `${who}${hit.kind === 'click' ? `:${link}` : ''}:${at.toISOString().slice(0, 16)}`;
}

export function recordRobot(
  ctx: Ctx,
  hit: { kind: 'open' | 'click'; contactId: string; messageId: string; url?: string },
  at: Date,
  reason: RobotReason,
): void {
  const record = (contactId: string, url: string | undefined, when: string) =>
    recordEvent(ctx, {
      type: hit.kind === 'open' ? 'robot.email_opened' : 'robot.email_clicked',
      contactId,
      source: 'tracking',
      occurredAt: when,
      properties: { messageId: hit.messageId, ...(url === undefined ? {} : { url }), reason },
      idempotencyKey: `robot:${hitKey({ ...hit, contactId, ...(url === undefined ? {} : { url }) }, new Date(when))}`,
    });
  ctx.db.transaction(() => {
    if (reason === 'burst') {
      // The first links of the burst looked like a person's; they move over too.
      for (const c of clicksAround(ctx, hit.messageId, at)) {
        record(c.contact_id, c.url, c.occurred_at);
        ctx.db.prepare('DELETE FROM events WHERE id = ?').run(c.id);
      }
      ctx.db
        .prepare('DELETE FROM events WHERE idempotency_key = ?')
        .run(`first-clicked:${hit.messageId}`);
    }
    record(hit.contactId, hit.url, at.toISOString());
  })();
}

export interface RobotCounts {
  /** Emails a program opened that no person is known to have opened. */
  opened: number;
  clicked: number;
}

/** For one email: how many of its sends only a program opened or clicked. */
export function robotCounts(ctx: Ctx, templateId: string): RobotCounts {
  const only = (robot: string, person: string) =>
    (
      ctx.db
        .prepare(
          `SELECT count(*) AS n FROM messages m
           WHERE m.template_id = ? AND m.channel = 'email' AND m.status = 'sent'
             AND EXISTS (SELECT 1 FROM events e WHERE e.type = ? AND json_extract(e.properties, '$.messageId') = +m.id)
             AND NOT EXISTS (SELECT 1 FROM events e WHERE e.type = ? AND json_extract(e.properties, '$.messageId') = +m.id)`,
        )
        .get(templateId, robot, person) as { n: number }
    ).n;
  return {
    opened: only('robot.email_opened', 'email.opened'),
    clicked: only('robot.email_clicked', 'email.clicked'),
  };
}
