import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound } from '../crm/validation.js';
import { approvedAi } from '../crm/history.js';
import type { Page } from '../crm/pagination.js';
import { audit } from '../team/audit.js';
import { assertMayTouch } from '../team/access.js';
import { can, type Permission, type User } from '../team/users.js';
import type { ActionRegistry } from '../workflows/actions.js';
import { suggestionTool } from '../calls/suggestionTools.js';
import { assertAiOn } from './aiSwitch.js';
import { toolbox } from './assistant.js';
import { assertToolOn } from './toolRules.js';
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
  const tool = toolbox(registry).get(name) ?? suggestionTool(name);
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
  // SAM's own suggestions (calls/suggestionTools.ts) are never offered to an AI.
  const tool = writeTool(registry, input.tool);
  if (suggestionTool(tool.name) !== undefined) {
    throw new SamError('VALIDATION', `Unknown change "${tool.name}"`);
  }
  const user = input.user ?? null;
  if (user !== null && !can(user, toolPermission(tool))) {
    throw new SamError(
      'FORBIDDEN',
      `${user.name} (${user.roleName}) may not ${toolPermission(tool)}`,
    );
  }
  assertToolOn(ctx, tool.name);
  const args = checkToolArgs(tool, input.args) as Record<string, unknown>;
  const prepared = tool.run(ctx, args) as PreparedWrite;
  return addPending(ctx, {
    tool: tool.name,
    args,
    summary: prepared.summary,
    requestedBy: input.requestedBy,
    userId: user?.id ?? null,
  });
}

/**
 * For someone who sees only part of the records: what the AI prepared for them must come out
 * the same on what they see (`limited`) as on everything, or a name could reach a hidden
 * record. Says nothing about what is hidden.
 */
export function assertSameChange(
  ctx: Ctx,
  limited: Ctx,
  registry: ActionRegistry,
  user: User,
  change: { tool: string; args: unknown },
): void {
  const tool = writeTool(registry, change.tool);
  const args = assertMayTouch(ctx, limited, user, checkToolArgs(tool, change.args), {
    creating: tool.name.startsWith('create_'),
    deal: tool.name.includes('deal'),
    note: tool.name.includes('note'),
  });
  const wanted = (tool.run(limited, args) as PreparedWrite).summary;
  let real: string | null;
  try {
    real = (tool.run(ctx, args) as PreparedWrite).summary;
  } catch (error) {
    if (!(error instanceof SamError)) throw error;
    real = null;
  }
  if (real !== wanted) {
    throw new SamError('CONFLICT', 'It isn’t clear which record this is about. Use the email.');
  }
}

/** Puts a checked request in the queue for a person to approve. */
export function addPending(
  ctx: Ctx,
  input: {
    tool: string;
    args: Record<string, unknown>;
    summary: string;
    requestedBy: string;
    userId: string | null;
  },
): PendingChange {
  const { args } = input;
  const row: Row = {
    id: ctx.newId(),
    tool: input.tool,
    args: JSON.stringify(args),
    summary: input.summary,
    requested_by: input.requestedBy.slice(0, 100),
    user_id: input.userId,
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

/** Marks a change as decided and writes it in the activity log. */
export function finishChange(
  ctx: Ctx,
  change: PendingChange,
  status: PendingStatus,
  result: string | null,
  by: User,
): void {
  ctx.db
    .prepare(
      'UPDATE pending_changes SET status = ?, result = ?, decided_at = ?, decided_by = ? WHERE id = ?',
    )
    .run(status, result, timestamp(ctx), by.id, change.id);
  audit(
    { ...ctx, actor: { kind: 'user', id: by.id, name: by.name } },
    {
      action: `ai_change.${status}`,
      objectType: 'pending_change',
      objectId: change.id,
      summary: `${status === 'applied' ? 'Approved' : status === 'declined' ? 'Declined' : 'Could not apply'}: ${change.summary}${result === null || status === 'applied' ? '' : ` (${result})`}`,
    },
  );
}

/** Proposed by SAM's own checks without any AI: these work with all AI switched off. */
const byPlainRules = (ctx: Ctx, id: string) =>
  ctx.db
    .prepare("SELECT 1 FROM ai_suggestions WHERE change_id = ? AND origin IN ('email', 'quality')")
    .get(id) !== undefined;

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
  const finish = (status: PendingStatus, result: string | null) => {
    finishChange(ctx, change, status, result, decision.by);
  };
  if (!decision.approve) {
    ctx.db.transaction(() => {
      finish('declined', null);
    })();
    return getPendingChange(ctx, id);
  }
  if (!byPlainRules(ctx, id)) assertAiOn(ctx);
  const tool = writeTool(registry, change.tool);
  assertToolOn(ctx, tool.name);
  if (!can(decision.by, toolPermission(tool))) {
    throw new SamError(
      'FORBIDDEN',
      `${decision.by.name} (${decision.by.roleName}) may not approve this change`,
    );
  }
  const actorCtx: Ctx = {
    ...ctx,
    actor: { kind: 'user', id: decision.by.id, name: decision.by.name },
  };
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

/**
 * Makes a waiting change without a person, for the few things the owner chose to have saved by
 * themselves (calls/keepCurrent.ts, calls/dealProgress.ts). It is marked as the AI's, so it can
 * be undone. If it can't be made now it keeps waiting for a person, and this returns false.
 */
export function applyAlone(ctx: Ctx, registry: ActionRegistry, id: string): boolean {
  if (!byPlainRules(ctx, id)) assertAiOn(ctx);
  const change = getPendingChange(ctx, id);
  const tool = writeTool(registry, change.tool);
  assertToolOn(ctx, tool.name);
  try {
    ctx.db.transaction(() => {
      const prepared = tool.run(ctx, checkToolArgs(tool, change.args)) as PreparedWrite;
      const result = prepared.apply({ ...ctx, ai: change.requestedBy });
      ctx.db
        .prepare(
          "UPDATE pending_changes SET status = 'applied', result = ?, decided_at = ? WHERE id = ?",
        )
        .run(JSON.stringify(result ?? null), timestamp(ctx), id);
      audit(ctx, {
        action: 'ai_change.applied',
        objectType: 'pending_change',
        objectId: id,
        summary: `Saved without asking, as you chose: ${change.summary}`,
      });
    })();
    return true;
  } catch (error) {
    if (!(error instanceof SamError)) throw error;
    return false;
  }
}
