import { z } from 'zod';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import type { BulkResult } from './bulk.js';
import { timestamp, type Ctx } from './context.js';
import { OBJECT_TABLES } from './customFields.js';
import { HISTORY_RECORDS, logChanges, type HistoryRecord } from './history.js';
import { parseInput } from './validation.js';

/**
 * Labels on contacts, companies and deals (tickets have tags): short words to group records
 * by, such as "VIP". Kept as a list on the record, and changed for one record or many at once.
 */
const MAX_LABELS = 20;

/** SQL that is true when a record has the label given as the next value. */
export const hasLabelSql = (column: string): string =>
  `EXISTS (SELECT 1 FROM json_each(${column}) jl WHERE jl.value = ?)`;

export interface LabelInUse {
  label: string;
  records: number;
}

/** Every label on this kind of record, A to Z, with how many records have it. */
export function listLabels(ctx: Ctx, type: HistoryRecord): LabelInUse[] {
  const table = OBJECT_TABLES[parseInput(z.enum(HISTORY_RECORDS), type, 'kind of record')];
  return ctx.db
    .prepare(
      `SELECT j.value AS label, count(*) AS records FROM ${table} r, json_each(r.labels) j
       WHERE r.archived_at IS NULL GROUP BY j.value ORDER BY lower(j.value), j.value`,
    )
    .all() as LabelInUse[];
}

const label = z.string().trim().min(1).max(50);
const changeSchema = z
  .object({
    type: z.enum(HISTORY_RECORDS),
    ids: z.array(z.string().min(1)).min(1).max(1000),
    add: z.array(label).max(MAX_LABELS).default([]),
    remove: z.array(label).max(MAX_LABELS).default([]),
  })
  .strict()
  .refine((v) => v.add.length + v.remove.length > 0, 'choose at least one label');
export type LabelChange = z.input<typeof changeSchema>;

/** Adds and removes labels on many records. One that can't change is listed with the reason. */
export function changeLabels(ctx: Ctx, input: LabelChange): BulkResult {
  const v = parseInput(changeSchema, input, 'label change');
  const table = OBJECT_TABLES[v.type];
  // "vip" becomes "VIP" when that is how it is already written, so one label stays one label.
  const known = new Map(listLabels(ctx, v.type).map((l) => [l.label.toLowerCase(), l.label]));
  const add = v.add.map((l) => known.get(l.toLowerCase()) ?? l);
  const remove = new Set(v.remove.map((l) => l.toLowerCase()));
  const result: BulkResult = { changed: 0, skipped: [] };
  const get = ctx.db.prepare(`SELECT labels FROM ${table} WHERE id = ?`).pluck();
  const save = ctx.db.prepare(`UPDATE ${table} SET labels = ?, updated_at = ? WHERE id = ?`);
  ctx.db.transaction(() => {
    for (const id of new Set(v.ids)) {
      const raw = get.get(id) as string | undefined;
      if (raw === undefined) {
        result.skipped.push({ id, reason: 'It is no longer here' });
        continue;
      }
      const before = JSON.parse(raw) as string[];
      const byKey = new Map(before.map((l) => [l.toLowerCase(), l]));
      for (const l of add) if (!byKey.has(l.toLowerCase())) byKey.set(l.toLowerCase(), l);
      for (const l of remove) byKey.delete(l);
      const after = [...byKey.values()];
      if (after.length > MAX_LABELS) {
        result.skipped.push({ id, reason: `It would have more than ${String(MAX_LABELS)} labels` });
        continue;
      }
      if (JSON.stringify(after) === raw) continue;
      save.run(JSON.stringify(after), timestamp(ctx), id);
      const changes = logChanges(
        ctx,
        v.type,
        { id, custom: {}, labels: before },
        { id, custom: {}, labels: after },
        ['labels'],
      );
      if (v.type === 'contact') {
        recordEvent(ctx, {
          type: 'contact.updated',
          contactId: id,
          source: 'system',
          properties: { changes },
        });
      }
      result.changed++;
    }
  })();
  return result;
}

/** Puts back an exact list of labels (undoing a change). */
export function setLabels(ctx: Ctx, type: HistoryRecord, id: string, labels: string[]): void {
  const raw = ctx.db
    .prepare(`SELECT labels FROM ${OBJECT_TABLES[type]} WHERE id = ?`)
    .pluck()
    .get(id) as string | undefined;
  if (raw === undefined) throw new SamError('NOT_FOUND', 'The record is no longer here');
  const before = JSON.parse(raw) as string[];
  ctx.db
    .prepare(`UPDATE ${OBJECT_TABLES[type]} SET labels = ?, updated_at = ? WHERE id = ?`)
    .run(JSON.stringify(labels), timestamp(ctx), id);
  logChanges(ctx, type, { id, custom: {}, labels: before }, { id, custom: {}, labels }, ['labels']);
}

/** The labels of two merged records together. */
export const mergedLabels = (p: string[], d: string[]): string => {
  const kept = new Set(p.map((l) => l.toLowerCase()));
  return JSON.stringify(
    [...p, ...d.filter((l) => !kept.has(l.toLowerCase()))].slice(0, MAX_LABELS),
  );
};
