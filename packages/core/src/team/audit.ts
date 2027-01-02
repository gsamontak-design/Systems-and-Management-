import { z } from 'zod';
import type { ActorKind, Ctx } from '../crm/context.js';
import { addReceipt, namedIn } from '../ai/receiptLog.js';
import { parseInput } from '../crm/validation.js';
import type { Page } from '../crm/pagination.js';

/**
 * The activity log: who did what, and when. It can only grow (the database refuses to
 * change or delete entries), so it can be trusted after the fact.
 */
export interface AuditEntry {
  id: string;
  at: string;
  actorKind: ActorKind;
  actorId: string | null;
  actorName: string | null;
  action: string;
  objectType: string | null;
  objectId: string | null;
  summary: string;
  details: Record<string, unknown>;
}

interface AuditRow {
  id: string;
  at: string;
  actor_kind: ActorKind;
  actor_id: string | null;
  actor_name: string | null;
  action: string;
  object_type: string | null;
  object_id: string | null;
  summary: string;
  details: string;
}

function fromRow(r: AuditRow): AuditEntry {
  return {
    id: r.id,
    at: r.at,
    actorKind: r.actor_kind,
    actorId: r.actor_id,
    actorName: r.actor_name,
    action: r.action,
    objectType: r.object_type,
    objectId: r.object_id,
    summary: r.summary,
    details: JSON.parse(r.details) as Record<string, unknown>,
  };
}

export interface AuditInput {
  /** What happened, as object.verb, e.g. "user.created" or "assistant.change_applied". */
  action: string;
  objectType?: string;
  objectId?: string;
  /** One plain sentence. */
  summary: string;
  details?: Record<string, unknown>;
}

/** Adds an entry, credited to whoever ctx.actor says is acting (or SAM itself). */
export function audit(ctx: Ctx, input: AuditInput): AuditEntry {
  const actor = ctx.actor ?? { kind: 'system' as const, id: null, name: null };
  const row: AuditRow = {
    id: ctx.newId(),
    at: ctx.now().toISOString(),
    actor_kind: actor.kind,
    actor_id: actor.id,
    actor_name: actor.name,
    action: input.action,
    object_type: input.objectType ?? null,
    object_id: input.objectId ?? null,
    summary: input.summary.slice(0, 500),
    details: JSON.stringify(input.details ?? {}),
  };
  ctx.db
    .prepare(
      `INSERT INTO audit_log (id, at, actor_kind, actor_id, actor_name, action, object_type,
         object_id, summary, details)
       VALUES (@id, @at, @actor_kind, @actor_id, @actor_name, @action, @object_type,
         @object_id, @summary, @details)`,
    )
    .run(row);
  // What was decided about the AI also goes on its sealed log.
  if (/^ai[._]/.test(row.action)) {
    addReceipt(ctx, {
      kind: 'decision',
      about: namedIn(ctx, `${row.summary} ${row.details}`),
      said: row.summary,
    });
  }
  return fromRow(row);
}

const filterSchema = z
  .object({
    actorId: z.string().min(1).optional(),
    actorKind: z.enum(['user', 'assistant', 'mcp', 'api', 'workflow', 'system']).optional(),
    action: z.string().min(1).max(100).optional(),
    objectType: z.string().min(1).max(100).optional(),
    objectId: z.string().min(1).optional(),
    since: z.iso.datetime({ offset: true }).optional(),
    limit: z.number().int().min(1).max(500).optional(),
    /** The id of the last entry seen, for the next page (newest first). */
    before: z.string().min(1).optional(),
  })
  .strict();

export type AuditFilter = z.input<typeof filterSchema>;

/** Entries, newest first. An action ending in ".*" matches every action that starts with it. */
export function listAudit(ctx: Ctx, filter: AuditFilter = {}): Page<AuditEntry> {
  const f = parseInput(filterSchema, filter, 'activity filter');
  const where: string[] = [];
  const params: unknown[] = [];
  const eq = (col: string, v: string | undefined) => {
    if (v !== undefined) {
      where.push(`${col} = ?`);
      params.push(v);
    }
  };
  eq('actor_id', f.actorId);
  eq('actor_kind', f.actorKind);
  eq('object_type', f.objectType);
  eq('object_id', f.objectId);
  if (f.action !== undefined) {
    if (f.action.endsWith('.*')) {
      where.push('substr(action, 1, ?) = ?');
      const prefix = f.action.slice(0, -1);
      params.push(prefix.length, prefix);
    } else {
      eq('action', f.action);
    }
  }
  if (f.since !== undefined) {
    where.push('at >= ?');
    params.push(new Date(f.since).toISOString());
  }
  if (f.before !== undefined) {
    const b = ctx.db.prepare('SELECT at, id FROM audit_log WHERE id = ?').get(f.before) as
      { at: string; id: string } | undefined;
    if (b !== undefined) {
      where.push('(at, id) < (?, ?)');
      params.push(b.at, b.id);
    }
  }
  const limit = f.limit ?? 50;
  const rows = ctx.db
    .prepare(
      `SELECT * FROM audit_log ${where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`}
       ORDER BY at DESC, id DESC LIMIT ?`,
    )
    .all(...params, limit + 1) as AuditRow[];
  const items = rows.slice(0, limit).map(fromRow);
  return { items, nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null };
}
