import { createHash } from 'node:crypto';
import { z } from 'zod';
import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { compileFilter } from '../crm/filters.js';
import { notFound, parseInput } from '../crm/validation.js';
import { eventsAfter, recordEvent, type SamEvent } from '../events/events.js';
import { RetryLater, StopRun, type ActionRegistry } from './actions.js';
import {
  durationMinutes,
  eventMatches,
  type WorkflowDefinition,
  type WorkflowNode,
} from './definition.js';
import { getWorkflow, getWorkflowVersion, runningWorkflow } from './store.js';
import { runValues } from './values.js';
import { describeCase, pickCase } from './branch.js';
import { fillFields } from '../channels/templates.js';
import { getContact } from '../crm/contacts.js';
import { dateCheckSchedule, dueDateKeys, nextRun, waitUntilMoment } from './schedule.js';
import { segmentMembers } from '../crm/segments.js';
import { getSettings } from '../settings/settings.js';
import { audit } from '../team/audit.js';
import { oftenEnough, rulesFit } from './eventRules.js';
import { getErrorAutomation } from './errorCatcher.js';
import { fillAsIs, filledFirst } from './forEach.js';
import { AI_TEXT, carriesAiText, reviewFor, type Review } from './aiReview.js';

/**
 * The workflow engine. Everything it knows lives in the database, so it can stop at any
 * moment (app closed, laptop asleep) and carry on exactly where it left off.
 *
 * Call `tick` regularly (the app does it every few seconds). Each tick:
 *   1. reads new events once each, wakes contacts waiting for them, and enrolls contacts
 *      into workflows those events trigger;
 *   2. moves every contact whose next step is due through as many steps as it can.
 */
export type EnrollmentStatus = 'active' | 'completed' | 'exited' | 'failed';

export interface Enrollment {
  id: string;
  workflowId: string;
  version: number;
  contactId: string;
  status: EnrollmentStatus;
  nodeId: string | null;
  wakeAt: string | null;
  waitingFor: string | null;
  attempts: number;
  triggerEventId: string | null;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface EnrollmentStep {
  id: string;
  nodeId: string | null;
  outcome: string;
  detail: Record<string, unknown>;
  at: string;
}

interface Row {
  id: string;
  workflow_id: string;
  version: number;
  contact_id: string;
  status: EnrollmentStatus;
  node_id: string | null;
  wake_at: string | null;
  waiting_for: string | null;
  wait_since: string | null;
  attempts: number;
  trigger_event_id: string | null;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
}

function fromRow(r: Row): Enrollment {
  return {
    id: r.id,
    workflowId: r.workflow_id,
    version: r.version,
    contactId: r.contact_id,
    status: r.status,
    nodeId: r.node_id,
    wakeAt: r.wake_at,
    waitingFor: r.waiting_for,
    attempts: r.attempts,
    triggerEventId: r.trigger_event_id,
    startedAt: r.started_at,
    updatedAt: r.updated_at,
    finishedAt: r.finished_at,
  };
}

export const MAX_ATTEMPTS = 3;
/** Minutes to wait before retry 1 and 2 of a failed action. */
const RETRY_MINUTES = [1, 10];
/** A safety limit on steps per contact per tick (graphs have no loops, so it's never hit normally). */
const MAX_STEPS_PER_RUN = 250;
const CURSOR_KEY = 'workflow_event_cursor';
/** Marks an enrollment waiting for a person's yes or no (never matches an event type). */
const APPROVAL = '@approval';
/** Marks a sending step whose AI-written words a person has just said yes to. */
const REVIEWED = '@reviewed';
const DEFAULT_APPROVAL_MINUTES = 7 * 1440;

const iso = (d: Date) => d.toISOString();
const addMinutes = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);

function nodeMap(def: WorkflowDefinition): Map<string, WorkflowNode> {
  return new Map(def.nodes.map((n) => [n.id, n]));
}

export function getEnrollment(ctx: Ctx, id: string): Enrollment {
  const row = ctx.db.prepare('SELECT * FROM enrollments WHERE id = ?').get(id) as Row | undefined;
  if (row === undefined) throw notFound('Enrollment', id);
  return fromRow(row);
}

export function listEnrollments(
  ctx: Ctx,
  filter: { workflowId?: string; contactId?: string; status?: EnrollmentStatus } = {},
): Enrollment[] {
  const where: string[] = [];
  const params: unknown[] = [];
  for (const [col, value] of [
    ['workflow_id', filter.workflowId],
    ['contact_id', filter.contactId],
    ['status', filter.status],
  ] as const) {
    if (value !== undefined) {
      where.push(`${col} = ?`);
      params.push(value);
    }
  }
  const sql = `SELECT * FROM enrollments ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id`;
  return (ctx.db.prepare(sql).all(...params) as Row[]).map(fromRow);
}

/** What happened to a contact in a workflow, step by step: the audit trail shown on the canvas. */
export function enrollmentSteps(ctx: Ctx, enrollmentId: string): EnrollmentStep[] {
  getEnrollment(ctx, enrollmentId);
  const rows = ctx.db
    .prepare('SELECT * FROM enrollment_steps WHERE enrollment_id = ? ORDER BY id')
    .all(enrollmentId) as {
    id: string;
    node_id: string | null;
    outcome: string;
    detail: string;
    at: string;
  }[];
  return rows.map((r) => ({
    id: r.id,
    nodeId: r.node_id,
    outcome: r.outcome,
    detail: JSON.parse(r.detail) as Record<string, unknown>,
    at: r.at,
  }));
}

/** Adds a line to a run's log. */
export function logStep(
  ctx: Ctx,
  enrollmentId: string,
  nodeId: string | null,
  outcome: string,
  detail: Record<string, unknown> = {},
): void {
  ctx.db
    .prepare(
      'INSERT INTO enrollment_steps (id, enrollment_id, node_id, outcome, detail, at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(ctx.newId(), enrollmentId, nodeId, outcome, JSON.stringify(detail), iso(ctx.now()));
}

function contactMatches(ctx: Ctx, contactId: string, filter: unknown): boolean {
  const { sql, params } = compileFilter(ctx, filter);
  return (
    ctx.db
      .prepare(`SELECT 1 FROM contacts c WHERE c.id = ? AND ${sql}`)
      .get(contactId, ...params) !== undefined
  );
}

/** The same contact always lands in the same A/B branch of a given split. */
function pickBranch(enrollmentId: string, nodeId: string, weights: number[]): number {
  const bucket =
    createHash('sha256').update(`${enrollmentId}:${nodeId}`).digest().readUInt32BE(0) % 100;
  let total = 0;
  for (const [i, w] of weights.entries()) {
    total += w;
    if (bucket < total) return i;
  }
  /* v8 ignore next -- weights always sum to 100 */
  return weights.length - 1;
}

/** Why a contact can't be enrolled right now, or null if they can. */
function enrollBlocker(
  ctx: Ctx,
  workflowId: string,
  def: WorkflowDefinition,
  contactId: string,
): string | null {
  const contact = ctx.db.prepare('SELECT archived_at FROM contacts WHERE id = ?').get(contactId) as
    { archived_at: string | null } | undefined;
  if (contact === undefined) return 'contact not found';
  if (contact.archived_at !== null) return 'contact is archived';
  const last = ctx.db
    .prepare(
      'SELECT status, started_at FROM enrollments WHERE workflow_id = ? AND contact_id = ? ORDER BY id DESC LIMIT 1',
    )
    .get(workflowId, contactId) as { status: EnrollmentStatus; started_at: string } | undefined;
  if (last === undefined) return null;
  if (last.status === 'active') return 'already in this workflow';
  // A scheduled, date or feed automation takes people again on each run.
  if (['schedule', 'date', 'feed'].includes(def.trigger.type)) return null;
  if (def.reenroll === undefined) return 'has been through this workflow before';
  const allowedAt = addMinutes(new Date(last.started_at), durationMinutes(def.reenroll.after));
  return ctx.now() < allowedAt ? 'went through this workflow too recently' : null;
}

function insertEnrollment(
  ctx: Ctx,
  workflowId: string,
  version: number,
  def: WorkflowDefinition,
  contactId: string,
  triggerEventId: string | null,
): Enrollment {
  const id = ctx.newId();
  const at = iso(ctx.now());
  ctx.db
    .prepare(
      `INSERT INTO enrollments (id, workflow_id, version, contact_id, status, node_id, wake_at, attempts,
         trigger_event_id, started_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?, 0, ?, ?, ?)`,
    )
    .run(id, workflowId, version, contactId, def.entry, at, triggerEventId, at, at);
  logStep(ctx, id, null, 'enrolled', triggerEventId === null ? {} : { triggerEventId });
  recordEvent(ctx, {
    type: 'workflow.enrolled',
    contactId,
    source: 'workflow',
    properties: { workflowId, enrollmentId: id },
  });
  return getEnrollment(ctx, id);
}

/** Puts a contact into an active workflow by hand (or from another app through the API). */
/**
 * Starts everyone in a list (up to 10,000) who can go through now; the rest are counted as
 * skipped (already in it, archived, or been through and can't go again).
 */
export function enrollSegment(
  ctx: Ctx,
  workflowId: string,
  segmentId: string,
): { enrolled: number; skipped: number } {
  const wf = runningWorkflow(ctx, workflowId);
  if (wf.status !== 'active') {
    throw new SamError('VALIDATION', `Workflow "${wf.name}" is not turned on`);
  }
  return startList(ctx, wf.id, wf.version, wf.definition, segmentId);
}

function startList(
  ctx: Ctx,
  workflowId: string,
  version: number,
  def: WorkflowDefinition,
  segmentId: string,
  triggerEventId: string | null = null,
): { enrolled: number; skipped: number } {
  let enrolled = 0;
  let skipped = 0;
  let after: string | undefined;
  let seen = 0;
  do {
    const page = segmentMembers(ctx, segmentId, {
      limit: 500,
      ...(after === undefined ? {} : { after }),
    });
    ctx.db.transaction(() => {
      for (const c of page.items) {
        if (enrollBlocker(ctx, workflowId, def, c.id) === null) {
          insertEnrollment(ctx, workflowId, version, def, c.id, triggerEventId);
          enrolled += 1;
        } else {
          skipped += 1;
        }
      }
    })();
    seen += page.items.length;
    after = page.nextCursor ?? undefined;
  } while (after !== undefined && seen < MAX_LIST);
  return { enrolled, skipped };
}

const MAX_LIST = 10_000;

/** Starts everyone whose date field is one of `keys` ("YYYY-MM-DD", or "MM-DD" every year). */
function startDue(
  ctx: Ctx,
  workflowId: string,
  version: number,
  def: WorkflowDefinition,
  keys: string[],
): number {
  if (def.trigger.type !== 'date') return 0;
  const path = `$.${def.trigger.field.slice(7)}`;
  const value =
    def.trigger.yearly === true
      ? 'substr(json_extract(custom, ?), 6, 5)'
      : 'json_extract(custom, ?)';
  const ids = ctx.db
    .prepare(
      `SELECT id FROM contacts WHERE archived_at IS NULL AND ${value} IN (${keys.map(() => '?').join(', ')})
       ORDER BY id LIMIT ?`,
    )
    .all(path, ...keys, MAX_LIST) as { id: string }[];
  let enrolled = 0;
  ctx.db.transaction(() => {
    for (const { id } of ids) {
      if (enrollBlocker(ctx, workflowId, def, id) === null) {
        insertEnrollment(ctx, workflowId, version, def, id, null);
        enrolled += 1;
      }
    }
  })();
  return enrolled;
}
const scheduleKey = (workflowId: string) => `schedule:${workflowId}`;

/** When a scheduled automation runs next, or null if it isn't a schedule. */
export function nextScheduledRun(ctx: Ctx, workflowId: string): string | null {
  const wf = runningWorkflow(ctx, workflowId);
  const t = wf.definition.trigger;
  if (t.type !== 'schedule' && t.type !== 'date') return null;
  const schedule = t.type === 'schedule' ? t : dateCheckSchedule(t);
  const row = ctx.db
    .prepare('SELECT value FROM workspace_meta WHERE key = ?')
    .get(scheduleKey(workflowId)) as { value: string } | undefined;
  const stored =
    row === undefined ? null : (JSON.parse(row.value) as { version: number; next: string });
  // Not picked up by the background work yet: when it will be.
  return stored?.version === wf.version
    ? stored.next
    : iso(nextRun(schedule, ctx.now(), getSettings(ctx)?.timezone));
}

/** Starts the scheduled automations whose time has come, and sets their next time. */
function runSchedules(ctx: Ctx): number {
  const workflows = ctx.db
    .prepare(
      "SELECT id, coalesce(live_version, current_version) AS current_version FROM workflows WHERE status = 'active'",
    )
    .all() as { id: string; current_version: number }[];
  const timeZone = getSettings(ctx)?.timezone;
  const now = ctx.now();
  let enrolled = 0;
  const save = (id: string, version: number, next: Date) => {
    ctx.db
      .prepare(
        'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(scheduleKey(id), JSON.stringify({ version, next: iso(next) }));
  };
  for (const w of workflows) {
    const def = getWorkflowVersion(ctx, w.id, w.current_version);
    const t = def.trigger;
    if (t.type !== 'schedule' && t.type !== 'date') continue;
    const schedule = t.type === 'schedule' ? t : dateCheckSchedule(t);
    const row = ctx.db
      .prepare('SELECT value FROM workspace_meta WHERE key = ?')
      .get(scheduleKey(w.id)) as { value: string } | undefined;
    const stored =
      row === undefined ? null : (JSON.parse(row.value) as { version: number; next: string });
    if (stored?.version !== w.current_version) {
      // Newly switched on or changed: the first run is the next time on the schedule.
      save(w.id, w.current_version, nextRun(schedule, now, timeZone));
      continue;
    }
    // A run missed while the computer was off happens once, as soon as SAM is back.
    if (new Date(stored.next) > now) continue;
    // Set the next time first, so a failing list never runs again and again.
    save(w.id, w.current_version, nextRun(schedule, now, timeZone));
    if (t.type === 'date') {
      // Each day missed while the computer was off is caught up (the last month of them).
      const from = Math.max(new Date(stored.next).getTime(), now.getTime() - 31 * 86_400_000);
      const days: Date[] = [];
      for (let d = new Date(from); d <= now && days.length < 32;) {
        days.push(d);
        d = nextRun(schedule, d, timeZone);
      }
      for (const d of days) {
        enrolled += startDue(ctx, w.id, w.current_version, def, dueDateKeys(t, d, timeZone));
      }
      continue;
    }
    const segmentExists =
      ctx.db.prepare('SELECT 1 FROM segments WHERE id = ?').get(t.segmentId) !== undefined;
    if (segmentExists) {
      enrolled += startList(ctx, w.id, w.current_version, def, t.segmentId).enrolled;
    }
  }
  return enrolled;
}

/** How long a feed's new item waits for people still going through an earlier one. */
const FEED_PATIENCE_MS = 86_400_000;

/**
 * Starts feed automations with the new items found (see feeds.ts): one item at a time, for
 * everyone in the list. The item is kept as one event that belongs to nobody, which every
 * run points at, so {{trigger.title}} and the rest work without a line on each timeline.
 */
function startFeedItems(ctx: Ctx): number {
  const due = ctx.db
    .prepare(
      `SELECT i.id, i.item, i.workflow_id, coalesce(w.live_version, w.current_version) AS current_version FROM feed_items i
       JOIN workflows w ON w.id = i.workflow_id
       WHERE i.due = 1 AND w.status = 'active'
         AND i.id = (SELECT MIN(id) FROM feed_items WHERE workflow_id = i.workflow_id AND due = 1)
         AND (i.seen_at <= ? OR NOT EXISTS (SELECT 1 FROM enrollments e
           WHERE e.workflow_id = i.workflow_id AND e.status = 'active'))`,
    )
    .all(iso(new Date(ctx.now().getTime() - FEED_PATIENCE_MS))) as {
    id: number;
    item: string;
    workflow_id: string;
    current_version: number;
  }[];
  let enrolled = 0;
  for (const d of due) {
    const def = getWorkflowVersion(ctx, d.workflow_id, d.current_version);
    const t = def.trigger;
    ctx.db.transaction(() => {
      ctx.db.prepare('UPDATE feed_items SET due = 0 WHERE id = ?').run(d.id);
      if (
        t.type !== 'feed' ||
        ctx.db.prepare('SELECT 1 FROM segments WHERE id = ?').get(t.segmentId) === undefined
      ) {
        return;
      }
      const event = recordEvent(ctx, {
        type: 'feed.new_item',
        anonymousId: `feed:${d.workflow_id}`,
        source: 'system',
        properties: JSON.parse(d.item) as Record<string, unknown>,
      });
      enrolled += startList(
        ctx,
        d.workflow_id,
        d.current_version,
        def,
        t.segmentId,
        event.id,
      ).enrolled;
    })();
  }
  return enrolled;
}

const startSchema = z
  .object({
    /** Its emails go out in this team member's name, from their mailbox when they have one. */
    sendAs: z.string().min(1).nullable().optional(),
    /** Who gets a copy of its emails. */
    cc: z.array(z.email().max(254)).max(5, 'at most 5 people').optional(),
  })
  .strict();
export type StartOptions = z.input<typeof startSchema>;

/**
 * Starts one contact in an active workflow. Whoever calls this with someone else's name in
 * `sendAs` must have checked that the person asking may do that.
 */
export function enrollContact(
  ctx: Ctx,
  workflowId: string,
  contactId: string,
  options: StartOptions = {},
): Enrollment {
  const { sendAs = null, cc = [] } = parseInput(startSchema, options, 'start');
  const wf = runningWorkflow(ctx, workflowId);
  if (wf.status !== 'active') {
    throw new SamError('VALIDATION', `Workflow "${wf.name}" is not turned on`);
  }
  return ctx.db.transaction(() => {
    const blocker = enrollBlocker(ctx, wf.id, wf.definition, contactId);
    if (blocker !== null) {
      throw new SamError(
        blocker === 'contact not found' ? 'NOT_FOUND' : 'CONFLICT',
        `Can't enroll: ${blocker}`,
      );
    }
    const run = insertEnrollment(ctx, wf.id, wf.version, wf.definition, contactId, null);
    if (sendAs !== null || cc.length > 0) {
      const user = ctx.db
        .prepare('SELECT name FROM users WHERE id = ? AND disabled_at IS NULL')
        .get(sendAs) as { name: string } | undefined;
      if (sendAs !== null && user === undefined) {
        throw new SamError('NOT_FOUND', 'That person is not on the team');
      }
      ctx.db
        .prepare('UPDATE enrollments SET send_as = ?, cc = ? WHERE id = ?')
        .run(sendAs, cc.length === 0 ? null : JSON.stringify(cc), run.id);
      if (user !== undefined && sendAs !== ctx.actor?.id) {
        audit(ctx, {
          action: 'sequence.started_as',
          objectType: 'contact',
          objectId: contactId,
          summary: `Started “${wf.name}” in ${user.name}’s name`,
          details: { workflowId: wf.id, enrollmentId: run.id, userId: sendAs },
        });
      }
    }
    return run;
  })();
}

export interface RunNowResult {
  enrollment: Enrollment;
  steps: EnrollmentStep[];
}

/**
 * The editor's "Run" button: starts one contact in an active workflow and takes them through
 * every step that is due now, so the person sees what happened straight away. Waits, "wait
 * for" and approvals stop it there; the background engine carries on from that point.
 */
export async function runWorkflowNow(
  ctx: Ctx,
  registry: ActionRegistry,
  workflowId: string,
  contactId: string,
): Promise<RunNowResult> {
  const started = enrollContact(ctx, workflowId, contactId);
  await advance(ctx, registry, started.id);
  return { enrollment: getEnrollment(ctx, started.id), steps: enrollmentSteps(ctx, started.id) };
}

function finish(
  ctx: Ctx,
  e: Row,
  status: Exclude<EnrollmentStatus, 'active'>,
  reason: string,
  detail: Record<string, unknown> = {},
): void {
  const at = iso(ctx.now());
  ctx.db
    .prepare(
      `UPDATE enrollments SET status = ?, node_id = NULL, wake_at = NULL, waiting_for = NULL, wait_since = NULL,
         finished_at = ?, updated_at = ? WHERE id = ?`,
    )
    .run(status, at, at, e.id);
  logStep(ctx, e.id, e.node_id, status, { reason, ...detail });
  const failure =
    status === 'failed'
      ? {
          workflowName: getWorkflow(ctx, e.workflow_id).name,
          step: e.node_id ?? '',
          error: typeof detail.error === 'string' ? detail.error.slice(0, 1000) : reason,
        }
      : {};
  const event = recordEvent(ctx, {
    type: `workflow.${status}`,
    contactId: e.contact_id,
    source: 'workflow',
    properties: { workflowId: e.workflow_id, enrollmentId: e.id, reason, ...failure },
  });
  if (status === 'failed') startErrorAutomation(ctx, e, event.id);
}

/**
 * Starts the workspace's "when an automation fails" automation for the contact, with the
 * failure event as what started it. Never for its own failures (so it can't loop), and
 * not while it is already running for them.
 */
function startErrorAutomation(ctx: Ctx, failed: Row, eventId: string): void {
  const catcherId = getErrorAutomation(ctx);
  if (catcherId === null || catcherId === failed.workflow_id) return;
  const wf = ctx.db
    .prepare(
      "SELECT coalesce(live_version, current_version) AS current_version FROM workflows WHERE id = ? AND status = 'active'",
    )
    .get(catcherId) as { current_version: number } | undefined;
  if (wf === undefined) return;
  const contact = ctx.db
    .prepare('SELECT 1 FROM contacts WHERE id = ? AND archived_at IS NULL')
    .get(failed.contact_id);
  const busy = ctx.db
    .prepare(
      "SELECT 1 FROM enrollments WHERE workflow_id = ? AND contact_id = ? AND status = 'active'",
    )
    .get(catcherId, failed.contact_id);
  if (contact === undefined || busy !== undefined) return;
  const def = getWorkflowVersion(ctx, catcherId, wf.current_version);
  insertEnrollment(ctx, catcherId, wf.current_version, def, failed.contact_id, eventId);
}

function moveTo(
  ctx: Ctx,
  e: Row,
  next: string | null,
  wakeAt: Date,
  extra: { waitingFor?: string; waitSince?: string } = {},
): void {
  ctx.db
    .prepare(
      `UPDATE enrollments SET node_id = ?, wake_at = ?, waiting_for = ?, wait_since = ?, attempts = 0,
         updated_at = ? WHERE id = ?`,
    )
    .run(
      next,
      iso(wakeAt),
      extra.waitingFor ?? null,
      extra.waitSince ?? null,
      iso(ctx.now()),
      e.id,
    );
}

/** The first event matching `patterns` (e.g. "email.replied", "sms.*") since the contact joined. */
function exitEvent(ctx: Ctx, e: Row, patterns: string[]): string | null {
  const types = ctx.db
    .prepare('SELECT DISTINCT type FROM events WHERE contact_id = ? AND occurred_at >= ? LIMIT 500')
    .all(e.contact_id, e.started_at) as { type: string }[];
  return types.find((t) => patterns.some((p) => eventMatches(p, t.type)))?.type ?? null;
}

function reload(ctx: Ctx, id: string): Row {
  return ctx.db.prepare('SELECT * FROM enrollments WHERE id = ?').get(id) as Row;
}

/**
 * Runs one contact forward through as many steps as are due now. Each step's database
 * changes are committed before the next starts, so a crash loses at most the current step,
 * and actions get a stable stepKey so a retried step never repeats an outside effect.
 */
async function advance(ctx: Ctx, registry: ActionRegistry, enrollmentId: string): Promise<void> {
  // A "Run now" and the background engine can reach the same run at once: only one moves it.
  if (advancing.has(enrollmentId)) return;
  advancing.add(enrollmentId);
  try {
    await advanceSteps(ctx, registry, enrollmentId);
  } finally {
    advancing.delete(enrollmentId);
  }
}
const advancing = new Set<string>();

async function advanceSteps(
  ctx: Ctx,
  registry: ActionRegistry,
  enrollmentId: string,
): Promise<void> {
  for (let steps = 0; steps < MAX_STEPS_PER_RUN; steps++) {
    const e = reload(ctx, enrollmentId);
    if (e.status !== 'active' || e.wake_at === null || e.wake_at > iso(ctx.now())) return;
    const def = getWorkflowVersion(ctx, e.workflow_id, e.version);
    if (e.node_id === null) {
      ctx.db.transaction(() => {
        finish(ctx, e, 'completed', 'reached the end');
      })();
      return;
    }
    if (def.exitWhen !== undefined && contactMatches(ctx, e.contact_id, def.exitWhen)) {
      ctx.db.transaction(() => {
        finish(ctx, e, 'exited', 'reached the goal');
      })();
      return;
    }
    const stopper = def.exitOn === undefined ? null : exitEvent(ctx, e, def.exitOn);
    if (stopper !== null) {
      ctx.db.transaction(() => {
        finish(ctx, e, 'exited', `stopped: ${stopper}`);
      })();
      return;
    }
    const node = nodeMap(def).get(e.node_id);
    if (node === undefined) {
      ctx.db.transaction(() => {
        finish(ctx, e, 'failed', `step "${String(e.node_id)}" is missing`);
      })();
      return;
    }
    const now = ctx.now();
    switch (node.type) {
      case 'wait': {
        const until = addMinutes(now, durationMinutes(node.duration));
        ctx.db.transaction(() => {
          moveTo(ctx, e, node.next, until);
          logStep(ctx, e.id, node.id, 'waiting', { until: iso(until) });
        })();
        break;
      }
      case 'wait_until': {
        const until = waitUntilMoment(
          node,
          getContact(ctx, e.contact_id).custom,
          getSettings(ctx)?.timezone,
        );
        // It waits on this step (wait_since is set) and looks at the date again when it
        // wakes, so someone whose date was moved later goes on waiting.
        const waited = e.wait_since !== null;
        ctx.db.transaction(() => {
          if (until !== null && until > now) {
            moveTo(ctx, e, node.id, until, { waitSince: iso(now) });
            logStep(ctx, e.id, node.id, 'waiting', { until: iso(until) });
          } else if ((waited && until !== null) || node.ifPassed === 'continue') {
            moveTo(ctx, e, node.next, now);
            logStep(ctx, e.id, node.id, waited ? 'date_reached' : 'date_passed');
          } else {
            finish(
              ctx,
              e,
              'exited',
              until === null ? 'the date is empty' : 'the date had already passed',
            );
          }
        })();
        break;
      }
      case 'condition': {
        const yes = contactMatches(ctx, e.contact_id, node.filter);
        ctx.db.transaction(() => {
          moveTo(ctx, e, yes ? node.yes : node.no, now);
          logStep(ctx, e.id, node.id, yes ? 'yes' : 'no');
        })();
        break;
      }
      case 'branch': {
        const value = fillFields(node.value, runValues(ctx, e.id, e.contact_id));
        const i = pickCase(value, node.cases);
        ctx.db.transaction(() => {
          moveTo(ctx, e, i === -1 ? node.otherwise : (node.cases[i]?.next ?? null), now);
          logStep(ctx, e.id, node.id, 'branch', {
            value: value.slice(0, 200),
            path:
              i === -1
                ? 'otherwise'
                : (node.cases[i]?.label ?? describeCase(node.cases[i] ?? { op: 'equals' })),
          });
        })();
        break;
      }
      case 'split': {
        const i = pickBranch(
          e.id,
          node.id,
          node.branches.map((b) => b.weight),
        );
        const branch = node.branches[i];
        ctx.db.transaction(() => {
          moveTo(ctx, e, branch?.next ?? null, now);
          logStep(ctx, e.id, node.id, 'branch', { branch: i, label: branch?.label ?? null });
        })();
        break;
      }
      case 'wait_for_event': {
        if (e.waiting_for === null) {
          // Arriving: start listening, and set the give-up time.
          const deadline = addMinutes(now, durationMinutes(node.within));
          ctx.db.transaction(() => {
            moveTo(ctx, e, node.id, deadline, { waitingFor: node.eventType, waitSince: iso(now) });
            logStep(ctx, e.id, node.id, 'listening', {
              eventType: node.eventType,
              until: iso(deadline),
            });
          })();
          return;
        }
        // Woken by the deadline without the event: take the timeout path.
        ctx.db.transaction(() => {
          moveTo(ctx, e, node.timeout, now);
          logStep(ctx, e.id, node.id, 'timed_out');
        })();
        break;
      }
      case 'approval': {
        if (e.waiting_for !== APPROVAL) {
          const deadline = addMinutes(
            now,
            node.within === undefined ? DEFAULT_APPROVAL_MINUTES : durationMinutes(node.within),
          );
          const question = fillFields(node.question, runValues(ctx, e.id, e.contact_id));
          ctx.db.transaction(() => {
            moveTo(ctx, e, node.id, deadline, { waitingFor: APPROVAL, waitSince: iso(now) });
            logStep(ctx, e.id, node.id, 'awaiting_approval', {
              question,
              until: iso(deadline),
            });
            recordEvent(ctx, {
              type: 'workflow.approval_requested',
              contactId: e.contact_id,
              source: 'workflow',
              properties: {
                workflowId: e.workflow_id,
                enrollmentId: e.id,
                question,
              },
            });
          })();
          return;
        }
        // Nobody answered in time: play safe and take the "no" path.
        ctx.db.transaction(() => {
          moveTo(ctx, e, node.rejected, now);
          logStep(ctx, e.id, node.id, 'approval_timed_out');
        })();
        break;
      }
      case 'action': {
        const action = registry.get(node.action);
        const parsed = action?.params.safeParse(node.params ?? {});
        if (action === undefined || parsed?.success !== true) {
          ctx.db.transaction(() => {
            finish(
              ctx,
              e,
              'failed',
              `action "${node.action}" is not available or its settings are invalid`,
            );
          })();
          return;
        }
        const stepKey = `${e.id}:${node.id}`;
        const values = runValues(ctx, e.id, e.contact_id);
        if (e.waiting_for === APPROVAL) {
          // Nobody read it in time: it isn't sent, and the run carries on.
          ctx.db.transaction(() => {
            moveTo(ctx, e, node.next, now);
            logStep(ctx, e.id, node.id, 'approval_timed_out');
          })();
          break;
        }
        const run = { enrollmentId: e.id, contactId: e.contact_id, values };
        const review = reviewFor(ctx, def, node, run);
        // An OK is for the words that were shown: if they changed since, it is asked again.
        const approved =
          e.waiting_for === REVIEWED &&
          review?.preview === askedReview(ctx, e.id, node.id)?.preview;
        if (review !== null && !approved) {
          const deadline = addMinutes(now, DEFAULT_APPROVAL_MINUTES);
          ctx.db.transaction(() => {
            moveTo(ctx, e, node.id, deadline, { waitingFor: APPROVAL, waitSince: iso(now) });
            logStep(ctx, e.id, node.id, 'awaiting_approval', { ...review, until: iso(deadline) });
            recordEvent(ctx, {
              type: 'workflow.approval_requested',
              contactId: e.contact_id,
              source: 'workflow',
              properties: {
                workflowId: e.workflow_id,
                enrollmentId: e.id,
                question: review.question,
              },
            });
          })();
          return;
        }
        const actingCtx: Ctx = {
          ...ctx,
          origin: { workflowId: e.workflow_id, enrollmentId: e.id },
          ...(carriesAiText(ctx, def, node, e.contact_id) ? { ai: AI_TEXT } : {}),
        };
        try {
          const result = await action.run(
            {
              ctx: actingCtx,
              contactId: e.contact_id,
              workflowId: e.workflow_id,
              enrollmentId: e.id,
              stepKey,
              values,
            },
            filledFirst(node.action)
              ? parseInput(action.params, fillAsIs(node.params ?? {}, values), 'settings')
              : parsed.data,
          );
          ctx.db.transaction(() => {
            moveTo(ctx, e, node.next, ctx.now());
            logStep(ctx, e.id, node.id, 'done', { action: node.action, ...(result ?? {}) });
          })();
        } catch (error) {
          if (error instanceof RetryLater) {
            // Not a failure (e.g. the hourly sending limit): try again later, no attempt used.
            const retryAt = error.retryAt > now ? error.retryAt : addMinutes(now, 1);
            ctx.db.transaction(() => {
              ctx.db
                .prepare('UPDATE enrollments SET wake_at = ?, updated_at = ? WHERE id = ?')
                .run(iso(retryAt), iso(now), e.id);
              logStep(ctx, e.id, node.id, 'postponed', {
                action: node.action,
                reason: error.message,
                retryAt: iso(retryAt),
              });
            })();
            return;
          }
          if (error instanceof StopRun) {
            ctx.db.transaction(() => {
              finish(ctx, e, 'failed', 'stopped with an error', { error: error.message });
            })();
            return;
          }
          const message = error instanceof Error ? error.message : String(error);
          const attempts = e.attempts + 1;
          ctx.db.transaction(() => {
            if (attempts >= MAX_ATTEMPTS) {
              if (node.onError !== undefined && node.onError !== null) {
                // The "if it fails" path: carry on there, with the error for later steps.
                moveTo(ctx, e, node.onError, ctx.now());
                logStep(ctx, e.id, node.id, 'failed_path', {
                  action: node.action,
                  error: message.slice(0, 500),
                });
                return;
              }
              finish(ctx, e, 'failed', `action "${node.action}" failed ${MAX_ATTEMPTS} times`, {
                error: message,
              });
              return;
            }
            const retryAt = addMinutes(ctx.now(), RETRY_MINUTES[attempts - 1] ?? 10);
            ctx.db
              .prepare(
                'UPDATE enrollments SET attempts = ?, wake_at = ?, updated_at = ? WHERE id = ?',
              )
              .run(attempts, iso(retryAt), iso(ctx.now()), e.id);
            logStep(ctx, e.id, node.id, 'retrying', {
              action: node.action,
              attempt: attempts,
              error: message,
              retryAt: iso(retryAt),
            });
          })();
          return;
        }
        break;
      }
    }
  }
  /* v8 ignore next 2 -- a guard against runaway graphs; validation prevents loops */
  ctx.db.transaction(() => {
    finish(ctx, reload(ctx, enrollmentId), 'failed', 'too many steps in one go');
  })();
}

function triggerMatches(ctx: Ctx, def: WorkflowDefinition, event: SamEvent): boolean {
  const t = def.trigger;
  if (t.type !== 'event') return false;
  const fits = (e: Pick<SamEvent, 'type' | 'properties'>) =>
    eventMatches(t.eventType, e.type) &&
    Object.entries(t.where ?? {}).every(([k, v]) => e.properties[k] === v) &&
    rulesFit(t.rules, e.properties);
  return fits(event) && oftenEnough(ctx, t.atLeast, event, fits);
}

function handleEvent(
  ctx: Ctx,
  event: SamEvent,
  active: { id: string; version: number; def: WorkflowDefinition }[],
): number {
  if (event.contactId === null) return 0;
  const contactId = event.contactId;
  // 1. Wake contacts that were waiting for this to happen.
  const waiting = ctx.db
    .prepare(
      `SELECT * FROM enrollments WHERE contact_id = ? AND status = 'active' AND waiting_for IS NOT NULL
         AND wait_since <= ?`,
    )
    .all(contactId, event.occurredAt) as Row[];
  for (const e of waiting) {
    if (e.waiting_for !== null && eventMatches(e.waiting_for, event.type)) {
      const node = nodeMap(getWorkflowVersion(ctx, e.workflow_id, e.version)).get(e.node_id ?? '');
      if (node?.type === 'wait_for_event') {
        moveTo(ctx, e, node.happened, ctx.now());
        logStep(ctx, e.id, node.id, 'event_happened', { eventId: event.id, eventType: event.type });
      }
    }
  }
  // 2. Start workflows this event triggers. A workflow never triggers itself.
  let enrolled = 0;
  for (const wf of active) {
    if (event.properties.workflowId === wf.id || !triggerMatches(ctx, wf.def, event)) continue;
    if (enrollBlocker(ctx, wf.id, wf.def, contactId) !== null) continue;
    insertEnrollment(ctx, wf.id, wf.version, wf.def, contactId, event.id);
    enrolled++;
  }
  return enrolled;
}

export interface TickResult {
  eventsRead: number;
  enrolled: number;
  advanced: number;
}

/** One pass of the engine. Safe to call as often as you like; it never does the same work twice. */
export async function tick(
  ctx: Ctx,
  registry: ActionRegistry,
  options: { maxEvents?: number; maxEnrollments?: number } = {},
): Promise<TickResult> {
  const result: TickResult = { eventsRead: 0, enrolled: 0, advanced: 0 };
  result.enrolled = runSchedules(ctx) + startFeedItems(ctx);
  const cursorRow = ctx.db
    .prepare('SELECT value FROM workspace_meta WHERE key = ?')
    .get(CURSOR_KEY) as { value: string } | undefined;
  const events = eventsAfter(ctx, cursorRow?.value ?? null, options.maxEvents ?? 500);
  if (events.length > 0) {
    const active = (
      ctx.db
        .prepare(
          "SELECT id, coalesce(live_version, current_version) AS current_version FROM workflows WHERE status = 'active'",
        )
        .all() as {
        id: string;
        current_version: number;
      }[]
    ).map((w) => ({
      id: w.id,
      version: w.current_version,
      def: getWorkflowVersion(ctx, w.id, w.current_version),
    }));
    for (const event of events) {
      ctx.db.transaction(() => {
        result.enrolled += handleEvent(ctx, event, active);
        ctx.db
          .prepare(
            'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          )
          .run(CURSOR_KEY, event.id);
      })();
      result.eventsRead++;
    }
  }
  const due = ctx.db
    .prepare(
      `SELECT e.id FROM enrollments e JOIN workflows w ON w.id = e.workflow_id
       WHERE e.status = 'active' AND w.status = 'active' AND e.wake_at <= ?
       ORDER BY e.wake_at, e.id LIMIT ?`,
    )
    .all(iso(ctx.now()), options.maxEnrollments ?? 500) as { id: string }[];
  for (const { id } of due) {
    await advance(ctx, registry, id);
    result.advanced++;
  }
  return result;
}

/** Runs ticks until nothing is left to do right now (tests and "run now" buttons use this). */
export async function drain(
  ctx: Ctx,
  registry: ActionRegistry,
  maxTicks = 50,
): Promise<TickResult> {
  const total: TickResult = { eventsRead: 0, enrolled: 0, advanced: 0 };
  for (let i = 0; i < maxTicks; i++) {
    const r = await tick(ctx, registry);
    total.eventsRead += r.eventsRead;
    total.enrolled += r.enrolled;
    total.advanced += r.advanced;
    if (r.eventsRead === 0 && r.advanced === 0) break;
  }
  return total;
}

/**
 * Reads the events waiting (this one with them) and takes every run this event started
 * through the steps that are due, side by side. For a caller waiting for an answer.
 */
export async function runForEvent(
  ctx: Ctx,
  registry: ActionRegistry,
  eventId: string,
): Promise<void> {
  await tick(ctx, registry, { maxEnrollments: 0 });
  const ids = ctx.db
    .prepare("SELECT id FROM enrollments WHERE trigger_event_id = ? AND status = 'active'")
    .pluck()
    .all(eventId) as string[];
  await Promise.all(ids.map((id) => advance(ctx, registry, id)));
}

export interface PendingApproval {
  enrollmentId: string;
  workflowId: string;
  workflowName: string;
  contactId: string;
  nodeId: string;
  question: string;
  askedAt: string;
  /** If nobody answers by then, the "no" path is taken. */
  deadline: string;
  /** The message to read first, when a step is about to send words the AI wrote. */
  preview?: string;
}

/** What was last asked about a sending step in this run. */
function askedReview(ctx: Ctx, enrollmentId: string, nodeId: string): Review | null {
  const detail = ctx.db
    .prepare(
      `SELECT detail FROM enrollment_steps WHERE enrollment_id = ? AND node_id = ?
         AND outcome = 'awaiting_approval' ORDER BY id DESC LIMIT 1`,
    )
    .pluck()
    .get(enrollmentId, nodeId) as string | undefined;
  return detail === undefined ? null : (JSON.parse(detail) as Review);
}

/** Everything waiting for someone to say yes or no, oldest first. */
export function listPendingApprovals(ctx: Ctx): PendingApproval[] {
  const rows = ctx.db
    .prepare(
      `SELECT e.*, w.name AS workflow_name FROM enrollments e JOIN workflows w ON w.id = e.workflow_id
       WHERE e.status = 'active' AND e.waiting_for = ? ORDER BY e.wait_since, e.id`,
    )
    .all(APPROVAL) as (Row & { workflow_name: string })[];
  return rows.flatMap((r) => {
    const node = nodeMap(getWorkflowVersion(ctx, r.workflow_id, r.version)).get(r.node_id ?? '');
    const review = node?.type === 'action' ? askedReview(ctx, r.id, node.id) : null;
    /* v8 ignore next -- an approval wait always sits on an approval or a sending step */
    if (node === undefined || (node.type !== 'approval' && review === null)) return [];
    return [
      {
        enrollmentId: r.id,
        workflowId: r.workflow_id,
        workflowName: r.workflow_name,
        contactId: r.contact_id,
        nodeId: node.id,
        question:
          node.type === 'approval'
            ? fillFields(node.question, runValues(ctx, r.id, r.contact_id))
            : (review?.question ?? ''),
        ...(review === null ? {} : { preview: review.preview }),
        askedAt: r.wait_since ?? r.updated_at,
        deadline: r.wake_at ?? r.updated_at,
      },
    ];
  });
}

/** A person's answer to an approval step. The contact carries on at the next tick. */
export function decideApproval(
  ctx: Ctx,
  enrollmentId: string,
  approved: boolean,
  note?: string,
): Enrollment {
  return ctx.db.transaction(() => {
    const e = ctx.db.prepare('SELECT * FROM enrollments WHERE id = ?').get(enrollmentId) as
      Row | undefined;
    if (e === undefined) throw notFound('Enrollment', enrollmentId);
    const node = nodeMap(getWorkflowVersion(ctx, e.workflow_id, e.version)).get(e.node_id ?? '');
    if (
      e.status !== 'active' ||
      e.waiting_for !== APPROVAL ||
      (node?.type !== 'approval' && node?.type !== 'action')
    ) {
      throw new SamError('CONFLICT', 'This is not waiting for an answer any more');
    }
    if (node.type === 'approval') {
      moveTo(ctx, e, approved ? node.approved : node.rejected, ctx.now());
    } else if (approved) {
      // The same step runs next, and sends exactly what was read.
      moveTo(ctx, e, node.id, ctx.now(), { waitingFor: REVIEWED });
    } else {
      moveTo(ctx, e, node.next, ctx.now());
    }
    logStep(
      ctx,
      e.id,
      node.id,
      approved ? 'approved' : 'rejected',
      note === undefined ? {} : { note },
    );
    return getEnrollment(ctx, e.id);
  })();
}

/**
 * Tries a failed enrollment again from the step that failed (after fixing what was wrong,
 * e.g. the email password). Steps that already ran are not repeated.
 */
export function retryEnrollment(ctx: Ctx, enrollmentId: string): Enrollment {
  return ctx.db.transaction(() => {
    const e = getEnrollment(ctx, enrollmentId);
    if (e.status !== 'failed') throw new SamError('CONFLICT', 'Only failed runs can be retried');
    const failedAt = ctx.db
      .prepare(
        `SELECT node_id FROM enrollment_steps WHERE enrollment_id = ? AND outcome = 'failed'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(enrollmentId) as { node_id: string | null } | undefined;
    const nodeId = failedAt?.node_id ?? null;
    const def = getWorkflowVersion(ctx, e.workflowId, e.version);
    if (nodeId === null || !nodeMap(def).has(nodeId)) {
      throw new SamError('CONFLICT', 'There is no step to retry from');
    }
    const busy = ctx.db
      .prepare(
        "SELECT 1 FROM enrollments WHERE workflow_id = ? AND contact_id = ? AND status = 'active'",
      )
      .get(e.workflowId, e.contactId);
    if (busy !== undefined) {
      throw new SamError('CONFLICT', 'This contact is already going through the workflow again');
    }
    const at = iso(ctx.now());
    ctx.db
      .prepare(
        `UPDATE enrollments SET status = 'active', node_id = ?, wake_at = ?, attempts = 0,
           finished_at = NULL, updated_at = ? WHERE id = ?`,
      )
      .run(nodeId, at, at, enrollmentId);
    logStep(ctx, enrollmentId, nodeId, 'retried');
    return getEnrollment(ctx, enrollmentId);
  })();
}

/** Takes someone out of an automation by hand (like removing them from a sales sequence). */
export function stopEnrollment(
  ctx: Ctx,
  enrollmentId: string,
  reason = 'stopped by hand',
): Enrollment {
  ctx.db.transaction(() => {
    const e = getEnrollment(ctx, enrollmentId);
    if (e.status !== 'active') throw new SamError('CONFLICT', 'This run has already finished');
    const row = ctx.db.prepare('SELECT * FROM enrollments WHERE id = ?').get(enrollmentId) as Row;
    finish(ctx, row, 'exited', reason);
  })();
  return getEnrollment(ctx, enrollmentId);
}

/** The automations a contact has been through, newest first, with their names. */
export function contactRuns(
  ctx: Ctx,
  contactId: string,
): (Enrollment & { workflowName: string })[] {
  const rows = ctx.db
    .prepare(
      `SELECT e.*, w.name AS workflow_name FROM enrollments e JOIN workflows w ON w.id = e.workflow_id
       WHERE e.contact_id = ? ORDER BY e.started_at DESC, e.id DESC LIMIT 50`,
    )
    .all(contactId) as (Row & { workflow_name: string })[];
  return rows.map((r) => ({ ...fromRow(r), workflowName: r.workflow_name }));
}
