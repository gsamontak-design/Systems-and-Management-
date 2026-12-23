import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { escapeHtml, renderBody } from '../channels/templates.js';
import {
  clearContentApproval,
  getContentApproval,
  livePageContent,
  marketingApprovalOn,
} from '../marketing/contentApprovals.js';
import { getRelayConnection, relayPublicBaseUrl } from '../relay/relay.js';
import { relayCan } from '../relay/relayCan.js';
import { slugify } from '../service/knowledge.js';
import { getSettings } from '../settings/settings.js';
import { formEmbedHtml, getForm } from './forms.js';
import { formState } from './heldEntries.js';
import { renderRichBlock, RICH_BLOCKS } from './pageBlocks.js';

/**
 * Landing pages: a page made of simple blocks (a heading, some text, a picture, a button,
 * a form...). The app turns the blocks into safe HTML and publishes it on the relay at
 * <relay>/s/<site>/p/<slug>, where it runs no scripts. Visits are counted per campaign.
 */
const httpsUrl = z.url({ protocol: /^https$/ }).max(2000);

export const pageBlock = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('heading'),
      text: z.string().trim().min(1).max(200),
      size: z.enum(['large', 'medium']).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('text'),
      /** Paragraphs; "## " headings, "- " lists, **bold** and [links](https://...). */
      text: z.string().trim().min(1).max(10_000),
    })
    .strict(),
  z
    .object({
      type: z.literal('image'),
      url: httpsUrl,
      alt: z.string().trim().max(300),
    })
    .strict(),
  z
    .object({
      type: z.literal('button'),
      label: z.string().trim().min(1).max(80),
      url: httpsUrl,
    })
    .strict(),
  z
    .object({
      type: z.literal('list'),
      items: z.array(z.string().trim().min(1).max(300)).min(1).max(30),
    })
    .strict(),
  z.object({ type: z.literal('form'), formId: z.string().min(1) }).strict(),
  z
    .object({
      type: z.literal('booking'),
      /** The booking page's address name, e.g. "intro-call". */
      slug: z.string().regex(/^[a-z0-9-]{1,60}$/),
      label: z.string().trim().min(1).max(80).optional(),
    })
    .strict(),
  z.object({ type: z.literal('divider') }).strict(),
  ...RICH_BLOCKS,
]);
export type PageBlock = z.infer<typeof pageBlock>;

const pageSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    /** The page's address name; made from the title if left out. */
    slug: z
      .string()
      .regex(/^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/, 'use lower-case letters, numbers and dashes')
      .optional(),
    /** Shown by search engines and when the link is shared. */
    description: z.string().trim().min(1).max(300).nullable().optional(),
    blocks: z.array(pageBlock).min(1).max(60),
    /** The colour of buttons and links, e.g. "#0f766e". */
    accent: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/, 'use a colour like #0f766e')
      .optional(),
  })
  .strict();
export type LandingPageInput = z.input<typeof pageSchema>;

export interface LandingPage {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  blocks: PageBlock[];
  accent: string;
  published: boolean;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  blocks: string;
  accent: string;
  published: number;
  published_at: string | null;
  created_at: string;
  updated_at: string;
}

const fromRow = (r: Row): LandingPage => ({
  id: r.id,
  slug: r.slug,
  title: r.title,
  description: r.description,
  blocks: JSON.parse(r.blocks) as PageBlock[],
  accent: r.accent,
  published: r.published === 1,
  publishedAt: r.published_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export function getLandingPage(ctx: Ctx, idOrSlug: string): LandingPage {
  const row = ctx.db
    .prepare('SELECT * FROM landing_pages WHERE id = ? OR slug = ?')
    .get(idOrSlug, idOrSlug) as Row | undefined;
  if (row === undefined) throw notFound('Landing page', idOrSlug);
  return fromRow(row);
}

export function listLandingPages(ctx: Ctx, options: { published?: boolean } = {}): LandingPage[] {
  return (
    ctx.db
      .prepare('SELECT * FROM landing_pages WHERE (? IS NULL OR published = ?) ORDER BY title, id')
      .all(
        options.published === undefined ? null : Number(options.published),
        options.published === undefined ? null : Number(options.published),
      ) as Row[]
  ).map(fromRow);
}

/** Forms on the page must exist and be switched on. */
export function checkBlocks(ctx: Ctx, blocks: PageBlock[]): void {
  for (const b of blocks) {
    if (b.type !== 'form') continue;
    const form = getForm(ctx, b.formId);
    if (form.archivedAt !== null) {
      throw new SamError('VALIDATION', `The form "${form.name}" is switched off`);
    }
  }
}

function freeSlug(ctx: Ctx, wanted: string, exceptId: string | null): string {
  const taken = (s: string) =>
    ctx.db
      .prepare('SELECT 1 FROM landing_pages WHERE slug = ? AND id IS NOT ?')
      .get(s, exceptId) !== undefined;
  if (!taken(wanted)) return wanted;
  for (let n = 2; ; n++) {
    const s = `${wanted.slice(0, 75)}-${String(n)}`;
    if (!taken(s)) return s;
  }
}

export function createLandingPage(ctx: Ctx, input: LandingPageInput): LandingPage {
  const v = parseInput(pageSchema, input, 'landing page');
  checkBlocks(ctx, v.blocks);
  if (
    v.slug !== undefined &&
    ctx.db.prepare('SELECT 1 FROM landing_pages WHERE slug = ?').get(v.slug) !== undefined
  ) {
    throw new SamError('CONFLICT', `A page already uses the address "${v.slug}"`);
  }
  const slug = v.slug ?? freeSlug(ctx, slugify(v.title).replace(/^article$/, 'page'), null);
  const id = ctx.newId();
  const now = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO landing_pages (id, slug, title, description, blocks, accent, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      slug,
      v.title,
      v.description ?? null,
      JSON.stringify(v.blocks),
      v.accent ?? '#1d4ed8',
      now,
      now,
    );
  return getLandingPage(ctx, id);
}

export function updateLandingPage(
  ctx: Ctx,
  id: string,
  patch: Partial<LandingPageInput>,
): LandingPage {
  const page = getLandingPage(ctx, id);
  const v = parseInput(
    pageSchema,
    {
      title: page.title,
      slug: page.slug,
      description: page.description,
      blocks: page.blocks,
      accent: page.accent,
      ...patch,
    },
    'landing page',
  );
  checkBlocks(ctx, v.blocks);
  if (v.slug !== page.slug && freeSlug(ctx, v.slug ?? '', page.id) !== v.slug) {
    throw new SamError('CONFLICT', `A page already uses the address "${String(v.slug)}"`);
  }
  ctx.db
    .prepare(
      `UPDATE landing_pages SET slug = ?, title = ?, description = ?, blocks = ?, accent = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      v.slug ?? page.slug,
      v.title,
      v.description ?? null,
      JSON.stringify(v.blocks),
      v.accent ?? page.accent,
      timestamp(ctx),
      page.id,
    );
  const content = (p: Pick<LandingPage, 'title' | 'description' | 'blocks' | 'accent'>) =>
    JSON.stringify([p.title, p.description, p.blocks, p.accent]);
  const saved = getLandingPage(ctx, page.id);
  if (content(saved) !== content(page)) clearContentApproval(ctx, 'page', page.id);
  return saved;
}

export function deleteLandingPage(ctx: Ctx, id: string): void {
  const page = getLandingPage(ctx, id);
  ctx.db.prepare('DELETE FROM landing_pages WHERE id = ?').run(page.id);
}

/** Only published pages are sent to the relay. Publish again with `publishLandingPages`. */
export function setLandingPagePublished(ctx: Ctx, id: string, published: boolean): LandingPage {
  const page = getLandingPage(ctx, id);
  if (
    published &&
    marketingApprovalOn(ctx) &&
    getContentApproval(ctx, 'page', page.id).status !== 'approved'
  ) {
    throw new SamError(
      'CONFLICT',
      `The page “${page.title}” needs an admin's approval before it is published`,
    );
  }
  const now = timestamp(ctx);
  ctx.db
    .prepare(
      'UPDATE landing_pages SET published = ?, published_at = ?, updated_at = ? WHERE id = ?',
    )
    .run(published ? 1 : 0, published ? now : null, now, page.id);
  return getLandingPage(ctx, page.id);
}

/** Where the relay puts the campaign's hidden fields inside each form on the page. */
export const UTM_MARKER = '<!--sam:utm-->';

/**
 * The page's body as safe HTML: every word the business typed is escaped, links must be
 * https, and forms post to the relay with the page's name so sign-ups can be traced back.
 */
export function renderLandingPage(
  ctx: Ctx,
  page: Pick<LandingPage, 'slug' | 'blocks'>,
  publicBaseUrl: string,
  /** Which version of a page test this is, "<test id>:a" or ":b"; its forms say so. */
  variant?: string,
): string {
  const base = publicBaseUrl.replace(/\/+$/, '');
  return page.blocks
    .map((b) => {
      switch (b.type) {
        case 'heading':
          return b.size === 'medium'
            ? `<h2>${escapeHtml(b.text)}</h2>`
            : `<h1>${escapeHtml(b.text)}</h1>`;
        case 'text':
          return `<div class="t">${renderBody(b.text).html}</div>`;
        case 'image':
          return `<p><img src="${escapeHtml(b.url)}" alt="${escapeHtml(b.alt)}" loading="lazy"></p>`;
        case 'button':
          return `<p><a class="b" href="${escapeHtml(b.url)}">${escapeHtml(b.label)}</a></p>`;
        case 'list':
          return `<ul>${b.items.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>`;
        case 'form': {
          const form = getForm(ctx, b.formId);
          const state = formState(ctx, form);
          if (state.closed) return `<div class="f"><p>${escapeHtml(state.message)}</p></div>`;
          const html = formEmbedHtml(form, base, {
            script: false,
            files: relayCan(ctx, 'files'),
          });
          return `<div class="f">${html.replace(
            '</form>',
            `<input type="hidden" name="_page" value="${escapeHtml(page.slug)}">${
              variant === undefined
                ? ''
                : `<input type="hidden" name="_variant" value="${variant}">`
            }${UTM_MARKER}\n</form>`,
          )}</div>`;
        }
        case 'booking':
          return `<p><a class="b" href="${escapeHtml(`${base}/book/${b.slug}`)}">${escapeHtml(b.label ?? 'Book a time')}</a></p>`;
        case 'divider':
          return '<hr>';
        default:
          return renderRichBlock(b);
      }
    })
    .join('\n');
}

export function landingPageUrl(ctx: Ctx, page: Pick<LandingPage, 'slug'>): string | null {
  const conn = getRelayConnection(ctx);
  return conn === null ? null : `${relayPublicBaseUrl(conn)}/p/${page.slug}`;
}

/** Sends every published page to the relay, replacing what was there. */
export async function publishLandingPages(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
): Promise<{ pages: number }> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'The relay is not connected yet');
  const base = relayPublicBaseUrl(conn);
  const pages = listLandingPages(ctx, { published: true }).flatMap((p) => {
    const live = livePageContent(ctx, p.id);
    if (live === null) return [];
    const html = (blocks: unknown, variant?: string) =>
      renderLandingPage(ctx, { slug: p.slug, blocks: blocks as PageBlock[] }, base, variant);
    const { test } = live;
    return [
      {
        slug: p.slug,
        title: live.title,
        description: live.description,
        accent: live.accent,
        html: html(live.blocks, test === null ? undefined : `${test.id}:a`),
        ...(test === null
          ? {}
          : { test: { id: test.id, title: test.title, html: html(test.blocks, `${test.id}:b`) } }),
      },
    ];
  });
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/pages`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessName: getSettings(ctx)?.businessName ?? '', pages }),
  });
  if (!res.ok) {
    const detail = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new SamError(
      'CONFLICT',
      `The relay did not take the pages: ${detail?.error?.message ?? String(res.status)}`,
    );
  }
  return { pages: pages.length };
}

const tag = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase().slice(0, 100) : '');

/** Counts one visit to a page, by day and campaign (from the relay). */
export function recordPageView(
  ctx: Ctx,
  view: {
    slug: unknown;
    source?: unknown;
    medium?: unknown;
    campaign?: unknown;
    /** The page test and the version ("a" or "b") this visitor saw, if one is running. */
    test?: unknown;
    version?: unknown;
  },
  at: Date,
): void {
  if (typeof view.slug !== 'string' || !/^[a-z0-9-]{1,80}$/.test(view.slug)) {
    throw new SamError('VALIDATION', 'Not a page visit');
  }
  ctx.db
    .prepare(
      `INSERT INTO landing_page_views (slug, day, source, medium, campaign, views) VALUES (?, ?, ?, ?, ?, 1)
       ON CONFLICT (slug, day, source, medium, campaign) DO UPDATE SET views = views + 1`,
    )
    .run(
      view.slug,
      at.toISOString().slice(0, 10),
      tag(view.source),
      tag(view.medium),
      tag(view.campaign),
    );
  if (typeof view.test === 'string' && (view.version === 'a' || view.version === 'b')) {
    const column = view.version === 'a' ? 'views_a' : 'views_b';
    ctx.db.prepare(`UPDATE page_tests SET ${column} = ${column} + 1 WHERE id = ?`).run(view.test);
  }
}

export interface PageStats {
  slug: string;
  views: number;
  /** form.submitted events that came from this page. */
  signUps: number;
  /** Sign-ups per visit, 0 to 1. */
  conversion: number;
  bySource: { source: string; views: number }[];
}

/** Visits and sign-ups for a page, over a date range (YYYY-MM-DD, inclusive). */
export function landingPageStats(
  ctx: Ctx,
  idOrSlug: string,
  range: { from?: string; to?: string } = {},
): PageStats {
  const page = getLandingPage(ctx, idOrSlug);
  const from = range.from ?? '0000-01-01';
  const to = range.to ?? '9999-12-31';
  const bySource = ctx.db
    .prepare(
      `SELECT source, sum(views) AS views FROM landing_page_views
       WHERE slug = ? AND day BETWEEN ? AND ? GROUP BY source ORDER BY views DESC, source`,
    )
    .all(page.slug, from, to) as { source: string; views: number }[];
  const views = bySource.reduce((n, s) => n + s.views, 0);
  const signUps = (
    ctx.db
      .prepare(
        `SELECT count(*) AS n FROM events WHERE type = 'form.submitted'
         AND json_extract(properties, '$.page') = ? AND substr(occurred_at, 1, 10) BETWEEN ? AND ?`,
      )
      .get(page.slug, from, to) as { n: number }
  ).n;
  return {
    slug: page.slug,
    views,
    signUps,
    conversion: views === 0 ? 0 : Math.min(1, signUps / views),
    bySource: bySource.map((s) => ({
      source: s.source === '' ? '(direct)' : s.source,
      views: s.views,
    })),
  };
}
