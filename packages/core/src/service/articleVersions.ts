import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { sha256 } from '../security/secrets.js';
import { guessLanguage, LANGUAGES, type Language } from '../util/languages.js';
import { getArticle, type ArticleMatch } from './knowledge.js';
import { mainWords } from './searchWords.js';

/**
 * One help article in several languages. The article itself is in the team's language; each
 * version remembers the article it was written for, so it is flagged once the article changes.
 */
export interface ArticleVersion {
  articleId: string;
  language: string;
  title: string;
  body: string;
  updatedAt: string;
  /** The article has changed since this version was written. */
  outOfDate: boolean;
}

const LANGUAGE_KEY = 'team_language';

/** The language the team works in and writes its articles in. */
export function teamLanguage(ctx: Ctx): Language {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(LANGUAGE_KEY) as
    { value: string } | undefined;
  return LANGUAGES.find((l) => l === row?.value) ?? 'en';
}

export function saveTeamLanguage(ctx: Ctx, language: string): Language {
  const v = parseInput(z.enum(LANGUAGES), language, 'language');
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(LANGUAGE_KEY, v);
  return v;
}

const versionInput = z
  .object({
    language: z.enum(LANGUAGES),
    title: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(100_000),
  })
  .strict();

const writtenFor = (a: { title: string; body: string }) => sha256(`${a.title}\n${a.body}`);

/** The versions of one article, or of all of them. */
export function articleVersions(ctx: Ctx, articleId?: string): ArticleVersion[] {
  const rows = ctx.db
    .prepare(
      `SELECT v.article_id AS articleId, v.language, v.title, v.body, v.updated_at AS updatedAt,
              v.written_for AS writtenFor, a.title AS nowTitle, a.body AS nowBody
       FROM article_versions v JOIN kb_articles a ON a.id = v.article_id
       WHERE ? IS NULL OR a.id = ? ORDER BY v.article_id, v.language`,
    )
    .all(articleId ?? null, articleId ?? null) as (Omit<ArticleVersion, 'outOfDate'> & {
    writtenFor: string;
    nowTitle: string;
    nowBody: string;
  })[];
  return rows.map(({ writtenFor: was, nowTitle, nowBody, ...v }) => ({
    ...v,
    outOfDate: was !== writtenFor({ title: nowTitle, body: nowBody }),
  }));
}

/** Adds or replaces a version. Saving it says it is right for the article as it is now. */
export function saveArticleVersion(
  ctx: Ctx,
  articleId: string,
  input: z.input<typeof versionInput>,
): ArticleVersion[] {
  const v = parseInput(versionInput, input, 'translation');
  const a = getArticle(ctx, articleId);
  if (v.language === teamLanguage(ctx)) {
    throw new SamError('VALIDATION', 'The article itself is already in this language');
  }
  ctx.db
    .prepare(
      `INSERT INTO article_versions (article_id, language, title, body, written_for, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(article_id, language) DO UPDATE SET title = excluded.title,
         body = excluded.body, written_for = excluded.written_for, updated_at = excluded.updated_at`,
    )
    .run(a.id, v.language, v.title, v.body, writtenFor(a), timestamp(ctx));
  return articleVersions(ctx, a.id);
}

export function deleteArticleVersion(ctx: Ctx, articleId: string, language: string): void {
  const gone = ctx.db
    .prepare('DELETE FROM article_versions WHERE article_id = ? AND language = ?')
    .run(articleId, language);
  if (gone.changes === 0) throw notFound('Translation', language);
}

/** The same articles in the reader's language, where they have a version in it. */
export function inLanguage(ctx: Ctx, matches: ArticleMatch[], language: string): ArticleMatch[] {
  return matches.map((m) => {
    const v = articleVersions(ctx, m.article.id).find((x) => x.language === language);
    return v === undefined
      ? m
      : { ...m, version: { language: v.language, title: v.title, body: v.body } };
  });
}

/** Published articles whose version in the text's own language shares its words, best first. */
export function searchArticleVersions(ctx: Ctx, text: string, limit: number): ArticleMatch[] {
  const language = guessLanguage(text);
  // Without word lists for other languages, longer words carry the meaning; endings are cut.
  const words = mainWords(text)
    .filter((w) => w.length > 3 || /[^\p{Script=Latin}]/u.test(w))
    .map((w) => w.slice(0, 6));
  if (words.length === 0) return [];
  return articleVersions(ctx)
    .filter((v) => v.language === language)
    .map((v) => {
      const title = v.title.toLowerCase();
      const body = v.body.toLowerCase();
      const n = words.reduce(
        (sum, w) => sum + (title.includes(w) ? 3 : 0) + (body.includes(w) ? 1 : 0),
        0,
      );
      return { v, n, article: getArticle(ctx, v.articleId) };
    })
    .filter((x) => x.n > 0 && x.article.status === 'published')
    .sort((a, b) => b.n - a.n)
    .slice(0, limit)
    .map(({ v, article }) => ({
      article,
      snippet: v.body.slice(0, 120),
      version: { language: v.language, title: v.title, body: v.body },
    }));
}
