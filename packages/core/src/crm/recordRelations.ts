import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from './context.js';
import { getObject, getRecord, recordChanged } from './customObjects.js';
import { notFound, parseInput } from './validation.js';

/**
 * Links between the business's own kinds of record: a pet and its vet visits, a property and
 * its keys. A relation is set up once and shows on both kinds of record, each side with its
 * own name. Deleting a record takes only its links with it, never the records at the other end.
 */
export interface Relation {
  id: string;
  /** As seen from the kind of record asked about. */
  label: string;
  otherLabel: string;
  /** The kind of record at the other end. */
  other: { key: string; label: string; plural: string };
  /** Whether one record here can have several of them. */
  many: boolean;
  /** Which way the links run, seen from here. */
  outward: boolean;
}

export interface RelatedRecord {
  id: string;
  name: string;
  archived: boolean;
}

interface Row {
  id: string;
  from_label: string;
  to_label: string;
  many: number;
  from_key: string;
  key: string;
  label: string;
  plural: string;
}

/** The relations of a kind of record, from both sides. */
export function listRelations(ctx: Ctx, objectKey: string): Relation[] {
  const o = getObject(ctx, objectKey);
  const read = (outward: boolean) =>
    (
      ctx.db
        .prepare(
          `SELECT r.*, o.key, o.label, o.plural FROM custom_relations r
           JOIN custom_objects o ON o.id = r.${outward ? 'to' : 'from'}_object_id
           WHERE r.${outward ? 'from' : 'to'}_object_id = ? ORDER BY r.created_at, r.id`,
        )
        .all(o.id) as Row[]
    ).map((r): Relation => ({
      id: r.id,
      label: outward ? r.from_label : r.to_label,
      otherLabel: outward ? r.to_label : r.from_label,
      other: { key: r.key, label: r.label, plural: r.plural },
      many: outward ? r.many === 1 : true,
      outward,
    }));
  return [...read(true), ...read(false)];
}

const labelSchema = z.string().trim().min(1).max(60);
const relationSchema = z
  .object({
    object: z.string().min(1),
    /** The kind of record it links to (it may be the same kind). */
    to: z.string().min(1),
    /** Its name here, such as "Owner’s other pets", and on the other kind of record. */
    label: labelSchema,
    otherLabel: labelSchema,
    many: z.boolean(),
  })
  .strict();

export function addRelation(ctx: Ctx, input: z.input<typeof relationSchema>): Relation[] {
  const v = parseInput(relationSchema, input, 'link between records');
  const from = getObject(ctx, v.object);
  const to = getObject(ctx, v.to);
  const taken = (key: string, label: string) =>
    [
      ...listRelations(ctx, key).map((r) => r.label),
      ...getObject(ctx, key).fields.map((f) => f.label),
    ].some((l) => l.toLowerCase() === label.toLowerCase());
  for (const [o, label] of [
    [from, v.label],
    [to, v.otherLabel],
  ] as const) {
    if (taken(o.key, label)) {
      throw new SamError('CONFLICT', `${o.label} already has something called “${label}”`);
    }
  }
  if (from.id === to.id && v.label.toLowerCase() === v.otherLabel.toLowerCase()) {
    throw new SamError(
      'VALIDATION',
      'Give the two ends different names, so people can tell them apart',
    );
  }
  ctx.db
    .prepare(
      `INSERT INTO custom_relations (id, from_object_id, to_object_id, from_label, to_label, many, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ctx.newId(), from.id, to.id, v.label, v.otherLabel, v.many ? 1 : 0, timestamp(ctx));
  return listRelations(ctx, from.key);
}

/** How many links go when a relation does, to say so before it does. */
export function relationLinks(ctx: Ctx, id: string): number {
  return ctx.db
    .prepare('SELECT count(*) FROM custom_record_links WHERE relation_id = ?')
    .pluck()
    .get(id) as number;
}

/** Removes a relation and its links; the records all stay. `links` is what was agreed to. */
export function deleteRelation(ctx: Ctx, id: string, links: number): void {
  const n = relationLinks(ctx, id);
  if (n !== links) {
    throw new SamError(
      'CONFLICT',
      `There are ${String(n)} links now. Look again before removing it.`,
    );
  }
  if (ctx.db.prepare('DELETE FROM custom_relations WHERE id = ?').run(id).changes === 0) {
    throw notFound('Link between records', id);
  }
}

/** Every relation of one record, with the records linked by it. */
export function relatedRecords(
  ctx: Ctx,
  recordId: string,
): (Relation & { records: RelatedRecord[] })[] {
  const record = getRecord(ctx, recordId);
  return listRelations(ctx, record.object).map((r) => ({
    ...r,
    records: (
      ctx.db
        .prepare(
          `SELECT c.id, c.name, c.archived_at IS NOT NULL AS archived FROM custom_record_links l
           JOIN custom_records c ON c.id = l.${r.outward ? 'to' : 'from'}_id
           WHERE l.relation_id = ? AND l.${r.outward ? 'from' : 'to'}_id = ? ORDER BY c.name, c.id`,
        )
        .all(r.id, recordId) as { id: string; name: string; archived: number }[]
    ).map((x) => ({ ...x, archived: x.archived === 1 })),
  }));
}

const linkSchema = z
  .object({
    recordId: z.string().min(1),
    relationId: z.string().min(1),
    otherId: z.string().min(1),
    /** Which end `recordId` is, for a relation from a kind of record to itself. */
    outward: z.boolean(),
    linked: z.boolean(),
  })
  .strict();

/**
 * Links two records or takes the link off. Where one record links to one other only, the new
 * one takes the place of the old. Automations hear of it as a change of both records.
 */
export function setRecordLink(
  ctx: Ctx,
  input: z.input<typeof linkSchema>,
): ReturnType<typeof relatedRecords> {
  const v = parseInput(linkSchema, input, 'link');
  const record = getRecord(ctx, v.recordId);
  const other = getRecord(ctx, v.otherId);
  const relation = listRelations(ctx, record.object).find(
    (r) => r.id === v.relationId && r.outward === v.outward,
  );
  if (relation === undefined) throw notFound('Link between records', v.relationId);
  if (relation.other.key !== other.object) {
    throw new SamError('VALIDATION', `“${relation.label}” links to ${relation.other.plural}`);
  }
  if (record.id === other.id) {
    throw new SamError('VALIDATION', 'Choose another record: this one can’t be linked to itself');
  }
  const [from, to] = v.outward ? [record, other] : [other, record];
  ctx.db.transaction(() => {
    let changes: number;
    if (v.linked) {
      const single =
        ctx.db
          .prepare('SELECT many FROM custom_relations WHERE id = ?')
          .pluck()
          .get(relation.id) === 0;
      if (single) {
        ctx.db
          .prepare(
            'DELETE FROM custom_record_links WHERE relation_id = ? AND from_id = ? AND to_id <> ?',
          )
          .run(relation.id, from.id, to.id);
      }
      changes = ctx.db
        .prepare('INSERT INTO custom_record_links VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING')
        .run(relation.id, from.id, to.id, timestamp(ctx)).changes;
    } else {
      changes = ctx.db
        .prepare(
          'DELETE FROM custom_record_links WHERE relation_id = ? AND from_id = ? AND to_id = ?',
        )
        .run(relation.id, from.id, to.id).changes;
    }
    if (changes === 0) return;
    const about = (label: string, r: { id: string; name: string }) => ({
      [v.linked ? 'linked' : 'unlinked']: label,
      otherId: r.id,
      otherName: r.name,
    });
    recordChanged(ctx, record.id, about(relation.label, other));
    recordChanged(ctx, other.id, about(relation.otherLabel, record));
  })();
  return relatedRecords(ctx, record.id);
}
