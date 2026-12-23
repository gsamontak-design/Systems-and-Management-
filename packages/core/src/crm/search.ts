import { z } from 'zod';
import type { Ctx } from './context.js';
import { likePattern, parseInput } from './validation.js';

/**
 * Search everything from one box: people, companies, deals, tickets, tasks and help articles.
 * Exact matches come first, then ones that start with the text, then ones that contain it.
 */
export const SEARCH_KINDS = ['contact', 'company', 'deal', 'ticket', 'task', 'article'] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];

export interface SearchHit {
  id: string;
  title: string;
  /** A second line to tell similar hits apart (email, website, stage, status), or null. */
  detail: string | null;
}

export interface SearchGroup {
  kind: SearchKind;
  hits: SearchHit[];
}

interface Source {
  id: string;
  from: string;
  /** The archived-at column, for records that can be archived. */
  archived: string | null;
  /** What the text is matched against. */
  fields: string[];
  title: string;
  detail: string;
}

const FULL_NAME = "trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, ''))";

const SOURCES: Record<SearchKind, Source> = {
  contact: {
    id: 'c.id',
    from: 'contacts c LEFT JOIN companies co ON co.id = c.company_id',
    archived: 'c.archived_at',
    fields: [
      FULL_NAME,
      'c.first_name',
      'c.last_name',
      'c.email',
      "(SELECT group_concat(e.address, ' ') FROM contact_emails e WHERE e.contact_id = c.id)",
      'c.phone',
      'co.name',
    ],
    title: `coalesce(nullif(${FULL_NAME}, ''), c.email, c.phone)`,
    detail: 'coalesce(c.email, c.phone, co.name)',
  },
  company: {
    id: 'co.id',
    from: 'companies co',
    archived: 'co.archived_at',
    fields: ['co.name', 'co.domain'],
    title: 'co.name',
    detail: 'co.domain',
  },
  deal: {
    id: 'd.id',
    from: 'deals d JOIN pipeline_stages s ON s.id = d.stage_id',
    archived: 'd.archived_at',
    fields: ['d.name'],
    title: 'd.name',
    detail: 's.name',
  },
  ticket: {
    id: 't.id',
    from: 'tickets t',
    archived: null,
    fields: ['t.subject', 'CAST(t.number AS TEXT)', "'#' || t.number"],
    title: "'#' || t.number || ' ' || t.subject",
    detail: 't.status',
  },
  task: {
    id: 'k.id',
    from: 'tasks k',
    archived: null,
    fields: ['k.title'],
    title: 'k.title',
    detail: 'k.status',
  },
  article: {
    id: 'a.id',
    from: 'kb_articles a',
    archived: null,
    fields: ['a.title'],
    title: 'a.title',
    detail: 'a.status',
  },
};

const inputSchema = z
  .object({
    text: z.string().max(200),
    limit: z.number().int().min(1).max(20),
    includeArchived: z.boolean().optional(),
  })
  .strict();

/**
 * Up to `limit` hits of each kind, in the order of SEARCH_KINDS, leaving out kinds with none.
 * Text shorter than 2 characters finds nothing. Archived records are left out unless asked for.
 */
export function searchRecords(
  ctx: Ctx,
  text: string,
  limit = 5,
  options: { includeArchived?: boolean } = {},
): SearchGroup[] {
  const v = parseInput(inputSchema, { text, limit, ...options }, 'search');
  const q = v.text.trim();
  if (q.length < 2) return [];
  const contains = likePattern(q);
  const params = { q, starts: contains.slice(1), contains, limit: v.limit };
  const groups: SearchGroup[] = [];
  for (const kind of SEARCH_KINDS) {
    const s = SOURCES[kind];
    const ranks = s.fields.map(
      (f) =>
        `CASE WHEN lower(${f}) = lower(@q) THEN 0 WHEN ${f} LIKE @starts ESCAPE '\\' THEN 1 ELSE 2 END`,
    );
    const where = [`(${s.fields.map((f) => `${f} LIKE @contains ESCAPE '\\'`).join(' OR ')})`];
    if (s.archived !== null && v.includeArchived !== true) where.push(`${s.archived} IS NULL`);
    const hits = ctx.db
      .prepare(
        `SELECT ${s.id} AS id, ${s.title} AS title, ${s.detail} AS detail,
           ${ranks.length === 1 ? (ranks[0] ?? '') : `min(${ranks.join(', ')})`} AS rank
         FROM ${s.from} WHERE ${where.join(' AND ')}
         ORDER BY rank, lower(title), id LIMIT @limit`,
      )
      .all(params) as (SearchHit & { rank: number })[];
    if (hits.length > 0) {
      groups.push({
        kind,
        hits: hits.map((h) => ({ id: h.id, title: h.title, detail: h.detail })),
      });
    }
  }
  return groups;
}
