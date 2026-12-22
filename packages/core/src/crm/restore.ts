import { z } from 'zod';
import { isSamError, SamError } from '../errors.js';
import { audit } from '../team/audit.js';
import { NAMES, putBack, read, type Step, type UndoItem } from './aiUndo.js';
import type { Ctx } from './context.js';
import { listCustomFields } from './customFields.js';
import { BY, fieldReader, HISTORY_RECORDS } from './history.js';
import { parseInput } from './validation.js';

/**
 * Bringing chosen contacts, companies or deals back to how they were at a past moment, from
 * their field history. Every value goes back by an ordinary change, so the usual checks apply,
 * it is in the history, and it can be undone the same way. Agreeing to marketing and opting
 * out are not part of the field history: nothing here can touch them.
 */
export const MAX_RESTORE = 500;

const wantedSchema = z
  .object({
    type: z.enum(HISTORY_RECORDS),
    /** The moment to go back to. */
    at: z.iso
      .datetime({ offset: true })
      .transform((s) => new Date(s).toISOString())
      .optional(),
    /** Or: to just after this change (what undoing a restore uses). */
    afterChange: z.string().optional(),
    ids: z.array(z.string().min(1)).min(1).max(MAX_RESTORE).optional(),
    /** Every record this changed since: 'import', 'automation', 'ai' or someone's id. */
    changedBy: z.string().min(1).optional(),
    /** Only these values (the keys of the preview's items). */
    only: z.array(z.string()).max(20_000).optional(),
    /** The preview's `seen`: a value changed after it was looked at stays. */
    seen: z.string().optional(),
  })
  .strict()
  .refine((v) => (v.at === undefined) !== (v.afterChange === undefined), 'choose a moment')
  .refine(
    (v) => (v.ids === undefined) !== (v.changedBy === undefined),
    'choose the records, or who changed them',
  );
export type RestoreWanted = z.input<typeof wantedSchema>;

export interface RestoreItem extends UndoItem {
  key: string;
  /** False when it was last changed by someone else than the one asked about. */
  suggested: boolean;
}

export interface RestorePlan {
  items: RestoreItem[];
  /** Records left alone altogether, and why. */
  skipped: { id: string; name: string; why: string }[];
  /** The newest change there was, for `seen` (and for undoing). */
  seen: string;
  /** True when more records match than can go back at once. */
  more: boolean;
}

export interface RestoreResult extends RestorePlan {
  restored: number;
  /** What to ask for to undo this restore. */
  undo: RestoreWanted | null;
}

interface Change {
  id: string;
  field: string;
  old_value: string | null;
  changed_by: string;
  who: string | null;
  changed_at: string;
}

interface Planned extends Step {
  item: RestoreItem;
  reason: unknown;
}

/** Why a field can't go back from the history, or null. */
function notFromHistory(field: string): string | null {
  if (field === 'otherEmails') return 'Change the other addresses on the person’s own page';
  if (field === 'reason') return 'Change the reason on the deal itself';
  if (field === 'place' || field.startsWith('link:')) return 'Change this on the record’s own page';
  return null;
}

function plan(
  ctx: Ctx,
  input: RestoreWanted,
): { steps: Planned[]; result: RestorePlan; wanted: z.output<typeof wantedSchema> } {
  const v = parseInput(wantedSchema, input, 'what to bring back');
  const since = v.at === undefined ? 'r.id > ?' : 'r.changed_at > ?';
  const moment = v.at ?? v.afterChange;
  const found =
    v.ids ??
    (ctx.db
      .prepare(
        `SELECT DISTINCT r.record_id FROM record_changes r
         WHERE r.record_type = ? AND r.changed_by = ? AND ${since} LIMIT ?`,
      )
      .pluck()
      .all(v.type, v.changedBy, moment, MAX_RESTORE + 1) as string[]);
  const changes = ctx.db.prepare(
    `SELECT r.id, r.field, r.old_value, r.changed_by, r.changed_at,
       coalesce(u.name, r.changed_by_name) AS who
     FROM record_changes r LEFT JOIN users u ON u.id = r.changed_by
     WHERE r.record_type = ? AND r.record_id = ? AND ${since} ORDER BY r.id`,
  );
  const mergedSince = ctx.db.prepare(
    `SELECT 1 FROM events WHERE type = ? AND ${v.type}_id = ?
       AND occurred_at > coalesce(?, (SELECT changed_at FROM record_changes WHERE id = ?)) LIMIT 1`,
  );
  const defs = new Map(listCustomFields(ctx, v.type).map((f) => [f.key, f]));
  const only = v.only === undefined ? null : new Set(v.only);
  const steps: Planned[] = [];
  const skipped: RestorePlan['skipped'] = [];
  for (const id of new Set(found.slice(0, MAX_RESTORE))) {
    const name = ctx.db.prepare(NAMES[v.type]).pluck().get(id) as string | null | undefined;
    const skip = (why: string) => {
      skipped.push({ id, name: name ?? 'A record that is no longer here', why });
    };
    if (name === undefined) {
      skip('It was erased or merged into another, so there is nothing to bring back');
      continue;
    }
    const record = read[v.type](ctx, id) as Record<string, unknown> & {
      custom: Record<string, unknown>;
      createdAt: string;
    };
    if (v.at !== undefined && record.createdAt > v.at) {
      skip('It was added after that moment, so it stays as it is');
      continue;
    }
    if (
      mergedSince.get(`${v.type}.merged`, id, v.at ?? null, v.afterChange ?? null) !== undefined
    ) {
      skip('Another record was merged into it since, and the two can’t be told apart again');
      continue;
    }
    const byField = new Map<string, { first: Change; last: Change }>();
    for (const c of changes.all(v.type, id, moment) as Change[]) {
      byField.set(c.field, { first: byField.get(c.field)?.first ?? c, last: c });
    }
    const { label, show } = fieldReader(ctx, v.type, id);
    const back = byField.get('reason')?.first.old_value;
    const reason: unknown = back === undefined ? record.reason : JSON.parse(back ?? 'null');
    for (const [field, { first, last }] of byField) {
      // A deal's pipeline and reason go back with its stage; a calculated field works itself out.
      if ((field === 'pipelineId' || field === 'reason') && byField.has('stageId')) continue;
      const custom = field.startsWith('custom.') ? field.slice(7) : null;
      const def = custom === null ? undefined : defs.get(custom);
      if (typeof def?.formula === 'string') continue;
      const cannot =
        custom !== null && def === undefined
          ? 'The field is no longer here'
          : notFromHistory(field);
      const now = JSON.stringify((custom === null ? record[field] : record.custom[custom]) ?? null);
      const target = first.old_value ?? 'null';
      // An archived date is only ever "yes" or "no" to go back to.
      const same =
        field === 'archivedAt' ? (now === 'null') === (target === 'null') : now === target;
      if (cannot === null && same) continue;
      const key = `${id}:${field}`;
      steps.push({
        field,
        target: JSON.parse(target) as unknown,
        reason,
        item: {
          key,
          recordType: v.type,
          recordId: id,
          recordName: name ?? 'No name',
          label: label(field),
          now: cannot === null ? show(field, now) : null,
          back: show(field, target),
          changedBy: last.who ?? BY[last.changed_by] ?? 'Someone',
          changedAt: last.changed_at,
          suggested: v.changedBy === undefined || last.changed_by === v.changedBy,
          kept:
            cannot ??
            (v.seen !== undefined && last.id > v.seen ? 'It was changed after you looked' : null),
        },
      });
    }
  }
  const seen =
    (ctx.db.prepare('SELECT max(id) FROM record_changes').pluck().get() as string | null) ?? '';
  const chosen = steps.filter((s) => (only === null ? true : only.has(s.item.key)));
  return {
    steps: chosen,
    wanted: v,
    result: {
      items: chosen.map((s) => s.item),
      skipped,
      seen,
      more: found.length > MAX_RESTORE,
    },
  };
}

/** What would go back, field by field, without doing it. */
export function previewRestore(ctx: Ctx, input: RestoreWanted): RestorePlan {
  return plan(ctx, input).result;
}

/** Records come out of the archive first (so they can be changed) and go back into it last. */
const turn = (s: Step) => (s.field !== 'archivedAt' ? 1 : s.target === null ? 0 : 2);

/** Brings back what can be. A value that can't (the reason is given) never stops the rest. */
export function restoreRecords(ctx: Ctx, input: RestoreWanted): RestoreResult {
  return ctx.db.transaction((): RestoreResult => {
    const { steps, result, wanted } = plan(ctx, input);
    const todo = steps.filter(
      (s) => s.item.kept === null && (wanted.only !== undefined || s.item.suggested),
    );
    if (todo.length === 0) {
      throw new SamError('CONFLICT', 'There is nothing to bring back: it is all as it was then');
    }
    let left = [...todo].sort((a, b) => turn(a) - turn(b));
    // One value may need another back first (a name before the only email goes), so again
    // for as long as that helps.
    for (let before = -1; left.length !== before && left.length > 0;) {
      before = left.length;
      left = left.filter((step) => {
        try {
          ctx.db.transaction(() => {
            putBack(ctx, step, { reason: step.reason });
          })();
          step.item.kept = null;
          return false;
        } catch (e) {
          if (!isSamError(e)) throw e;
          step.item.kept = e.message;
          return true;
        }
      });
    }
    for (const s of todo) {
      if (s.item.recordType !== 'deal' || s.field !== 'stageId' || s.item.kept !== null) continue;
      // Won or lost when it really was, not today: money reports count by this date.
      ctx.db
        .prepare(
          `UPDATE deals SET closed_at = coalesce(
             (SELECT max(changed_at) FROM record_changes
              WHERE record_type = 'deal' AND record_id = deals.id AND field = 'stageId'
                AND new_value = ? AND (changed_at <= ? OR id <= ?)), created_at)
           WHERE id = ? AND closed_at IS NOT NULL`,
        )
        .run(
          JSON.stringify(s.target),
          wanted.at ?? null,
          wanted.afterChange ?? null,
          s.item.recordId,
        );
    }
    const items = todo.map((s) => s.item);
    const done = items.filter((i) => i.kept === null);
    const ids = [...new Set(done.map((i) => i.recordId))];
    audit(ctx, {
      action: 'records.restored',
      summary: `Brought ${String(done.length)} ${done.length === 1 ? 'value' : 'values'} on ${String(ids.length)} ${ids.length === 1 ? 'record' : 'records'} back to ${wanted.at === undefined ? 'before a restore' : `how they were on ${wanted.at.slice(0, 10)}`}`,
      details: {
        type: wanted.type,
        ...(wanted.at === undefined ? {} : { at: wanted.at }),
        restored: done.slice(0, 200).map((i) => ({ id: i.recordId, field: i.label })),
      },
    });
    return {
      ...result,
      items,
      restored: done.length,
      undo:
        ids.length === 0
          ? null
          : {
              type: wanted.type,
              ids,
              afterChange: result.seen,
              only: done.map((i) => i.key),
            },
    };
  })();
}
