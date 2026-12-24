import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { getEmailPicture } from '../channels/emailPictures.js';
import { getCampaign } from './campaigns.js';
import { clearContentApproval } from './contentApprovals.js';
import { nextScheduledRun } from '../workflows/engine.js';

/**
 * The marketing calendar (like HubSpot's marketing calendar and social planner): social
 * posts planned for a day, emails planned to go out, and automations that run on a
 * schedule, together on one calendar. A post is written (by a person, or drafted by the local
 * AI) and planned, and someone posts it and marks it posted. Only when a person says so does
 * SAM post it itself (see socialPublish.ts); nothing here ever does.
 */
export const SOCIAL_CHANNELS = [
  'facebook',
  'instagram',
  'linkedin',
  'x',
  'tiktok',
  'google',
  'bluesky',
  'mastodon',
] as const;
export type SocialChannel = (typeof SOCIAL_CHANNELS)[number];

export interface SocialPost {
  id: string;
  channel: SocialChannel;
  text: string;
  link: string | null;
  plannedFor: string;
  status: 'planned' | 'posted';
  postedAt: string | null;
  pictureId: string | null;
  pictureAlt: string | null;
  campaignId: string | null;
  /** A person said SAM may post it itself at the planned time. */
  bySam: boolean;
  /** How that went, while it is not posted: 'check' means nobody knows whether it went out. */
  sendState: 'sending' | 'failed' | 'check' | null;
  sendNote: string | null;
  /** Where it can be seen, once SAM posted it. */
  url: string | null;
  /** What the network counted; null where it does not say. */
  likes: number | null;
  comments: number | null;
  shares: number | null;
  reach: number | null;
  countedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string;
  channel: SocialChannel;
  text: string;
  link: string | null;
  planned_for: string;
  status: 'planned' | 'posted';
  posted_at: string | null;
  picture_id: string | null;
  picture_alt: string | null;
  campaign_id: string | null;
  by_sam: 0 | 1;
  send_state: SocialPost['sendState'];
  send_note: string | null;
  remote_url: string | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  reach: number | null;
  counted_at: string | null;
  created_at: string;
  updated_at: string;
}

const fromRow = (r: Row): SocialPost => ({
  id: r.id,
  channel: r.channel,
  text: r.text,
  link: r.link,
  plannedFor: r.planned_for,
  status: r.status,
  postedAt: r.posted_at,
  pictureId: r.picture_id,
  pictureAlt: r.picture_alt,
  campaignId: r.campaign_id,
  bySam: r.by_sam === 1,
  sendState: r.send_state,
  sendNote: r.send_note,
  url: r.remote_url,
  likes: r.likes,
  comments: r.comments,
  shares: r.shares,
  reach: r.reach,
  countedAt: r.counted_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const postInput = z
  .object({
    channel: z.enum(SOCIAL_CHANNELS),
    text: z.string().trim().min(1).max(3000),
    link: z
      .url({ protocol: /^https?$/ })
      .max(2000)
      .nullable()
      .optional(),
    plannedFor: z.iso.datetime({ offset: true }),
    /** A picture from addEmailPicture, and what it shows for people who can't see it. */
    pictureId: z.string().min(1).nullable().optional(),
    pictureAlt: z.string().trim().max(1000).nullable().optional(),
    campaignId: z.string().min(1).nullable().optional(),
  })
  .strict();

/** The picture and campaign as saved, once both are known to be there. */
function extras(ctx: Ctx, v: z.output<typeof postInput>) {
  const pictureId = v.pictureId ?? null;
  return {
    pictureId: pictureId === null ? null : getEmailPicture(ctx, pictureId).id,
    pictureAlt: pictureId === null || v.pictureAlt === '' ? null : (v.pictureAlt ?? null),
    campaignId: v.campaignId == null ? null : getCampaign(ctx, v.campaignId).id,
  };
}

export function getSocialPost(ctx: Ctx, id: string): SocialPost {
  const row = ctx.db.prepare('SELECT * FROM social_posts WHERE id = ?').get(id) as Row | undefined;
  if (row === undefined) throw notFound('Social post', id);
  return fromRow(row);
}

export function createSocialPost(ctx: Ctx, input: z.input<typeof postInput>): SocialPost {
  const v = parseInput(postInput, input, 'social post');
  const id = ctx.newId();
  const now = timestamp(ctx);
  const x = extras(ctx, v);
  ctx.db
    .prepare(
      `INSERT INTO social_posts (id, channel, text, link, planned_for, status, created_at, updated_at,
         picture_id, picture_alt, campaign_id)
       VALUES (?, ?, ?, ?, ?, 'planned', ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      v.channel,
      v.text,
      v.link ?? null,
      new Date(v.plannedFor).toISOString(),
      now,
      now,
      x.pictureId,
      x.pictureAlt,
      x.campaignId,
    );
  return getSocialPost(ctx, id);
}

/**
 * Changes a post. Another text, picture, link or network is another post: the approval it had
 * no longer counts, and a person has to say again that SAM may post it.
 */
export function updateSocialPost(
  ctx: Ctx,
  id: string,
  patch: Partial<z.input<typeof postInput>>,
): SocialPost {
  const current = getSocialPost(ctx, id);
  if (current.sendState === 'sending') {
    throw new SamError('CONFLICT', 'This post is being put up right now. Try again in a minute');
  }
  const v = parseInput(
    postInput,
    {
      channel: current.channel,
      text: current.text,
      ...(current.link === null ? {} : { link: current.link }),
      plannedFor: current.plannedFor,
      pictureId: current.pictureId,
      pictureAlt: current.pictureAlt,
      campaignId: current.campaignId,
      ...patch,
    },
    'social post',
  );
  const x = extras(ctx, v);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE social_posts SET channel = ?, text = ?, link = ?, planned_for = ?, updated_at = ?,
           picture_id = ?, picture_alt = ?, campaign_id = ? WHERE id = ?`,
      )
      .run(
        v.channel,
        v.text,
        v.link ?? null,
        new Date(v.plannedFor).toISOString(),
        timestamp(ctx),
        x.pictureId,
        x.pictureAlt,
        x.campaignId,
        id,
      );
    const same =
      v.channel === current.channel &&
      v.text === current.text &&
      (v.link ?? null) === current.link &&
      x.pictureId === current.pictureId &&
      x.pictureAlt === current.pictureAlt;
    if (!same) {
      ctx.db
        .prepare(
          'UPDATE social_posts SET by_sam = 0, send_state = NULL, send_note = NULL WHERE id = ?',
        )
        .run(id);
      clearContentApproval(ctx, 'post', id);
    }
  })();
  return getSocialPost(ctx, id);
}

/** Marks a post as posted (someone put it up). */
export function markPosted(ctx: Ctx, id: string): SocialPost {
  const post = getSocialPost(ctx, id);
  if (post.status === 'posted') throw new SamError('CONFLICT', 'This post is already posted');
  if (post.sendState === 'sending') {
    throw new SamError('CONFLICT', 'SAM is putting this post up right now');
  }
  ctx.db.transaction(() => {
    const now = timestamp(ctx);
    ctx.db
      .prepare(
        `UPDATE social_posts SET status = 'posted', posted_at = ?, updated_at = ?, send_state = NULL,
           send_note = NULL, picture_token = NULL WHERE id = ?`,
      )
      .run(now, now, id);
    recordEvent(ctx, {
      type: 'social.posted',
      anonymousId: `social:${id}`,
      source: 'system',
      properties: { postId: id, channel: post.channel },
    });
  })();
  return getSocialPost(ctx, id);
}

export function deleteSocialPost(ctx: Ctx, id: string): void {
  getSocialPost(ctx, id);
  ctx.db.prepare('DELETE FROM social_posts WHERE id = ?').run(id);
}

export interface CalendarItem {
  at: string;
  kind: 'post' | 'email' | 'automation';
  title: string;
  /** The SAM page to open it on, e.g. "automations/<id>". */
  open: string | null;
  done: boolean;
  postId?: string;
  /** Set when a person has to look at the post: it was refused, or nobody knows if it went out. */
  problem?: string;
}

const day = 86_400_000;

/** Everything planned between two times (at most about three months), soonest first. */
export function marketingCalendar(ctx: Ctx, from: string, to: string): CalendarItem[] {
  const start = new Date(from);
  const end = new Date(to);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
    throw new SamError('VALIDATION', 'Give a start and an end time, the end after the start');
  }
  if (end.getTime() - start.getTime() > 93 * day) {
    throw new SamError('VALIDATION', 'Show at most three months at a time');
  }
  const a = start.toISOString();
  const b = end.toISOString();
  const items: CalendarItem[] = [];
  const posts = ctx.db
    .prepare(
      'SELECT * FROM social_posts WHERE planned_for >= ? AND planned_for < ? ORDER BY planned_for',
    )
    .all(a, b) as Row[];
  for (const p of posts.map(fromRow)) {
    items.push({
      at: p.plannedFor,
      kind: 'post',
      title: `${p.channel}: ${p.text.split('\n')[0]?.slice(0, 80) ?? ''}`,
      open: `posts/${p.id}`,
      done: p.status === 'posted',
      postId: p.id,
      ...(p.sendState === 'failed' || p.sendState === 'check'
        ? { problem: p.sendNote ?? 'Please check this post' }
        : {}),
    });
  }
  // Emails planned for later: campaigns waiting until their send time to go to the send step.
  const planned = ctx.db
    .prepare(
      `SELECT w.id, w.name, e.wake_at AS at, COUNT(*) AS people
       FROM enrollments e JOIN workflows w ON w.id = e.workflow_id
       WHERE e.status = 'active' AND e.node_id = 'send' AND e.waiting_for IS NULL
         AND e.wake_at > ? AND e.wake_at >= ? AND e.wake_at < ?
       GROUP BY w.id, e.wake_at ORDER BY e.wake_at`,
    )
    .all(ctx.now().toISOString(), a, b) as {
    id: string;
    name: string;
    at: string;
    people: number;
  }[];
  for (const p of planned) {
    items.push({
      at: p.at,
      kind: 'email',
      title: `${p.name.replace(/ \(\d{4}-\d\d-\d\d \d\d:\d\d(, \d+)?\)$/, '')} (${String(p.people)} ${p.people === 1 ? 'person' : 'people'})`,
      open: `automations/${p.id}`,
      done: false,
    });
  }
  // Sent emails, so the calendar shows what already went out too.
  const sent = ctx.db
    .prepare(
      `SELECT t.id, t.name, substr(m.sent_at, 1, 10) AS on_day, MIN(m.sent_at) AS at, COUNT(*) AS people
       FROM messages m JOIN email_templates t ON t.id = m.template_id
       WHERE m.channel = 'email' AND m.status = 'sent' AND t.kind = 'marketing'
         AND m.sent_at >= ? AND m.sent_at < ?
       GROUP BY t.id, on_day ORDER BY at`,
    )
    .all(a, b) as { id: string; name: string; at: string; people: number }[];
  for (const s of sent) {
    items.push({
      at: s.at,
      kind: 'email',
      title: `Sent “${s.name}” to ${String(s.people)} ${s.people === 1 ? 'person' : 'people'}`,
      open: `emails/${s.id}`,
      done: true,
    });
  }
  // The next run of each scheduled automation that is on.
  const scheduled = ctx.db
    .prepare("SELECT id, name FROM workflows WHERE status = 'active'")
    .all() as { id: string; name: string }[];
  for (const w of scheduled) {
    const next = nextScheduledRun(ctx, w.id);
    if (next !== null && next >= a && next < b) {
      items.push({
        at: next,
        kind: 'automation',
        title: w.name,
        open: `automations/${w.id}`,
        done: false,
      });
    }
  }
  return items.sort((x, y) => x.at.localeCompare(y.at));
}
