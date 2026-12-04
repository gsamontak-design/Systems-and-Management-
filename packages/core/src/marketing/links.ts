import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';

/**
 * Tracking links (like HubSpot's tracking URL builder and Google's campaign URL builder):
 * a link with utm_ tags, so the visits it brings to the landing pages and the sign-ups
 * that follow can be traced back to the post, email or flyer it was put on.
 */
export const LINK_MEDIUMS = ['social', 'email', 'paid', 'referral', 'print', 'qr', 'sms'] as const;

/** Tags are lower case with dashes, like the relay stores them, so they match. */
export function cleanTag(v: string): string {
  return v
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, 100);
}

const tag = (what: string) =>
  z
    .string()
    .transform(cleanTag)
    .refine((v) => v !== '', `${what} needs a letter or number`);

const linkSchema = z
  .object({
    /** A name to find the link by, e.g. "Spring flyer". Made from the tags if left out. */
    name: z.string().trim().min(1).max(120).optional(),
    url: z.url({ protocol: /^https?$/ }).max(2000),
    /** Where the link is put, e.g. "facebook", "newsletter". */
    source: tag('Source'),
    /** The kind of place, e.g. "social", "email", "print". */
    medium: tag('Medium'),
    /** The campaign it belongs to, e.g. "spring-sale". */
    campaign: tag('Campaign'),
    /** Tells two links in the same place apart, e.g. "top-button". */
    content: z.string().transform(cleanTag).optional(),
  })
  .strict();
export type TrackingLinkInput = z.input<typeof linkSchema>;

/** The address with the utm_ tags added (any utm_ tags already on it are replaced). */
export function buildTrackingUrl(input: TrackingLinkInput): string {
  const v = parseInput(linkSchema, input, 'tracking link');
  return tagged(v);
}

function tagged(v: {
  url: string;
  source: string;
  medium: string;
  campaign: string;
  content?: string | undefined;
}): string {
  const u = new URL(v.url);
  for (const k of [...u.searchParams.keys()]) {
    if (k.toLowerCase().startsWith('utm_')) u.searchParams.delete(k);
  }
  u.searchParams.set('utm_source', v.source);
  u.searchParams.set('utm_medium', v.medium);
  u.searchParams.set('utm_campaign', v.campaign);
  if (v.content !== undefined && v.content !== '') u.searchParams.set('utm_content', v.content);
  return u.toString();
}

export interface TrackingLink {
  id: string;
  name: string;
  url: string;
  source: string;
  medium: string;
  campaign: string;
  content: string | null;
  /** The link to share. */
  link: string;
  /** Visits it brought to the landing pages. */
  visits: number;
  /** Forms filled in by people who came through it. */
  signUps: number;
  createdAt: string;
}

interface Row {
  id: string;
  name: string;
  url: string;
  source: string;
  medium: string;
  campaign: string;
  content: string | null;
  created_at: string;
}

function withResults(ctx: Ctx, r: Row): TrackingLink {
  const visits = (
    ctx.db
      .prepare(
        `SELECT coalesce(sum(views), 0) AS n FROM landing_page_views
         WHERE source = ? AND medium = ? AND campaign = ?`,
      )
      .get(r.source, r.medium, r.campaign) as { n: number }
  ).n;
  const signUps = (
    ctx.db
      .prepare(
        `SELECT count(*) AS n FROM events WHERE type = 'form.submitted'
         AND json_extract(properties, '$.utm.source') = ?
         AND json_extract(properties, '$.utm.medium') = ?
         AND json_extract(properties, '$.utm.campaign') = ?`,
      )
      .get(r.source, r.medium, r.campaign) as { n: number }
  ).n;
  return {
    id: r.id,
    name: r.name,
    url: r.url,
    source: r.source,
    medium: r.medium,
    campaign: r.campaign,
    content: r.content,
    link: tagged({ ...r, content: r.content ?? undefined }),
    visits,
    signUps,
    createdAt: r.created_at,
  };
}

export function listTrackingLinks(ctx: Ctx): TrackingLink[] {
  const rows = ctx.db
    .prepare('SELECT * FROM tracking_links ORDER BY created_at DESC, id DESC LIMIT 500')
    .all() as Row[];
  return rows.map((r) => withResults(ctx, r));
}

export function getTrackingLink(ctx: Ctx, id: string): TrackingLink {
  const row = ctx.db.prepare('SELECT * FROM tracking_links WHERE id = ?').get(id) as
    Row | undefined;
  if (row === undefined) throw notFound('Tracking link', id);
  return withResults(ctx, row);
}

export function createTrackingLink(ctx: Ctx, input: TrackingLinkInput): TrackingLink {
  const v = parseInput(linkSchema, input, 'tracking link');
  const id = ctx.newId();
  const content = v.content === undefined || v.content === '' ? null : v.content;
  ctx.db
    .prepare(
      `INSERT INTO tracking_links (id, name, url, source, medium, campaign, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      v.name ?? `${v.campaign} · ${v.source}`,
      v.url,
      v.source,
      v.medium,
      v.campaign,
      content,
      timestamp(ctx),
    );
  return getTrackingLink(ctx, id);
}

export function deleteTrackingLink(ctx: Ctx, id: string): void {
  const r = ctx.db.prepare('DELETE FROM tracking_links WHERE id = ?').run(id);
  if (r.changes === 0) throw notFound('Tracking link', id);
}
