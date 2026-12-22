import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound } from '../crm/validation.js';
import { audit } from '../team/audit.js';
import { can, listUsers, type User } from '../team/users.js';
import type { WorkflowDefinition } from './definition.js';

/**
 * "A colleague looks at an automation before it runs" (a setting, off by default). While it
 * is on, only a version someone else said yes to can run: a new automation can't be switched
 * on before that, and a changed one keeps running as it was until the change has its yes.
 */
const KEY = 'automation_checks';

export const checksOn = (ctx: Ctx): boolean =>
  ctx.db.prepare('SELECT 1 FROM workspace_meta WHERE key = ?').get(KEY) !== undefined;

interface CheckRow {
  id: string;
  workflow_id: string;
  version: number;
  status: 'waiting' | 'approved' | 'declined';
  note: string | null;
  asked_by: string | null;
  asked_at: string;
  decided_by: string | null;
  decided_at: string | null;
  answer: string | null;
}

const rowFor = (ctx: Ctx, id: string, version: number): CheckRow | undefined =>
  ctx.db
    .prepare('SELECT * FROM workflow_checks WHERE workflow_id = ? AND version = ?')
    .get(id, version) as CheckRow | undefined;

export const isApproved = (ctx: Ctx, id: string, version: number): boolean =>
  rowFor(ctx, id, version)?.status === 'approved';

interface Versions {
  name: string;
  status: string;
  current_version: number;
  live_version: number | null;
}
function versionsOf(ctx: Ctx, id: string): Versions {
  const row = ctx.db
    .prepare('SELECT name, status, current_version, live_version FROM workflows WHERE id = ?')
    .get(id) as Versions | undefined;
  if (row === undefined) throw notFound('Workflow', id);
  return row;
}

/** Marks a version as fine without asking anyone, saying why. */
export function markApproved(ctx: Ctx, id: string, version: number, why: string): void {
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO workflow_checks (id, workflow_id, version, status, asked_at, decided_at, answer)
       VALUES (?, ?, ?, 'approved', ?, ?, ?)
       ON CONFLICT (workflow_id, version) DO UPDATE SET status = 'approved',
         decided_by = NULL, decided_at = excluded.decided_at, answer = excluded.answer`,
    )
    .run(ctx.newId(), id, version, at, at, why);
}

/** Everyone who had a hand in what is waiting: each change since the last yes, and who asked. */
function makers(ctx: Ctx, id: string, version: number): Set<string> {
  const ids = ctx.db
    .prepare(
      `SELECT made_by FROM workflow_versions WHERE workflow_id = @id AND version <= @version
         AND made_by IS NOT NULL AND version > coalesce((SELECT max(version) FROM workflow_checks
           WHERE workflow_id = @id AND version < @version AND status = 'approved'), 0)
       UNION SELECT asked_by FROM workflow_checks
         WHERE workflow_id = @id AND version = @version AND asked_by IS NOT NULL`,
    )
    .pluck()
    .all({ id, version }) as string[];
  return new Set(ids);
}

/**
 * Whether this person may say yes. Not the maker, unless nobody else could: then an owner may,
 * so someone alone in the business isn't stuck.
 */
function mayDecide(ctx: Ctx, user: Pick<User, 'id'>, id: string, version: number): boolean {
  const own = makers(ctx, id, version);
  const able = listUsers(ctx).filter((u) => u.disabledAt === null && can(u, 'automate'));
  const me = able.find((u) => u.id === user.id);
  if (me === undefined) return false;
  if (!own.has(me.id)) return true;
  return me.role === 'owner' && able.every((u) => own.has(u.id));
}

export interface WorkflowCheck {
  /** Whether the business asks for a look at all. */
  on: boolean;
  version: number;
  status: 'none' | 'waiting' | 'approved' | 'declined';
  /** The older version running until this one has its yes, if any. */
  running: number | null;
  note: string | null;
  askedBy: string | null;
  askedAt: string | null;
  decidedBy: string | null;
  answer: string | null;
  /** Whether the person asking may answer it. */
  mayDecide: boolean;
}

export function getWorkflowCheck(ctx: Ctx, user: Pick<User, 'id'>, id: string): WorkflowCheck {
  const wf = versionsOf(ctx, id);
  const row = rowFor(ctx, id, wf.current_version);
  const name = (userId: string | null | undefined) =>
    listUsers(ctx).find((u) => u.id === userId)?.name ?? null;
  return {
    on: checksOn(ctx),
    version: wf.current_version,
    status: row?.status ?? 'none',
    running: wf.live_version,
    note: row?.note ?? null,
    askedBy: name(row?.asked_by),
    askedAt: row?.asked_at ?? null,
    decidedBy: name(row?.decided_by),
    answer: row?.answer ?? null,
    mayDecide: row?.status === 'waiting' && mayDecide(ctx, user, id, wf.current_version),
  };
}

/** Switches the setting. What runs now goes on running either way. */
export function setAutomationChecks(ctx: Ctx, on: boolean): boolean {
  if (on === checksOn(ctx)) return on;
  ctx.db.transaction(() => {
    if (on) {
      ctx.db.prepare("INSERT INTO workspace_meta (key, value) VALUES (?, 'on')").run(KEY);
      const running = ctx.db
        .prepare("SELECT id, current_version FROM workflows WHERE status = 'active'")
        .all() as { id: string; current_version: number }[];
      for (const w of running) {
        markApproved(ctx, w.id, w.current_version, 'Was already running');
      }
    } else {
      ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(KEY);
      ctx.db.prepare('UPDATE workflows SET live_version = NULL').run();
      ctx.db.prepare("DELETE FROM workflow_checks WHERE status = 'waiting'").run();
    }
    audit(ctx, {
      action: 'automations.checks',
      summary: on
        ? 'Automations now need a colleague’s yes before they run'
        : 'Automations no longer need a colleague’s yes before they run',
    });
  })();
  return on;
}

/** Asks for a look at the newest version. */
export function requestWorkflowCheck(
  ctx: Ctx,
  user: Pick<User, 'id'>,
  id: string,
  note?: string,
): WorkflowCheck {
  const wf = versionsOf(ctx, id);
  if (!checksOn(ctx)) {
    throw new SamError('CONFLICT', 'Automations don’t need a look here: just switch it on');
  }
  if (isApproved(ctx, id, wf.current_version)) {
    throw new SamError('CONFLICT', 'This version already has its yes');
  }
  ctx.db
    .prepare(
      `INSERT INTO workflow_checks (id, workflow_id, version, status, note, asked_by, asked_at)
       VALUES (?, ?, ?, 'waiting', ?, ?, ?)
       ON CONFLICT (workflow_id, version) DO UPDATE SET status = 'waiting', note = excluded.note,
         asked_by = excluded.asked_by, asked_at = excluded.asked_at, decided_by = NULL,
         decided_at = NULL, answer = NULL`,
    )
    .run(
      ctx.newId(),
      id,
      wf.current_version,
      note?.trim().slice(0, 1000) ?? null,
      user.id,
      timestamp(ctx),
    );
  return getWorkflowCheck(ctx, user, id);
}

/** Says yes or no to the version that was looked at. A yes to a running one puts it to work. */
export function decideWorkflowCheck(
  ctx: Ctx,
  user: Pick<User, 'id'>,
  id: string,
  input: { version: number; approved: boolean; answer?: string },
): WorkflowCheck {
  const wf = versionsOf(ctx, id);
  if (input.version !== wf.current_version) {
    throw new SamError('CONFLICT', 'It was changed after you opened it. Look at it again first.');
  }
  if (rowFor(ctx, id, wf.current_version)?.status !== 'waiting') {
    throw new SamError('CONFLICT', 'Nobody is waiting for a look at this version');
  }
  if (!mayDecide(ctx, user, id, wf.current_version)) {
    throw new SamError('FORBIDDEN', 'Someone who did not work on it has to look at it');
  }
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE workflow_checks SET status = ?, decided_by = ?, decided_at = ?, answer = ?
         WHERE workflow_id = ? AND version = ?`,
      )
      .run(
        input.approved ? 'approved' : 'declined',
        user.id,
        timestamp(ctx),
        input.answer?.trim().slice(0, 1000) ?? null,
        id,
        wf.current_version,
      );
    if (input.approved) {
      ctx.db.prepare('UPDATE workflows SET live_version = NULL WHERE id = ?').run(id);
    }
    audit(ctx, {
      action: 'automation.checked',
      objectType: 'workflow',
      objectId: id,
      summary: `Said ${input.approved ? 'yes' : 'no'} to version ${String(wf.current_version)} of “${wf.name}”`,
    });
  })();
  return getWorkflowCheck(ctx, user, id);
}

export interface WaitingCheck {
  workflowId: string;
  name: string;
  version: number;
  note: string | null;
  askedBy: string | null;
  askedAt: string;
}

/** What is waiting for a look, oldest first. */
export function waitingWorkflowChecks(ctx: Ctx): WaitingCheck[] {
  return ctx.db
    .prepare(
      `SELECT w.id AS workflowId, w.name, c.version, c.note, u.name AS askedBy, c.asked_at AS askedAt
       FROM workflow_checks c JOIN workflows w ON w.id = c.workflow_id AND w.current_version = c.version
       LEFT JOIN users u ON u.id = c.asked_by
       WHERE c.status = 'waiting' ORDER BY c.asked_at, c.id`,
    )
    .all() as WaitingCheck[];
}

/** What to compare the newest version with: the last one that had a yes, or null. */
export function lastApprovedDefinition(ctx: Ctx, id: string): WorkflowDefinition | null {
  const text = ctx.db
    .prepare(
      `SELECT v.definition FROM workflow_checks c JOIN workflow_versions v
         ON v.workflow_id = c.workflow_id AND v.version = c.version
       JOIN workflows w ON w.id = c.workflow_id
       WHERE c.workflow_id = ? AND c.status = 'approved' AND c.version < w.current_version
       ORDER BY c.version DESC LIMIT 1`,
    )
    .pluck()
    .get(id) as string | undefined;
  return text === undefined ? null : (JSON.parse(text) as WorkflowDefinition);
}
