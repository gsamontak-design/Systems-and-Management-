import { z } from 'zod';
import { SamError } from '../errors.js';
import { getContact, type Contact } from './contacts.js';
import { timestamp, type Ctx } from './context.js';
import { compileFilter, type Filter } from './filters.js';
import { DEFAULT_PAGE_SIZE, type Page } from './pagination.js';
import { notFound, parseInput } from './validation.js';

/** A saved, named contact filter. Membership is always live: it's recomputed on every read. */
export interface Segment {
  id: string;
  name: string;
  filter: Filter;
  createdAt: string;
  updatedAt: string;
}

interface SegmentRow {
  id: string;
  name: string;
  filter: string;
  created_at: string;
  updated_at: string;
}

const segmentInput = z
  .object({ name: z.string().trim().min(1).max(100), filter: z.unknown() })
  .strict();
const segmentPatch = segmentInput.partial().strict();
export type SegmentInput = z.input<typeof segmentInput>;

function fromRow(r: SegmentRow): Segment {
  return {
    id: r.id,
    name: r.name,
    filter: JSON.parse(r.filter) as Filter,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function assertNameFree(ctx: Ctx, name: string, selfId?: string): void {
  const row = ctx.db.prepare('SELECT id FROM segments WHERE name = ?').get(name) as
    { id: string } | undefined;
  if (row !== undefined && row.id !== selfId) {
    throw new SamError('CONFLICT', `A segment called "${name}" already exists`, {
      details: { existingId: row.id },
    });
  }
}

export function getSegment(ctx: Ctx, id: string): Segment {
  const row = ctx.db.prepare('SELECT * FROM segments WHERE id = ?').get(id) as
    SegmentRow | undefined;
  if (row === undefined) throw notFound('Segment', id);
  return fromRow(row);
}

export function listSegments(ctx: Ctx): Segment[] {
  return (ctx.db.prepare('SELECT * FROM segments ORDER BY name').all() as SegmentRow[]).map(
    fromRow,
  );
}

export function createSegment(ctx: Ctx, input: SegmentInput): Segment {
  const v = parseInput(segmentInput, input, 'segment');
  compileFilter(ctx, v.filter);
  assertNameFree(ctx, v.name);
  const at = timestamp(ctx);
  const row: SegmentRow = {
    id: ctx.newId(),
    name: v.name,
    filter: JSON.stringify(v.filter),
    created_at: at,
    updated_at: at,
  };
  ctx.db
    .prepare(
      'INSERT INTO segments (id, name, filter, created_at, updated_at) VALUES (@id, @name, @filter, @created_at, @updated_at)',
    )
    .run(row);
  return fromRow(row);
}

export function updateSegment(ctx: Ctx, id: string, patch: Partial<SegmentInput>): Segment {
  const v = parseInput(segmentPatch, patch, 'segment update');
  const current = getSegment(ctx, id);
  const name = v.name ?? current.name;
  const filter = 'filter' in v ? v.filter : current.filter;
  compileFilter(ctx, filter);
  assertNameFree(ctx, name, id);
  ctx.db
    .prepare('UPDATE segments SET name = ?, filter = ?, updated_at = ? WHERE id = ?')
    .run(name, JSON.stringify(filter), timestamp(ctx), id);
  return getSegment(ctx, id);
}

export function deleteSegment(ctx: Ctx, id: string): void {
  getSegment(ctx, id);
  ctx.db.prepare('DELETE FROM segments WHERE id = ?').run(id);
}

/** Active (not archived) contacts matching a filter, a page at a time in creation order. */
export function queryContacts(
  ctx: Ctx,
  filter: unknown,
  options: { limit?: number; after?: string } = {},
): Page<Contact> {
  const limit = options.limit ?? DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new SamError('VALIDATION', 'limit must be a whole number from 1 to 500');
  }
  const { sql, params } = compileFilter(ctx, filter);
  const after = options.after === undefined ? '' : 'AND c.id > ?';
  const rows = ctx.db
    .prepare(
      `SELECT c.id FROM contacts c WHERE c.archived_at IS NULL AND ${sql} ${after} ORDER BY c.id LIMIT ?`,
    )
    .all(...params, ...(options.after === undefined ? [] : [options.after]), limit + 1) as {
    id: string;
  }[];
  const hasMore = rows.length > limit;
  const ids = rows.slice(0, limit).map((r) => r.id);
  return {
    items: ids.map((id) => getContact(ctx, id)),
    nextCursor: hasMore ? (ids.at(-1) ?? null) : null,
  };
}

export function countContacts(ctx: Ctx, filter: unknown): number {
  const { sql, params } = compileFilter(ctx, filter);
  const row = ctx.db
    .prepare(`SELECT COUNT(*) AS n FROM contacts c WHERE c.archived_at IS NULL AND ${sql}`)
    .get(...params) as { n: number };
  return row.n;
}

export function segmentMembers(
  ctx: Ctx,
  id: string,
  options: { limit?: number; after?: string } = {},
): Page<Contact> {
  return queryContacts(ctx, getSegment(ctx, id).filter, options);
}

export function segmentSize(ctx: Ctx, id: string): number {
  return countContacts(ctx, getSegment(ctx, id).filter);
}

/** True if this one contact is currently in the segment (used later by workflow triggers). */
export function isInSegment(ctx: Ctx, segmentId: string, contactId: string): boolean {
  const { sql, params } = compileFilter(ctx, getSegment(ctx, segmentId).filter);
  return (
    ctx.db
      .prepare(`SELECT 1 FROM contacts c WHERE c.id = ? AND c.archived_at IS NULL AND ${sql}`)
      .get(contactId, ...params) !== undefined
  );
}
