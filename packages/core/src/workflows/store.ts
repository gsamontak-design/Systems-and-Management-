import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import type { ActionRegistry } from './actions.js';
import { checksOn, isApproved, markApproved } from './checks.js';
import { assertReviewKept } from './aiReview.js';
import { validateDefinition, type WorkflowDefinition } from './definition.js';

export const WORKFLOW_STATUSES = ['draft', 'active', 'paused'] as const;
export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];

export interface Workflow {
  id: string;
  name: string;
  status: WorkflowStatus;
  version: number;
  definition: WorkflowDefinition;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string;
  name: string;
  status: WorkflowStatus;
  current_version: number;
  definition: string;
  created_at: string;
  updated_at: string;
}

const SELECT = `SELECT w.*, v.definition FROM workflows w
  JOIN workflow_versions v ON v.workflow_id = w.id AND v.version = w.current_version`;
/** The same with the version that runs: an older one while a change waits for its yes. */
const RUNNING = `SELECT w.id, w.name, w.status, w.created_at, w.updated_at,
    v.version AS current_version, v.definition FROM workflows w
  JOIN workflow_versions v ON v.workflow_id = w.id
    AND v.version = coalesce(w.live_version, w.current_version)`;

function fromRow(r: Row): Workflow {
  return {
    id: r.id,
    name: r.name,
    status: r.status,
    version: r.current_version,
    definition: JSON.parse(r.definition) as WorkflowDefinition,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const nameSchema = z.string().trim().min(1).max(100);

function assertNameFree(ctx: Ctx, name: string, selfId?: string): void {
  const row = ctx.db.prepare('SELECT id FROM workflows WHERE name = ?').get(name) as
    { id: string } | undefined;
  if (row !== undefined && row.id !== selfId) {
    throw new SamError('CONFLICT', `A workflow called "${name}" already exists`, {
      details: { existingId: row.id },
    });
  }
}

export function getWorkflow(ctx: Ctx, id: string): Workflow {
  const row = ctx.db.prepare(`${SELECT} WHERE w.id = ?`).get(id) as Row | undefined;
  if (row === undefined) throw notFound('Workflow', id);
  return fromRow(row);
}

/** An automation as it runs now (see checks.ts). */
export function runningWorkflow(ctx: Ctx, id: string): Workflow {
  const row = ctx.db.prepare(`${RUNNING} WHERE w.id = ?`).get(id) as Row | undefined;
  if (row === undefined) throw notFound('Workflow', id);
  return fromRow(row);
}

/** Every automation that is switched on, as it runs now. */
export function runningWorkflows(ctx: Ctx): Workflow[] {
  return (
    ctx.db.prepare(`${RUNNING} WHERE w.status = 'active' ORDER BY w.name`).all() as Row[]
  ).map(fromRow);
}

/** The person making a change, for "a colleague looks at it first". */
const madeBy = (ctx: Ctx): string | null =>
  ctx.actor?.kind === 'user' && ctx.db.prepare('SELECT 1 FROM users WHERE id = ?').get(ctx.actor.id)
    ? ctx.actor.id
    : null;

export function listWorkflows(ctx: Ctx, status?: WorkflowStatus): Workflow[] {
  const rows = (
    status === undefined
      ? ctx.db.prepare(`${SELECT} ORDER BY w.name`).all()
      : ctx.db.prepare(`${SELECT} WHERE w.status = ? ORDER BY w.name`).all(status)
  ) as Row[];
  return rows.map(fromRow);
}

/** The definition a particular version had (running contacts stay on the version they started). */
export function getWorkflowVersion(ctx: Ctx, id: string, version: number): WorkflowDefinition {
  const row = ctx.db
    .prepare('SELECT definition FROM workflow_versions WHERE workflow_id = ? AND version = ?')
    .get(id, version) as { definition: string } | undefined;
  if (row === undefined) throw notFound('Workflow version', `${id}@${version}`);
  return JSON.parse(row.definition) as WorkflowDefinition;
}

/** Saves a new workflow as a draft. Drafts never run. */
export function createWorkflow(
  ctx: Ctx,
  registry: ActionRegistry,
  input: { name: string; definition: unknown },
): Workflow {
  const name = parseInput(nameSchema, input.name, 'workflow name');
  const definition = validateDefinition(ctx, input.definition, registry);
  assertReviewKept(ctx, definition, null);
  assertNameFree(ctx, name);
  const id = ctx.newId();
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO workflows (id, name, status, current_version, created_at, updated_at)
         VALUES (?, ?, 'draft', 1, ?, ?)`,
      )
      .run(id, name, at, at);
    ctx.db
      .prepare(
        'INSERT INTO workflow_versions (workflow_id, version, definition, created_at, made_by) VALUES (?, 1, ?, ?, ?)',
      )
      .run(id, JSON.stringify(definition), at, madeBy(ctx));
  })();
  return getWorkflow(ctx, id);
}

/**
 * Saves changes as a new version. Contacts already part-way through keep following the
 * version they started on; new contacts get the new one.
 */
export function updateWorkflow(
  ctx: Ctx,
  registry: ActionRegistry,
  id: string,
  patch: { name?: string; definition?: unknown },
): Workflow {
  const current = getWorkflow(ctx, id);
  const name =
    patch.name === undefined ? current.name : parseInput(nameSchema, patch.name, 'workflow name');
  assertNameFree(ctx, name, id);
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    let version = current.version;
    if (patch.definition !== undefined) {
      const definition = validateDefinition(ctx, patch.definition, registry);
      assertReviewKept(ctx, definition, current.definition);
      version += 1;
      ctx.db
        .prepare(
          'INSERT INTO workflow_versions (workflow_id, version, definition, created_at, made_by) VALUES (?, ?, ?, ?, ?)',
        )
        .run(id, version, JSON.stringify(definition), at, madeBy(ctx));
      // The change waits for a colleague's yes; until then it runs as it was.
      if (checksOn(ctx) && isApproved(ctx, id, current.version)) {
        ctx.db
          .prepare('UPDATE workflows SET live_version = coalesce(live_version, ?) WHERE id = ?')
          .run(current.version, id);
      }
    }
    ctx.db
      .prepare('UPDATE workflows SET name = ?, current_version = ?, updated_at = ? WHERE id = ?')
      .run(name, version, at, id);
  })();
  return getWorkflow(ctx, id);
}

/**
 * Turns a workflow on, pauses it, or puts it back to draft. Turning on re-checks the
 * definition, since actions or custom fields may have changed since it was saved.
 */
export function setWorkflowStatus(
  ctx: Ctx,
  registry: ActionRegistry,
  id: string,
  status: WorkflowStatus,
  /** Set by SAM's own sends: why nobody has to look at it first. */
  noCheck?: string,
): Workflow {
  parseInput(z.enum(WORKFLOW_STATUSES), status, 'workflow status');
  const wf = getWorkflow(ctx, id);
  if (status === 'active') {
    if (checksOn(ctx)) {
      if (noCheck !== undefined) markApproved(ctx, id, wf.version, noCheck);
      const runs = runningWorkflow(ctx, id);
      if (!isApproved(ctx, id, runs.version)) {
        throw new SamError(
          'CONFLICT',
          'A colleague has to look at this automation before it is switched on. Ask for a look first.',
        );
      }
    }
    validateDefinition(ctx, runningWorkflow(ctx, id).definition, registry);
  }
  ctx.db
    .prepare('UPDATE workflows SET status = ?, updated_at = ? WHERE id = ?')
    .run(status, timestamp(ctx), id);
  return getWorkflow(ctx, id);
}

export function deleteWorkflow(ctx: Ctx, id: string): void {
  getWorkflow(ctx, id);
  ctx.db.prepare('DELETE FROM workflows WHERE id = ?').run(id);
}

export interface WorkflowVersionInfo {
  version: number;
  createdAt: string;
  /** How many steps that version had. */
  steps: number;
  /** What started it then: "event", "manual", "schedule" ... */
  trigger: string;
  /** True for the version in use now. */
  current: boolean;
}

/** Every saved version of a workflow, newest first (like n8n's workflow history). */
export function listWorkflowVersions(ctx: Ctx, id: string): WorkflowVersionInfo[] {
  const wf = getWorkflow(ctx, id);
  const rows = ctx.db
    .prepare(
      'SELECT version, definition, created_at FROM workflow_versions WHERE workflow_id = ? ORDER BY version DESC',
    )
    .all(id) as { version: number; definition: string; created_at: string }[];
  return rows.map((r) => {
    const def = JSON.parse(r.definition) as WorkflowDefinition;
    return {
      version: r.version,
      createdAt: r.created_at,
      steps: def.nodes.length,
      trigger: def.trigger.type,
      current: r.version === wf.version,
    };
  });
}

/**
 * Brings back an older version by saving it again as the newest one. Nothing is lost:
 * contacts part-way through keep the version they started on.
 */
export function restoreWorkflowVersion(
  ctx: Ctx,
  registry: ActionRegistry,
  id: string,
  version: number,
): Workflow {
  const wf = getWorkflow(ctx, id);
  if (version === wf.version) {
    throw new SamError('CONFLICT', 'This version is the one in use already');
  }
  return updateWorkflow(ctx, registry, id, { definition: getWorkflowVersion(ctx, id, version) });
}
