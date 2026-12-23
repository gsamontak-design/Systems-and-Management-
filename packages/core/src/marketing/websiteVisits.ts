import { SamError, isSamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { identify, recordEvent } from '../events/events.js';
import { getRelayConnection, relayPublicBaseUrl } from '../relay/relay.js';

/**
 * Page visits on the business's own website, from one line of code (relay/src/track.ts).
 * Nothing is kept or sent until the visitor agrees, and never with Do Not Track on. A visitor
 * is only a random number until they say who they are in a form; then their visits show on
 * their timeline.
 */
const VISITOR = /^[A-Za-z0-9_-]{16,64}$/;
/** Keeps website visitors apart from every other kind of anonymous id. */
export const visitorId = (id: string) => `web:${id}`;

/** Ties a visitor's page visits to the person whose form they just sent. */
export function linkVisitor(ctx: Ctx, visitor: string | undefined, contactId: string): void {
  if (visitor === undefined || !VISITOR.test(visitor)) return;
  try {
    identify(ctx, visitorId(visitor), contactId);
  } catch (error) {
    // Someone else used this browser first; their visits stay theirs.
    if (!isSamError(error, 'CONFLICT')) throw error;
  }
}

/** Saves one page visit collected from the relay. */
export function receiveVisit(ctx: Ctx, data: unknown, options: { key: string; at: Date }): void {
  const v = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  const url = typeof v.url === 'string' && URL.canParse(v.url) ? new URL(v.url) : null;
  if (
    typeof v.visitor !== 'string' ||
    !VISITOR.test(v.visitor) ||
    url === null ||
    !/^https?:$/.test(url.protocol)
  ) {
    throw new SamError('VALIDATION', 'Not a page visit');
  }
  recordEvent(ctx, {
    type: 'page.viewed',
    anonymousId: visitorId(v.visitor),
    source: 'tracking',
    occurredAt: options.at.toISOString(),
    properties: {
      // Without what follows "?", which can hold private details.
      url: `${url.origin}${url.pathname}`.slice(0, 500),
      ...(typeof v.title === 'string' && v.title.trim() !== ''
        ? { title: v.title.trim().slice(0, 200) }
        : {}),
    },
    idempotencyKey: `visit:${options.key}`,
  });
}

export interface WebsiteTracking {
  /** Asks the visitor with a small bar of its own. Null until the relay is connected. */
  code: string | null;
  /** For a website that already has a cookie banner, which then says when the visitor agreed. */
  codeOwnBanner: string | null;
  lastVisit: { url: string; at: string } | null;
  /** Visits in the last 7 days. */
  visits: number;
}

/** The code to paste, and whether visits are arriving. */
export function websiteTracking(ctx: Ctx): WebsiteTracking {
  const conn = getRelayConnection(ctx);
  const tag = (extra: string) =>
    conn === null
      ? null
      : `<script src="${relayPublicBaseUrl(conn)}/track.js"${extra} async></script>`;
  const where = `type = 'page.viewed' AND source = 'tracking' AND anonymous_id LIKE 'web:%'`;
  const last = ctx.db
    .prepare(
      `SELECT json_extract(properties, '$.url') AS url, occurred_at AS at FROM events
       WHERE ${where} ORDER BY occurred_at DESC LIMIT 1`,
    )
    .get() as { url: string | null; at: string } | undefined;
  const { n } = ctx.db
    .prepare(`SELECT count(*) AS n FROM events WHERE ${where} AND occurred_at > ?`)
    .get(new Date(ctx.now().getTime() - 7 * 86_400_000).toISOString()) as { n: number };
  return {
    code: tag(''),
    codeOwnBanner: tag(' data-consent="website"'),
    lastVisit: last === undefined ? null : { url: last.url ?? '', at: last.at },
    visits: n,
  };
}
