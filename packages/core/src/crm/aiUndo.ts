import { z } from 'zod';
import { isSamError, SamError } from '../errors.js';
import { audit } from '../team/audit.js';
import { getCompany, setCompanyArchived, updateCompany } from './companies.js';
import { getContact, setContactArchived, updateContact } from './contacts.js';
import type { Ctx } from './context.js';
import { listCustomFields } from './customFields.js';
import { getDeal, moveDeal, setDealArchived, updateDeal } from './deals.js';
import { fieldReader, type HistoryRecord } from './history.js';
import { setLabels } from './labels.js';
import { notFound, parseInput } from './validation.js';

/**
 * Undoing what the AI changed on contacts, companies and deals, from their field history:
 * one change, or everything in a period. A value is only put back while the AI's change is
 * still the last word on that field; if a person, an automation or an import changed it
 * afterwards, theirs stays and the result says so. Undoing is an ordinary change by the
 * person who asked, so it is in the history too and can itself be seen and changed.
 */
const MAX_CHANGES = 2000;

const instant = z.iso.datetime({ offset: true }).transform((s) => new Date(s).toISOString());
const whichSchema = z.union([
  z.object({ changeId: z.string().min(1) }).strict(),
  z
    .object({ from: instant, to: instant })
    .strict()
    .refine((v) => v.from <= v.to, 'the start must be before the end'),
]);
export type AiChangesWanted = z.input<typeof whichSchema>;

export interface UndoItem {
  recordType: HistoryRecord;
  recordId: string;
  recordName: string;
  /** The field as people read it. */
  label: string;
  /** What it is now, and what it goes back to. */
  now: string | null;
  back: string | null;
  /** Which AI, and who approved it. */
  changedBy: string;
  changedAt: string;
  /** Why the value stays as it is, or null when it is (or will be) put back. */
  kept: string | null;
}

export interface MadeByAi {
  type: HistoryRecord | 'task' | 'ticket';
  id: string;
  name: string;
  madeBy: string;
}

export interface AiUndoPlan {
  items: UndoItem[];
  /** Records the AI made in the period: undoing leaves them. */
  made: MadeByAi[];
  /** True when the period has more changes than can be undone in one go. */
  more: boolean;
}

interface Change {
  id: string;
  record_type: HistoryRecord;
  record_id: string;
  field: string;
  old_value: string | null;
  new_value: string | null;
  changed_by: string;
  changed_by_name: string | null;
  changed_at: string;
}

export interface Step {
  item: UndoItem;
  field: string;
  /** The value to put back. */
  target: unknown;
}

/** SQL for the name to show for a record, by its id. */
export const NAMES: Record<HistoryRecord, string> = {
  contact: `SELECT coalesce(nullif(trim(coalesce(first_name, '') || ' ' || coalesce(last_name, '')), ''),
    email, phone) FROM contacts WHERE id = ?`,
  company: 'SELECT name FROM companies WHERE id = ?',
  deal: 'SELECT name FROM deals WHERE id = ?',
};

export const read: Record<HistoryRecord, (ctx: Ctx, id: string) => object> = {
  contact: getContact,
  company: getCompany,
  deal: getDeal,
};

/** Why a field whose newest change isn't one of those being undone stays as it is. */
function keptFor(ctx: Ctx, last: Change): string {
  switch (last.changed_by) {
    case 'ai':
      return 'The AI changed it again later';
    case 'automation':
      return 'An automation changed it afterwards';
    case 'import':
      return 'An import changed it afterwards';
    case 'system':
      return 'It was changed again afterwards';
    default: {
      const name = ctx.db
        .prepare('SELECT name FROM users WHERE id = ?')
        .pluck()
        .get(last.changed_by) as string | undefined;
      return `${name ?? last.changed_by_name ?? 'Someone'} changed it afterwards`;
    }
  }
}

function plan(ctx: Ctx, input: AiChangesWanted): { steps: Step[]; more: boolean } {
  const v = parseInput(whichSchema, input, 'which AI changes');
  const wanted = (
    'changeId' in v
      ? ctx.db
          .prepare("SELECT * FROM record_changes WHERE id = ? AND changed_by = 'ai'")
          .all(v.changeId)
      : ctx.db
          .prepare(
            `SELECT * FROM record_changes WHERE changed_by = 'ai' AND changed_at BETWEEN ? AND ?
             ORDER BY id DESC LIMIT ?`,
          )
          .all(v.from, v.to, MAX_CHANGES + 1)
  ) as Change[];
  if ('changeId' in v && wanted.length === 0) throw notFound('AI change', v.changeId);
  const chosen = wanted.slice(0, MAX_CHANGES);
  const ids = new Set(chosen.map((c) => c.id));
  const fields = new Map(chosen.map((c) => [`${c.record_type}:${c.record_id}:${c.field}`, c]));
  const moved = new Set(
    chosen.filter((c) => c.field === 'stageId').map((c) => `${c.record_type}:${c.record_id}`),
  );
  const all = ctx.db.prepare(
    'SELECT * FROM record_changes WHERE record_type = ? AND record_id = ? AND field = ? ORDER BY id DESC',
  );
  const steps = [...fields.values()].flatMap((c): Step[] => {
    // A deal's pipeline and reason go back together with its stage.
    if (
      (c.field === 'pipelineId' || c.field === 'reason') &&
      moved.has(`${c.record_type}:${c.record_id}`)
    ) {
      return [];
    }
    const custom = c.field.startsWith('custom.') ? c.field.slice(7) : null;
    const def =
      custom === null
        ? undefined
        : listCustomFields(ctx, c.record_type).find((f) => f.key === custom);
    // A calculated field works itself out from the fields put back.
    if (typeof def?.formula === 'string') return [];
    const name = ctx.db.prepare(NAMES[c.record_type]).pluck().get(c.record_id) as
      string | undefined;
    const { label, show } = fieldReader(ctx, c.record_type, c.record_id);
    const step = (kept: string | null, target: string | null, now: string | null): Step => ({
      field: c.field,
      target: target === null ? null : (JSON.parse(target) as unknown),
      item: {
        recordType: c.record_type,
        recordId: c.record_id,
        recordName: name ?? 'A record that is no longer here',
        label: label(c.field),
        now: show(c.field, now),
        back: show(c.field, target),
        changedBy: c.changed_by_name ?? 'AI',
        changedAt: c.changed_at,
        kept,
      },
    });
    if (name === undefined) return [step('The record is no longer here', c.old_value, null)];
    const record = read[c.record_type](ctx, c.record_id) as Record<string, unknown> & {
      custom: Record<string, unknown>;
    };
    const now = JSON.stringify((custom === null ? record[c.field] : record.custom[custom]) ?? null);
    if (custom !== null && def === undefined) {
      return [step('The field is no longer here', c.old_value, now)];
    }
    if (c.field === 'reason') {
      return [step('Change the reason on the deal itself', c.old_value, now)];
    }
    const rows = all.all(c.record_type, c.record_id, c.field) as Change[];
    // From the newest change back: only an unbroken run of the AI's own changes is undone.
    let target = c.old_value;
    let undone = 0;
    for (const r of rows) {
      if (!ids.has(r.id)) break;
      target = r.old_value;
      undone++;
    }
    const last = rows[0];
    if (undone === 0 && last !== undefined) return [step(keptFor(ctx, last), target, now)];
    if (now === (target ?? 'null')) return [step('It is already back', target, now)];
    if (now !== (last?.new_value ?? 'null')) {
      return [step('It was changed again afterwards', target, now)];
    }
    return [step(null, target, now)];
  });
  return { steps, more: wanted.length > MAX_CHANGES };
}

/** Records the AI made in the period (they stay: archive one from its own page). */
function madeIn(ctx: Ctx, input: AiChangesWanted): MadeByAi[] {
  const v = parseInput(whichSchema, input, 'which AI changes');
  if ('changeId' in v) return [];
  return ctx.db
    .prepare(
      `SELECT * FROM (
         SELECT 'contact' AS type, id, coalesce(nullif(trim(coalesce(first_name, '') || ' ' ||
           coalesce(last_name, '')), ''), email, phone) AS name, made_by_ai AS madeBy, created_at
           FROM contacts
         UNION ALL SELECT 'company', id, name, made_by_ai, created_at FROM companies
         UNION ALL SELECT 'deal', id, name, made_by_ai, created_at FROM deals
         UNION ALL SELECT 'task', id, title, made_by_ai, created_at FROM tasks
         UNION ALL SELECT 'ticket', id, subject, made_by_ai, created_at FROM tickets)
       WHERE madeBy IS NOT NULL AND created_at BETWEEN ? AND ? ORDER BY created_at DESC LIMIT 200`,
    )
    .all(v.from, v.to)
    .map((r) => {
      const { type, id, name, madeBy } = r as MadeByAi;
      return { type, id, name, madeBy };
    });
}

/** What undoing would do, without doing it. */
export function previewAiUndo(ctx: Ctx, input: AiChangesWanted): AiUndoPlan {
  const { steps, more } = plan(ctx, input);
  return { items: steps.map((s) => s.item), made: madeIn(ctx, input), more };
}

/** Puts one value back by an ordinary change. `reason` is a deal's, when its stage goes back. */
export function putBack(ctx: Ctx, { item, field, target }: Step, was?: { reason: unknown }): void {
  const { recordType: type, recordId: id } = item;
  if (field === 'labels') {
    setLabels(ctx, type, id, (target ?? []) as string[]);
    return;
  }
  if (field === 'archivedAt') {
    const set = {
      contact: setContactArchived,
      company: setCompanyArchived,
      deal: setDealArchived,
    }[type];
    set(ctx, id, target !== null);
    return;
  }
  if (field === 'stageId') {
    const reason = (
      was === undefined
        ? ctx.db
            .prepare(
              `SELECT json_extract(old_value, '$') FROM record_changes
               WHERE record_type = 'deal' AND record_id = ? AND field = 'reason' ORDER BY id DESC LIMIT 1`,
            )
            .pluck()
            .get(id)
        : was.reason
    ) as string | null | undefined;
    moveDeal(ctx, id, target as string, reason ?? undefined);
    return;
  }
  const patch = field.startsWith('custom.')
    ? { custom: { [field.slice(7)]: target } }
    : field === 'amountCents'
      ? { amount: target === null ? null : (target as number) / 100 }
      : { [field]: target };
  // The value was in this field before; the update checks it again all the same.
  if (type === 'contact') updateContact(ctx, id, patch);
  else if (type === 'company') updateCompany(ctx, id, patch);
  else updateDeal(ctx, id, patch);
}

/** Puts back what can be put back. One that can't (the reason is given) never stops the rest. */
export function undoAiChanges(ctx: Ctx, input: AiChangesWanted): AiUndoPlan {
  return ctx.db.transaction(() => {
    const { steps, more } = plan(ctx, input);
    for (const step of steps) {
      if (step.item.kept !== null) continue;
      try {
        ctx.db.transaction(() => {
          putBack(ctx, step);
        })();
      } catch (e) {
        if (!isSamError(e)) throw e;
        step.item.kept = e.message;
      }
    }
    const items = steps.map((s) => s.item);
    const undone = items.filter((i) => i.kept === null).length;
    if (undone === 0 && items.length === 1) {
      throw new SamError('CONFLICT', `Nothing was undone. ${items[0]?.kept ?? ''}`);
    }
    audit(ctx, {
      action: 'ai_change.undone',
      summary: `Undid ${String(undone)} AI ${undone === 1 ? 'change' : 'changes'}${items.length > undone ? `, kept ${String(items.length - undone)}` : ''}`,
      details: {
        ...input,
        undone: items
          .filter((i) => i.kept === null)
          .slice(0, 200)
          .map((i) => ({ type: i.recordType, id: i.recordId, field: i.label })),
      },
    });
    return { items, made: madeIn(ctx, input), more };
  })();
}
