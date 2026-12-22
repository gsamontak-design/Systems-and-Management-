import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { renderBody } from '../channels/templates.js';
import { getRelayConnection, relayPublicBaseUrl } from '../relay/relay.js';
import { getSettings } from '../settings/settings.js';
import { articleVersions, teamLanguage } from './articleVersions.js';
import { sameMeaning, searchesFor } from './searchWords.js';

/**
 * The knowledge base: help articles customers can read on the business's help centre (on
 * the relay), that the team and the local AI can search to answer tickets and chats.
 * Articles are written in the same simple format as emails: blank lines between
 * paragraphs, "## " headings, "- " and "1. " lists, **bold** and [links](https://...).
 */
export interface Article {
  id: string;
  slug: string;
  title: string;
  body: string;
  category: string | null;
  tags: string[];
  status: 'draft' | 'published';
  helpfulYes: number;
  helpfulNo: number;
  views: number;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
}

interface ArticleRow {
  id: string;
  slug: string;
  title: string;
  body: string;
  category: string | null;
  tags: string;
  status: Article['status'];
  helpful_yes: number;
  helpful_no: number;
  views: number;
  created_at: string;
  updated_at: string;
  published_at: string | null;
}

const fromRow = (r: ArticleRow): Article => ({
  id: r.id,
  slug: r.slug,
  title: r.title,
  body: r.body,
  category: r.category,
  tags: JSON.parse(r.tags) as string[],
  status: r.status,
  helpfulYes: r.helpful_yes,
  helpfulNo: r.helpful_no,
  views: r.views,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  publishedAt: r.published_at,
});

const slugSchema = z
  .string()
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'use lower-case letters, numbers and dashes')
  .max(100);
const articleSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(100_000),
    slug: slugSchema.optional(),
    category: z.string().trim().min(1).max(100).nullable().optional(),
    tags: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
  })
  .strict();
export type ArticleInput = z.input<typeof articleSchema>;

/** "How do I get a refund?" becomes "how-do-i-get-a-refund". */
export function slugify(title: string): string {
  const s = title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/, '');
  return s === '' ? 'article' : s;
}

function uniqueSlug(ctx: Ctx, base: string, selfId: string | null): string {
  for (let n = 1; n < 1000; n++) {
    const slug = n === 1 ? base : `${base}-${String(n)}`;
    const row = ctx.db.prepare('SELECT id FROM kb_articles WHERE slug = ?').get(slug) as
      { id: string } | undefined;
    if (row === undefined || row.id === selfId) return slug;
  }
  /* v8 ignore next -- a thousand articles with the same title */
  throw new SamError('CONFLICT', 'Too many articles with this title');
}

export function getArticle(ctx: Ctx, idOrSlug: string): Article {
  const row = ctx.db
    .prepare('SELECT * FROM kb_articles WHERE id = ? OR slug = ?')
    .get(idOrSlug, idOrSlug) as ArticleRow | undefined;
  if (row === undefined) throw notFound('Article', idOrSlug);
  return fromRow(row);
}

export function createArticle(ctx: Ctx, input: ArticleInput): Article {
  const v = parseInput(articleSchema, input, 'article');
  if (
    v.slug !== undefined &&
    ctx.db.prepare('SELECT 1 FROM kb_articles WHERE slug = ?').get(v.slug)
  ) {
    throw new SamError('CONFLICT', `An article already uses the address "${v.slug}"`);
  }
  const id = ctx.newId();
  const now = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO kb_articles (id, slug, title, body, category, tags, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
    )
    .run(
      id,
      v.slug ?? uniqueSlug(ctx, slugify(v.title), null),
      v.title,
      v.body,
      v.category ?? null,
      JSON.stringify(v.tags ?? []),
      now,
      now,
    );
  return getArticle(ctx, id);
}

export function updateArticle(ctx: Ctx, id: string, patch: Partial<ArticleInput>): Article {
  const v = parseInput(articleSchema.partial(), patch, 'article change');
  const a = getArticle(ctx, id);
  if (
    v.slug !== undefined &&
    v.slug !== a.slug &&
    ctx.db.prepare('SELECT 1 FROM kb_articles WHERE slug = ?').get(v.slug)
  ) {
    throw new SamError('CONFLICT', `An article already uses the address "${v.slug}"`);
  }
  ctx.db
    .prepare(
      'UPDATE kb_articles SET title = ?, body = ?, slug = ?, category = ?, tags = ?, updated_at = ? WHERE id = ?',
    )
    .run(
      v.title ?? a.title,
      v.body ?? a.body,
      v.slug ?? a.slug,
      v.category === undefined ? a.category : v.category,
      JSON.stringify(v.tags ?? a.tags),
      timestamp(ctx),
      a.id,
    );
  return getArticle(ctx, a.id);
}

export function setArticlePublished(ctx: Ctx, id: string, published: boolean): Article {
  const a = getArticle(ctx, id);
  ctx.db
    .prepare(
      `UPDATE kb_articles SET status = ?, published_at = CASE WHEN ? THEN coalesce(published_at, ?) ELSE NULL END,
         updated_at = ? WHERE id = ?`,
    )
    .run(
      published ? 'published' : 'draft',
      published ? 1 : 0,
      timestamp(ctx),
      timestamp(ctx),
      a.id,
    );
  return getArticle(ctx, a.id);
}

export function deleteArticle(ctx: Ctx, id: string): void {
  const a = getArticle(ctx, id);
  ctx.db.prepare('DELETE FROM kb_articles WHERE id = ?').run(a.id);
}

export function listArticles(
  ctx: Ctx,
  options: { status?: Article['status']; category?: string } = {},
): Article[] {
  return (
    ctx.db
      .prepare(
        `SELECT * FROM kb_articles WHERE (? IS NULL OR status = ?) AND (? IS NULL OR category = ?)
         ORDER BY coalesce(category, ''), title`,
      )
      .all(
        options.status ?? null,
        options.status ?? null,
        options.category ?? null,
        options.category ?? null,
      ) as ArticleRow[]
  ).map(fromRow);
}

export interface ArticleMatch {
  article: Article;
  /** A short piece of the article around the words searched for, as plain text. */
  snippet: string;
  /** The article in the language asked for, when it has one (see articleVersions.ts). */
  version?: { language: string; title: string; body: string };
}

/**
 * Looks for all the words first, then for what means the same, then for any of them, so a long
 * or mistyped question still finds something. `index` holds the words that can be found.
 */
export function searchWords<T>(
  ctx: Ctx,
  text: string,
  index: 'kb_words' | 'knowledge_words',
  run: (query: string) => T[],
): T[] {
  const known = () =>
    (ctx.db.prepare(`SELECT term FROM ${index}`).all() as { term: string }[]).map((r) => r.term);
  for (const query of searchesFor(text, known)) {
    const rows = run(query);
    if (rows.length > 0) return rows;
  }
  return [];
}

/** Finds articles by meaning of the words (stemmed, best match first). */
export function searchArticles(
  ctx: Ctx,
  text: string,
  options: { publishedOnly?: boolean; limit?: number } = {},
): ArticleMatch[] {
  const limit = Math.min(Math.max(options.limit ?? 10, 1), 50);
  return searchWords(
    ctx,
    text,
    'kb_words',
    (q) =>
      ctx.db
        .prepare(
          `SELECT a.*, snippet(kb_fts, 1, '', '', '...', 16) AS snip
         FROM kb_fts JOIN kb_articles a ON a.rowid = kb_fts.rowid
         WHERE kb_fts MATCH ? AND (? = 0 OR a.status = 'published')
         ORDER BY bm25(kb_fts, 5.0, 1.0) LIMIT ?`,
        )
        .all(q, options.publishedOnly === true ? 1 : 0, limit) as (ArticleRow & { snip: string })[],
  ).map((r) => ({ article: fromRow(r), snippet: r.snip }));
}

/** Records a "Was this helpful?" answer or a view from the help centre. */
export function recordArticleFeedback(
  ctx: Ctx,
  slug: string,
  input: { helpful?: boolean; views?: number },
): void {
  ctx.db
    .prepare(
      `UPDATE kb_articles SET helpful_yes = helpful_yes + ?, helpful_no = helpful_no + ?, views = views + ?
       WHERE slug = ?`,
    )
    .run(
      input.helpful === true ? 1 : 0,
      input.helpful === false ? 1 : 0,
      Math.max(0, Math.floor(input.views ?? 0)),
      slug,
    );
}

/** The article's body as safe HTML (everything escaped except SAM's own tags). */
export function articleHtml(article: Article): string {
  return renderBody(article.body).html;
}

/**
 * Sends every published article to the relay, which shows them as the business's help
 * centre at <relay>/s/<site>/help. Drafts never leave this computer.
 */
export async function publishHelpCentre(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
): Promise<{ articles: number }> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'The relay is not connected yet');
  const versions = articleVersions(ctx);
  const articles = listArticles(ctx, { status: 'published' }).map((a) => ({
    slug: a.slug,
    title: a.title,
    category: a.category,
    html: articleHtml(a),
    // With other words for the same things, so the search on the help centre finds them too.
    text: `${renderBody(a.body).text.slice(0, 20_000)}\n${sameMeaning(`${a.title} ${a.body}`).join(' ')}`,
    updatedAt: a.updatedAt,
    versions: versions
      .filter((v) => v.articleId === a.id)
      .map((v) => ({
        language: v.language,
        title: v.title,
        html: renderBody(v.body).html,
        text: renderBody(v.body).text.slice(0, 20_000),
        old: v.outOfDate,
      })),
  }));
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/help`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: `${getSettings(ctx)?.businessName ?? 'Help'} help centre`,
      language: teamLanguage(ctx),
      articles,
    }),
  });
  if (!res.ok) {
    const detail = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new SamError(
      'CONFLICT',
      `The relay did not take the help centre: ${detail?.error?.message ?? String(res.status)}`,
    );
  }
  return { articles: articles.length };
}

/** Plain words for a list of matches, e.g. to suggest articles in a chat reply. */
export function articleLinks(ctx: Ctx, matches: ArticleMatch[]): string {
  const conn = getRelayConnection(ctx);
  return matches
    .map((m) =>
      conn === null
        ? m.article.title
        : `${m.article.title}: ${relayPublicBaseUrl(conn)}/help/${m.article.slug}`,
    )
    .join('\n');
}
