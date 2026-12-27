import type { Ctx } from '../crm/context.js';
import { notFound } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { getRelayConnection, relayPublicBaseUrl } from '../relay/relay.js';
import { relayCan } from '../relay/relayCan.js';
import type { ReviewSite } from './reviewAnswers.js';

/**
 * Reviews on the business's own website: a person picks which ones, and one script tag from the
 * relay (relay/src/reviewBlock.ts) shows them. Only real reviews can be picked: what a review
 * says is never changed here, and each one links to where it stands.
 */
export interface ShownReview {
  id: string;
  site: ReviewSite;
  author: string;
  stars: number | null;
  body: string;
  reviewedOn: string;
  url: string | null;
}
const MOST = 30;

export const shownReviews = (ctx: Ctx): ShownReview[] =>
  ctx.db
    .prepare(
      `SELECT id, site, author, stars, body, reviewed_on AS reviewedOn, url FROM reviews
       WHERE shown = 1 ORDER BY reviewed_on DESC, id DESC`,
    )
    .all() as ShownReview[];

export function showReview(ctx: Ctx, id: string, on: boolean): ShownReview[] {
  const row = ctx.db.prepare('SELECT mail_id FROM reviews WHERE id = ?').get(id) as
    { mail_id: string | null } | undefined;
  if (row === undefined) throw notFound('Review', id);
  if (on && row.mail_id !== null) {
    throw new SamError('CONFLICT', 'First compare this review with the real one, and correct it');
  }
  if (on && shownReviews(ctx).length >= MOST) {
    throw new SamError('CONFLICT', `The website shows ${String(MOST)} reviews at most`);
  }
  ctx.db.prepare('UPDATE reviews SET shown = ? WHERE id = ?').run(on ? 1 : 0, id);
  return shownReviews(ctx);
}

export function reviewSnippet(ctx: Ctx): string | null {
  const conn = getRelayConnection(ctx);
  return conn === null
    ? null
    : `<script src="${relayPublicBaseUrl(conn)}/reviews.js" async></script>`;
}

export async function publishReviews(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
): Promise<{ reviews: number }> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'The relay is not connected yet');
  // An older relay doesn't know them yet: the screen says so.
  if (!relayCan(ctx, 'reviews')) return { reviews: 0 };
  const reviews = shownReviews(ctx).map(({ id: _own, ...r }) => ({
    ...r,
    body: r.body.slice(0, 1000),
  }));
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/reviews`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ reviews }),
  });
  if (!res.ok) {
    throw new SamError('CONFLICT', `The relay did not take the reviews: ${String(res.status)}`);
  }
  return { reviews: reviews.length };
}
