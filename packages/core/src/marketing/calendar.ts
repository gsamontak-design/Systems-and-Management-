import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { nextScheduledRun } from '../workflows/engine.js';

/**
 * The marketing calendar (like HubSpot's marketing calendar and social planner): social
 * posts planned for a day, emails planned to go out, and automations that run on a
 * schedule, together on one calendar. SAM never posts to social networks itself: the post
 * is written (by a person, or drafted by the local AI) and planned, and someone posts it
 * and marks it posted.
 */
export const SOCIAL_CHANNELS = [
  'facebook',
  'instagram',
  'linkedin',
  'x',
  'tiktok',
  'google',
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
      .optional(),
    plannedFor: z.iso.datetime({ offset: true }),
  })
  .strict();

export function getSocialPost(ctx: Ctx, id: string): SocialPost {
  const row = ctx.db.prepare('SELECT * FROM social_posts WHERE id = ?').get(id) as Row | undefined;
  if (row === undefined) throw notFound('Social post', id);
  return fromRow(row);
}

export function createSocialPost(ctx: Ctx, input: z.input<typeof postInput>): SocialPost {
  const v = parseInput(postInput, input, 'social post');
  const id = ctx.newId();
  const now = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO social_posts (id, channel, text, link, planned_for, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'planned', ?, ?)`,
    )
    .run(id, v.channel, v.text, v.link ?? null, new Date(v.plannedFor).toISOString(), now, now);
  return getSocialPost(ctx, id);
}

export function updateSocialPost(
  ctx: Ctx,
  id: string,
  patch: Partial<z.input<typeof postInput>>,
): SocialPost {
  const current = getSocialPost(ctx, id);
  const v = parseInput(
    postInput,
    {
      channel: current.channel,
      text: current.text,
      ...(current.link === null ? {} : { link: current.link }),
      plannedFor: current.plannedFor,
      ...patch,
    },
    'social post',
  );
  ctx.db
    .prepare(
      'UPDATE social_posts SET channel = ?, text = ?, link = ?, planned_for = ?, updated_at = ? WHERE id = ?',
    )
    .run(
      v.channel,
      v.text,
      v.link ?? null,
      new Date(v.plannedFor).toISOString(),
      timestamp(ctx),
      id,
    );
  return getSocialPost(ctx, id);
}

/** Marks a post as posted (someone put it up). */
export function markPosted(ctx: Ctx, id: string): SocialPost {
  const post = getSocialPost(ctx, id);
  if (post.status === 'posted') throw new SamError('CONFLICT', 'This post is already posted');
  ctx.db.transaction(() => {
    const now = timestamp(ctx);
    ctx.db
      .prepare(
        "UPDATE social_posts SET status = 'posted', posted_at = ?, updated_at = ? WHERE id = ?",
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
      open: null,
      done: p.status === 'posted',
      postId: p.id,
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
