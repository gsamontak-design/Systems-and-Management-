import { z } from 'zod';
import { SamError } from '../errors.js';
import { getContact, type Contact } from './contacts.js';
import { timestamp, type Ctx } from './context.js';
import { compileFilter, type Filter } from './filters.js';
import { DEFAULT_PAGE_SIZE, type Page } from './pagination.js';
import { notFound, parseInput } from './validation.js';

/**
 * A saved, named contact filter. Membership is always live: it's recomputed on every read.
 * A hand-picked list is a segment whose filter is {"inList": "<its own id>"}, so everything
 * that takes a segment works with it; its people are in segment_members.
 */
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
  return insertSegment(ctx, ctx.newId(), v.name, v.filter);
}

function insertSegment(ctx: Ctx, id: string, name: string, filter: unknown): Segment {
  assertNameFree(ctx, name);
  const at = timestamp(ctx);
  const row: SegmentRow = {
    id,
    name,
    filter: JSON.stringify(filter),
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
  if (isHandPicked(current) && 'filter' in v) {
    throw new SamError(
      'VALIDATION',
      `"${current.name}" is hand-picked, so it has no rules to change`,
    );
  }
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
  const segment = getSegment(ctx, id);
  // An email that shows a block only to this list (see BlockCondition in channels/templates.ts).
  const email = ctx.db
    .prepare(
      `SELECT name FROM email_templates
       WHERE instr(body, '%? on=' || @id) > 0 OR instr(body, '%? not=' || @id) > 0 LIMIT 1`,
    )
    .get({ id }) as { name: string } | undefined;
  if (email !== undefined) {
    throw new SamError(
      'CONFLICT',
      `The email "${email.name}" shows a block to this list. Change that first`,
    );
  }
  if (isHandPicked(segment)) {
    // A rule pointing at a list that is gone would break wherever it is used.
    const user = ctx.db
      .prepare(
        `SELECT name FROM segments WHERE id <> @id AND instr(filter, @rule) > 0
         UNION ALL SELECT name FROM score_rules WHERE instr(filter, @rule) > 0
         UNION ALL SELECT w.name FROM workflows w JOIN workflow_versions v
           ON v.workflow_id = w.id AND v.version IN (w.current_version, w.live_version) WHERE instr(v.definition, @rule) > 0
         LIMIT 1`,
      )
      .get({ id, rule: JSON.stringify(segment.filter).slice(1, -1) }) as
      { name: string } | undefined;
    if (user !== undefined) {
      throw new SamError('CONFLICT', `"${user.name}" uses this list. Change that first`);
    }
  }
  ctx.db.prepare('DELETE FROM segments WHERE id = ?').run(id);
}

/** True for a list whose people are picked by hand instead of by rules. */
export function isHandPicked(segment: Pick<Segment, 'id' | 'filter'>): boolean {
  return 'inList' in segment.filter && segment.filter.inList === segment.id;
}

export function createHandPickedList(ctx: Ctx, input: { name: string }): Segment {
  const v = parseInput(segmentInput.pick({ name: true }), input, 'list');
  const id = ctx.newId();
  return insertSegment(ctx, id, v.name, { inList: id });
}

const listChange = z
  .object({ id: z.string().min(1), contactIds: z.array(z.string().min(1)).min(1).max(1000) })
  .strict();

/** The list, or an error when its people come from rules. */
export function handPickedList(ctx: Ctx, id: string): Segment {
  const list = getSegment(ctx, id);
  if (!isHandPicked(list)) {
    throw new SamError('VALIDATION', `"${list.name}" fills itself by its rules, not by hand`);
  }
  return list;
}

function changeList(ctx: Ctx, input: z.input<typeof listChange>, sql: string): { changed: number } {
  const v = parseInput(listChange, input, 'list change');
  handPickedList(ctx, v.id);
  return ctx.db.transaction(() => {
    const at = timestamp(ctx);
    const change = ctx.db.prepare(sql);
    let changed = 0;
    for (const contactId of v.contactIds) {
      getContact(ctx, contactId);
      changed += change.run({ id: v.id, contactId, at }).changes;
    }
    if (changed > 0)
      ctx.db.prepare('UPDATE segments SET updated_at = ? WHERE id = ?').run(at, v.id);
    return { changed };
  })();
}

/** Adds people to a hand-picked list; those already in it stay as they are. */
export function addToList(ctx: Ctx, input: z.input<typeof listChange>): { changed: number } {
  return changeList(
    ctx,
    input,
    'INSERT INTO segment_members (segment_id, contact_id, added_at) VALUES (@id, @contactId, @at) ON CONFLICT DO NOTHING',
  );
}

export function removeFromList(ctx: Ctx, input: z.input<typeof listChange>): { changed: number } {
  return changeList(
    ctx,
    input,
    'DELETE FROM segment_members WHERE segment_id = @id AND contact_id = @contactId',
  );
}

/** The hand-picked lists a contact is in. */
export function contactLists(ctx: Ctx, contactId: string): { id: string; name: string }[] {
  getContact(ctx, contactId);
  return ctx.db
    .prepare(
      `SELECT s.id, s.name FROM segment_members m JOIN segments s ON s.id = m.segment_id
       WHERE m.contact_id = ? ORDER BY s.name`,
    )
    .all(contactId) as { id: string; name: string }[];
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

/** A list's rules as SQL on contacts `c`. */
export function compileList(ctx: Ctx, id: string): ReturnType<typeof compileFilter> {
  return compileFilter(ctx, getSegment(ctx, id).filter);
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
