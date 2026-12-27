import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { businessToday } from '../revenue/documents.js';
import { starsInText } from '../util/starsInText.js';
import type { User } from '../team/users.js';

/**
 * Reviews people left on Google, Facebook, Trustpilot or elsewhere, and the business's
 * answers. A person types or pastes the review (or SAM keeps the email that told about it),
 * a person approves the answer, copies it and puts it up on the review site. SAM never posts
 * there, never writes a review, and asks everyone for one alike (see reviews.ts).
 */
export const REVIEW_SITES = ['google', 'facebook', 'trustpilot', 'other'] as const;
export type ReviewSite = (typeof REVIEW_SITES)[number];

export interface Review {
  id: string;
  site: ReviewSite;
  author: string;
  stars: number | null;
  body: string;
  reviewedOn: string;
  url: string | null;
  /** Taken from an email: a person still has to compare it with the review itself. */
  fromEmail: boolean;
  answer: string | null;
  status: 'new' | 'approved' | 'answered';
  approvedByName: string | null;
  answeredAt: string | null;
  /** On the business's own website (reviewBlock.ts). */
  shown: boolean;
}

interface ReviewRow {
  id: string;
  site: ReviewSite;
  author: string;
  stars: number | null;
  body: string;
  reviewed_on: string;
  url: string | null;
  mail_id: string | null;
  answer: string | null;
  status: Review['status'];
  approved_by_name: string | null;
  answered_at: string | null;
  shown: number;
}

const SELECT = `SELECT r.*, u.name AS approved_by_name FROM reviews r
  LEFT JOIN users u ON u.id = r.approved_by`;

const fromRow = (r: ReviewRow): Review => ({
  ...{ id: r.id, site: r.site, author: r.author, stars: r.stars, body: r.body },
  ...{ reviewedOn: r.reviewed_on, url: r.url, fromEmail: r.mail_id !== null, answer: r.answer },
  ...{
    status: r.status,
    approvedByName: r.approved_by_name,
    answeredAt: r.answered_at,
    shown: r.shown === 1,
  },
});

/** Reviews still to answer first, then the newest. */
export function listReviews(ctx: Ctx): Review[] {
  return (
    ctx.db
      .prepare(
        `${SELECT} ORDER BY r.status = 'answered', r.reviewed_on DESC, r.created_at DESC LIMIT 200`,
      )
      .all() as ReviewRow[]
  ).map(fromRow);
}

export function getReview(ctx: Ctx, id: string): Review {
  const r = ctx.db.prepare(`${SELECT} WHERE r.id = ?`).get(id) as ReviewRow | undefined;
  if (r === undefined) throw notFound('Review', id);
  return fromRow(r);
}

const reviewSchema = z
  .object({
    site: z.enum(REVIEW_SITES),
    author: z.string().trim().min(1, 'who wrote it?').max(200),
    stars: z.number().int().min(1).max(5).nullable(),
    body: z.string().trim().max(5000),
    reviewedOn: z.iso.date(),
    url: z
      .url({ protocol: /^https$/ })
      .max(1000)
      .nullable(),
  })
  .strict();
export type ReviewInput = z.input<typeof reviewSchema>;

/** Adds a review, or corrects one. A changed review needs its answer approved again. */
export function saveReview(ctx: Ctx, input: ReviewInput, id?: string): Review {
  const v = parseInput(reviewSchema, input, 'review');
  if (v.reviewedOn > businessToday(ctx)) {
    throw new SamError('VALIDATION', 'The day of the review is still to come');
  }
  const at = timestamp(ctx);
  if (id !== undefined) {
    getReview(ctx, id);
    ctx.db
      .prepare(
        `UPDATE reviews SET status = CASE WHEN status = 'approved' AND body <> @body THEN 'new' ELSE status END,
           site = @site, author = @author, stars = @stars, body = @body, reviewed_on = @reviewedOn,
           url = @url, mail_id = NULL, updated_at = @at WHERE id = @id`,
      )
      .run({ ...v, at, id });
    return getReview(ctx, id);
  }
  const newId = ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO reviews (site, author, stars, body, reviewed_on, url, updated_at, created_at, id)
       VALUES (@site, @author, @stars, @body, @reviewedOn, @url, @at, @at, @id)`,
    )
    .run({ ...v, at, id: newId });
  return getReview(ctx, newId);
}

export function deleteReview(ctx: Ctx, id: string): void {
  if (ctx.db.prepare('DELETE FROM reviews WHERE id = ?').run(id).changes === 0) {
    throw notFound('Review', id);
  }
}

/** Approves the answer as it is written now. It is public, so a person has to do this. */
export function approveReviewAnswer(ctx: Ctx, user: User, id: string, answer: string): Review {
  if (ctx.actor?.kind !== 'user') {
    throw new SamError('FORBIDDEN', 'A person has to approve what the world can read');
  }
  getReview(ctx, id);
  const text = parseInput(
    z.string().trim().min(1, 'write an answer first').max(4000),
    answer,
    'answer',
  );
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      `UPDATE reviews SET answer = ?, status = 'approved', approved_by = ?, approved_at = ?,
         answered_at = NULL, updated_at = ? WHERE id = ?`,
    )
    .run(text, user.id, at, at, id);
  return getReview(ctx, id);
}

/** A person put the approved answer up on the review site. */
export function markReviewAnswered(ctx: Ctx, id: string): Review {
  if (getReview(ctx, id).status !== 'approved') {
    throw new SamError('CONFLICT', 'Approve the answer first');
  }
  const at = timestamp(ctx);
  ctx.db
    .prepare("UPDATE reviews SET status = 'answered', answered_at = ?, updated_at = ? WHERE id = ?")
    .run(at, at, id);
  return getReview(ctx, id);
}

// ---- Emails that tell about a review ----

const KEY = 'review_emails';

export const keepsReviewEmails = (ctx: Ctx): boolean =>
  ctx.db.prepare('SELECT 1 FROM workspace_meta WHERE key = ?').get(KEY) !== undefined;

export function setKeepReviewEmails(ctx: Ctx, on: boolean): boolean {
  ctx.db
    .prepare(
      on
        ? "INSERT INTO workspace_meta (key, value) VALUES (?, 'on') ON CONFLICT(key) DO NOTHING"
        : 'DELETE FROM workspace_meta WHERE key = ?',
    )
    .run(KEY);
  return on;
}

const SENDERS: [RegExp, ReviewSite][] = [
  [/@(?:[\w-]+\.)*google\.com$/, 'google'],
  [/@(?:[\w-]+\.)*facebookmail\.com$/, 'facebook'],
  [/@(?:[\w-]+\.)*trustpilot\.com$/, 'trustpilot'],
];

/**
 * Keeps an email from a review site that tells about a review, when this is switched on. Its
 * sender can be faked, so its links are never used and a person compares it with the site.
 */
export function noteReviewEmail(
  ctx: Ctx,
  mail: { from: string; subject: string; text: string; messageId?: string | null | undefined },
): boolean {
  const site = SENDERS.find(([from]) => from.test(mail.from))?.[1];
  const id = mail.messageId ?? '';
  if (site === undefined || id === '' || !/\breviews?\b/i.test(mail.subject)) return false;
  const stars = starsInText(`${mail.subject}\n${mail.text}`);
  // "Review your settings" is no review.
  if (stars === null && !/\b(new|left|wrote|posted)\b/i.test(mail.subject)) return false;
  if (!keepsReviewEmails(ctx)) return false;
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO reviews (id, site, author, stars, body, reviewed_on, mail_id, created_at, updated_at)
       VALUES (?, ?, 'Someone', ?, ?, ?, ?, ?, ?) ON CONFLICT(mail_id) DO NOTHING`,
    )
    .run(
      ...[ctx.newId(), site, stars],
      ...[`${mail.subject}\n\n${mail.text}`.trim().slice(0, 5000), businessToday(ctx), id, at, at],
    );
  return true;
}
