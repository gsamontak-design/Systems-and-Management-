import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound } from '../crm/validation.js';
import { approvedAi } from '../crm/history.js';
import type { Page } from '../crm/pagination.js';
import { audit } from '../team/audit.js';
import { can, type Permission, type User } from '../team/users.js';
import type { ActionRegistry } from '../workflows/actions.js';
import { assertAiOn } from './aiSwitch.js';
import { toolbox } from './assistant.js';
import { checkToolArgs, type AiTool, type PreparedWrite } from './tools.js';

/**
 * Changes asked for by an AI outside SAM (Claude or Codex through MCP). They are checked
 * at once, then wait here until a person in SAM approves or declines them, so a trick hidden
 * in a customer's message can never change anything by itself.
 */
export type PendingStatus = 'waiting' | 'applied' | 'declined' | 'failed';

export interface PendingChange {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  /** Which outside AI asked, e.g. "Claude Desktop". */
  requestedBy: string;
  userId: string | null;
  status: PendingStatus;
  result: string | null;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
}

interface Row {
  id: string;
  tool: string;
  args: string;
  summary: string;
  requested_by: string;
  user_id: string | null;
  status: PendingStatus;
  result: string | null;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

function fromRow(r: Row): PendingChange {
  return {
    id: r.id,
    tool: r.tool,
    args: JSON.parse(r.args) as Record<string, unknown>,
    summary: r.summary,
    requestedBy: r.requested_by,
    userId: r.user_id,
    status: r.status,
    result: r.result,
    createdAt: r.created_at,
    decidedAt: r.decided_at,
    decidedBy: r.decided_by,
  };
}

/** What a person needs to be allowed to do for a tool to run for them. */
export function toolPermission(tool: AiTool): Permission {
  if (tool.kind === 'read') return 'read';
  return tool.name === 'draft_workflow' ? 'automate' : 'write';
}

function writeTool(registry: ActionRegistry, name: string): AiTool {
  const tool = toolbox(registry).get(name);
  if (tool?.kind !== 'write') throw new SamError('VALIDATION', `Unknown change "${name}"`);
  return tool;
}

/** Checks a change and puts it in the queue. Returns it with its plain-words summary. */
export function queueChange(
  ctx: Ctx,
  registry: ActionRegistry,
  input: { tool: string; args: unknown; requestedBy: string; user?: User | null },
): PendingChange {
  assertAiOn(ctx);
  const tool = writeTool(registry, input.tool);
  const user = input.user ?? null;
  if (user !== null && !can(user.role, toolPermission(tool))) {
    throw new SamError('FORBIDDEN', `${user.name} (${user.role}) may not ${toolPermission(tool)}`);
  }
  const args = checkToolArgs(tool, input.args) as Record<string, unknown>;
  const prepared = tool.run(ctx, args) as PreparedWrite;
  const row: Row = {
    id: ctx.newId(),
    tool: tool.name,
    args: JSON.stringify(args),
    summary: prepared.summary,
    requested_by: input.requestedBy.slice(0, 100),
    user_id: user?.id ?? null,
    status: 'waiting',
    result: null,
    created_at: timestamp(ctx),
    decided_at: null,
    decided_by: null,
  };
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO pending_changes (id, tool, args, summary, requested_by, user_id, status,
           created_at)
         VALUES (@id, @tool, @args, @summary, @requested_by, @user_id, @status, @created_at)`,
      )
      .run(row);
    audit(ctx, {
      action: 'ai_change.requested',
      objectType: 'pending_change',
      objectId: row.id,
      summary: `${row.requested_by} asked to: ${row.summary}`,
      details: { tool: row.tool, args },
    });
  })();
  return fromRow(row);
}

export function getPendingChange(ctx: Ctx, id: string): PendingChange {
  const row = ctx.db.prepare('SELECT * FROM pending_changes WHERE id = ?').get(id) as
    Row | undefined;
  if (row === undefined) throw notFound('Change', id);
  return fromRow(row);
}

export function listPendingChanges(
  ctx: Ctx,
  options: { status?: PendingStatus; limit?: number } = {},
): Page<PendingChange> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const rows = ctx.db
    .prepare(
      `SELECT * FROM pending_changes WHERE (? IS NULL OR status = ?)
       ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(options.status ?? null, options.status ?? null, limit + 1) as Row[];
  const items = rows.slice(0, limit).map(fromRow);
  return { items, nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null };
}

/**
 * A person approves or declines a waiting change. Approving checks it again against the
 * records as they are now and applies it; if it no longer works it is marked failed.
 */
export function decideChange(
  ctx: Ctx,
  registry: ActionRegistry,
  id: string,
  decision: { approve: boolean; by: User },
): PendingChange {
  const change = getPendingChange(ctx, id);
  if (change.status !== 'waiting') {
    throw new SamError('CONFLICT', `This change was already ${change.status}`);
  }
  if (decision.approve) assertAiOn(ctx);
  const tool = writeTool(registry, change.tool);
  if (decision.approve && !can(decision.by.role, toolPermission(tool))) {
    throw new SamError(
      'FORBIDDEN',
      `${decision.by.name} (${decision.by.role}) may not approve this change`,
    );
  }
  const actorCtx: Ctx = {
    ...ctx,
    actor: { kind: 'user', id: decision.by.id, name: decision.by.name },
  };
  const at = timestamp(ctx);
  const finish = (status: PendingStatus, result: string | null) => {
    ctx.db
      .prepare(
        'UPDATE pending_changes SET status = ?, result = ?, decided_at = ?, decided_by = ? WHERE id = ?',
      )
      .run(status, result, at, decision.by.id, id);
    audit(actorCtx, {
      action: `ai_change.${status}`,
      objectType: 'pending_change',
      objectId: id,
      summary: `${status === 'applied' ? 'Approved' : status === 'declined' ? 'Declined' : 'Could not apply'}: ${change.summary}${result === null || status === 'applied' ? '' : ` (${result})`}`,
    });
  };
  if (!decision.approve) {
    ctx.db.transaction(() => {
      finish('declined', null);
    })();
    return getPendingChange(ctx, id);
  }
  try {
    ctx.db.transaction(() => {
      const prepared = tool.run(actorCtx, checkToolArgs(tool, change.args)) as PreparedWrite;
      const result = prepared.apply(approvedAi(actorCtx, change.requestedBy));
      finish('applied', result === undefined || result === null ? null : JSON.stringify(result));
    })();
  } catch (error) {
    if (!(error instanceof SamError)) throw error;
    ctx.db.transaction(() => {
      finish('failed', error.message);
    })();
  }
  return getPendingChange(ctx, id);
}
