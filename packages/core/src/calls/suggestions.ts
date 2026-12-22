import { z } from 'zod';
import { addPending, applyAlone, type PendingChange, type PendingStatus } from '../ai/pending.js';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import type { ActionRegistry } from '../workflows/actions.js';
import { getCallNote } from './callNotes.js';
import { describeChange, readDetail, type DetailRecord } from './suggestionTools.js';

/**
 * Changes SAM proposes, each with where it comes from: the call, the email or its own check,
 * and the very sentence. They wait in the same list as every other AI change (Approvals).
 */
export const ORIGINS = ['call', 'email', 'quality', 'progress'] as const;
export type Origin = (typeof ORIGINS)[number];

const BY: Record<Origin, string> = {
  call: 'SAM, from call notes',
  email: 'SAM, from an email',
  quality: 'SAM, checking your data',
  progress: 'SAM, following your deals',
};

export interface SuggestedChange {
  id: string;
  summary: string;
  status: PendingStatus;
  result: string | null;
  origin: Origin;
  /** The sentence it comes from, or why the check proposes it. */
  sentence: string | null;
  noteId: string | null;
  contactId: string | null;
  companyId: string | null;
  dealId: string | null;
  field: string | null;
  /** True when it was saved without asking, because the owner chose that for this detail. */
  alone: boolean;
  createdAt: string;
}

export interface Proposal {
  tool: string;
  args: Record<string, unknown>;
  origin: Origin;
  sentence?: string | null;
  noteId?: string | null;
  eventId?: string | null;
  contactId?: string | null;
  companyId?: string | null;
  dealId?: string | null;
  /** For a change to one detail (or stage): never proposed twice. */
  field?: string;
  value?: string;
}

/** Whose record it is, so that they find it in Approvals even when they see only their own. */
function ownerOf(ctx: Ctx, p: Proposal): string | null {
  if (p.noteId != null) return getCallNote(ctx, p.noteId).createdBy;
  for (const [table, id] of [
    ['deals', p.dealId],
    ['contacts', p.contactId],
    ['companies', p.companyId],
  ] as const) {
    if (id == null) continue;
    return ctx.db.prepare(`SELECT owner_id FROM ${table} WHERE id = ?`).pluck().get(id) as
      string | null;
  }
  /* v8 ignore next -- every proposal is about a note or a record */
  return null;
}

/**
 * The same detail was proposed for this record before, whatever became of it: a no stays a
 * no, and what was put back is not brought back by the next email with the same signature.
 */
function proposedBefore(ctx: Ctx, p: Proposal): boolean {
  if (p.field === undefined) return false;
  return (
    ctx.db
      .prepare(
        `SELECT 1 FROM ai_suggestions s JOIN pending_changes c ON c.id = s.change_id
         WHERE s.field = @field AND s.value IS @value AND s.contact_id IS @contactId
           AND s.company_id IS @companyId AND s.deal_id IS @dealId AND c.status <> 'failed'
           AND (@field <> 'stage' OR c.status = 'waiting' OR s.sentence IS @sentence)`,
      )
      .get({
        field: p.field,
        value: p.value ?? null,
        contactId: p.contactId ?? null,
        companyId: p.companyId ?? null,
        dealId: p.dealId ?? null,
        sentence: p.sentence ?? null,
      }) !== undefined
  );
}

/** Puts a change in the waiting list, or returns null when there is nothing to change. */
export function propose(ctx: Ctx, p: Proposal): PendingChange | null {
  const summary = describeChange(ctx, p.tool, p.args);
  if (summary === null || proposedBefore(ctx, p)) return null;
  return ctx.db.transaction(() => {
    const change = addPending(ctx, {
      tool: p.tool,
      args: p.args,
      summary,
      requestedBy: BY[p.origin],
      userId: ownerOf(ctx, p),
    });
    ctx.db
      .prepare(
        `INSERT INTO ai_suggestions (change_id, origin, note_id, event_id, contact_id, company_id,
           deal_id, field, value, sentence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        change.id,
        p.origin,
        p.noteId ?? null,
        p.eventId ?? null,
        p.contactId ?? null,
        p.companyId ?? null,
        p.dealId ?? null,
        p.field ?? null,
        p.value ?? null,
        p.sentence?.slice(0, 1000) ?? null,
      );
    return change;
  })();
}

/** Proposes a new value for one detail of a contact, company or deal. */
export function proposeDetail(
  ctx: Ctx,
  d: { type: DetailRecord; id: string; field: string; value: string },
  from: Pick<Proposal, 'origin' | 'sentence' | 'noteId' | 'eventId'>,
): PendingChange | null {
  const { now } = readDetail(ctx, d.type, d.id, d.field, d.value);
  return propose(ctx, {
    ...from,
    tool: 'save_detail',
    args: { ...d, was: now },
    field: d.field,
    value: d.value,
    contactId: d.type === 'contact' ? d.id : null,
    companyId: d.type === 'company' ? d.id : null,
    dealId: d.type === 'deal' ? d.id : null,
  });
}

/** Saves a proposed change at once; when that can't be done it keeps waiting for a person. */
export const saveAlone = (ctx: Ctx, registry: ActionRegistry, change: PendingChange | null) =>
  change !== null && applyAlone(ctx, registry, change.id);

const listSchema = z
  .object({
    noteId: z.string().min(1).optional(),
    contactId: z.string().min(1).optional(),
    companyId: z.string().min(1).optional(),
    dealId: z.string().min(1).optional(),
    origin: z.enum(ORIGINS).optional(),
    waiting: z.boolean().optional(),
    limit: z.number().int().min(1).max(1000).default(200),
  })
  .strict();

/** What SAM proposed, oldest first, so a new contact comes before the tasks for them. */
export function listSuggestions(
  ctx: Ctx,
  options: z.input<typeof listSchema> = {},
): { items: SuggestedChange[]; total: number } {
  const v = parseInput(listSchema, options, 'suggestion list');
  const from = `FROM ai_suggestions s JOIN pending_changes c ON c.id = s.change_id
    WHERE (@noteId IS NULL OR s.note_id = @noteId) AND (@contactId IS NULL OR s.contact_id = @contactId)
      AND (@companyId IS NULL OR s.company_id = @companyId) AND (@dealId IS NULL OR s.deal_id = @dealId)
      AND (@origin IS NULL OR s.origin = @origin) AND (@waiting = 0 OR c.status = 'waiting')`;
  const params = {
    noteId: v.noteId ?? null,
    contactId: v.contactId ?? null,
    companyId: v.companyId ?? null,
    dealId: v.dealId ?? null,
    origin: v.origin ?? null,
    waiting: v.waiting === true ? 1 : 0,
  };
  const items = ctx.db
    .prepare(
      `SELECT c.id, c.summary, c.status, c.result, s.origin, s.sentence, s.note_id AS noteId,
         s.contact_id AS contactId, s.company_id AS companyId, s.deal_id AS dealId, s.field,
         c.status = 'applied' AND c.decided_by IS NULL AS alone, c.created_at AS createdAt
       ${from} ORDER BY c.id LIMIT @limit`,
    )
    .all({ ...params, limit: v.limit }) as (Omit<SuggestedChange, 'alone'> & { alone: number })[];
  return {
    items: items.map((i) => ({
      ...i,
      // A change that went through answers with the id of what it made: nothing to read.
      result: i.status === 'failed' ? i.result : null,
      alone: i.alone === 1,
    })),
    total: ctx.db.prepare(`SELECT count(*) ${from}`).pluck().get(params) as number,
  };
}

/** Waiting changes with the sentence each comes from, for the ones that have one. */
export function withSentences<T extends { id: string }>(
  ctx: Ctx,
  changes: T[],
): (T & { sentence?: string; noteId?: string })[] {
  const one = ctx.db.prepare(
    'SELECT sentence, note_id AS noteId FROM ai_suggestions WHERE change_id = ?',
  );
  return changes.map((c) => {
    const s = one.get(c.id) as { sentence: string | null; noteId: string | null } | undefined;
    return {
      ...c,
      ...(s?.sentence == null ? {} : { sentence: s.sentence }),
      ...(s?.noteId == null ? {} : { noteId: s.noteId }),
    };
  });
}

/** Points what still waits at the record another one was merged into. */
export function retargetSuggestions(
  ctx: Ctx,
  column: 'contact_id' | 'company_id',
  from: string,
  to: string,
): void {
  ctx.db
    .prepare(
      `UPDATE pending_changes SET args = replace(args, ?, ?)
       WHERE status = 'waiting' AND id IN (SELECT change_id FROM ai_suggestions WHERE ${column} = ?)`,
    )
    .run(JSON.stringify(from), JSON.stringify(to), from);
}
