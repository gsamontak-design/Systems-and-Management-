import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { given, notFound, parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { requirePermission, type User } from '../team/users.js';
import { getTicket } from './tickets.js';

/**
 * Change requests: a risky piece of work written down before it is done, with why, when and
 * how to undo it. An admin or owner says yes before it goes ahead; then it is marked as
 * done or failed. Changing the plan always asks for approval again.
 */
export const CHANGE_RISKS = ['low', 'medium', 'high'] as const;
export const CHANGE_STATUSES = [
  'draft',
  'pending',
  'approved',
  'rejected',
  'done',
  'failed',
] as const;
export type ChangeStatus = (typeof CHANGE_STATUSES)[number];

export interface ChangeRequest {
  id: string;
  number: number;
  title: string;
  reason: string;
  risk: (typeof CHANGE_RISKS)[number];
  startsAt: string | null;
  endsAt: string | null;
  undoPlan: string | null;
  status: ChangeStatus;
  requestedBy: string | null;
  requestedByName: string | null;
  requestedAt: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  outcomeNote: string | null;
  finishedAt: string | null;
  tickets: { id: string; number: number; subject: string }[];
  createdAt: string;
  updatedAt: string;
}

interface ChangeRow {
  id: string;
  number: number;
  title: string;
  reason: string;
  risk: ChangeRequest['risk'];
  starts_at: string | null;
  ends_at: string | null;
  undo_plan: string | null;
  status: ChangeStatus;
  requested_by: string | null;
  requested_by_name: string | null;
  requested_at: string | null;
  decided_by_name: string | null;
  decided_at: string | null;
  decision_note: string | null;
  outcome_note: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

const SELECT = `SELECT r.*, a.name AS requested_by_name, b.name AS decided_by_name FROM change_requests r
  LEFT JOIN users a ON a.id = r.requested_by LEFT JOIN users b ON b.id = r.decided_by`;

const fromRow = (ctx: Ctx, r: ChangeRow): ChangeRequest => ({
  id: r.id,
  number: r.number,
  title: r.title,
  reason: r.reason,
  risk: r.risk,
  startsAt: r.starts_at,
  endsAt: r.ends_at,
  undoPlan: r.undo_plan,
  status: r.status,
  requestedBy: r.requested_by,
  requestedByName: r.requested_by_name,
  requestedAt: r.requested_at,
  decidedByName: r.decided_by_name,
  decidedAt: r.decided_at,
  decisionNote: r.decision_note,
  outcomeNote: r.outcome_note,
  finishedAt: r.finished_at,
  tickets: ctx.db
    .prepare(
      `SELECT t.id, t.number, t.subject FROM change_request_tickets x JOIN tickets t ON t.id = x.ticket_id
       WHERE x.change_id = ? ORDER BY t.number`,
    )
    .all(r.id) as ChangeRequest['tickets'],
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const moment = z.iso.datetime({ offset: true }).transform((s) => new Date(s).toISOString());
const updateSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    reason: z.string().trim().min(1).max(5000),
    risk: z.enum(CHANGE_RISKS),
    startsAt: moment.nullable(),
    endsAt: moment.nullable(),
    undoPlan: z.string().trim().min(1).max(5000).nullable(),
    ticketIds: z.array(z.string().min(1)).max(100),
  })
  .partial()
  .strict();
const createSchema = updateSchema.required({ title: true, reason: true });
export type UpdateChangeInput = z.input<typeof updateSchema>;
export type CreateChangeInput = z.input<typeof createSchema>;

export function getChangeRequest(ctx: Ctx, id: string): ChangeRequest {
  const row = ctx.db.prepare(`${SELECT} WHERE r.id = ?`).get(id) as ChangeRow | undefined;
  if (row === undefined) throw notFound('Change request', id);
  return fromRow(ctx, row);
}

/** Change requests, newest first (at most 500); with a ticket, only the ones about it. */
export function listChangeRequests(ctx: Ctx, filter: { ticketId?: string } = {}): ChangeRequest[] {
  return (
    ctx.db
      .prepare(
        `${SELECT} WHERE @ticket IS NULL
           OR r.id IN (SELECT change_id FROM change_request_tickets WHERE ticket_id = @ticket)
         ORDER BY r.number DESC LIMIT 500`,
      )
      .all({ ticket: filter.ticketId ?? null }) as ChangeRow[]
  ).map((r) => fromRow(ctx, r));
}

function checkTimes(startsAt: string | null, endsAt: string | null): void {
  if (endsAt !== null && (startsAt === null || endsAt <= startsAt)) {
    throw new SamError('VALIDATION', 'The work must end after it starts');
  }
}

function saveTickets(ctx: Ctx, id: string, ticketIds: string[]): void {
  ctx.db.prepare('DELETE FROM change_request_tickets WHERE change_id = ?').run(id);
  for (const ticketId of new Set(ticketIds)) {
    ctx.db
      .prepare('INSERT INTO change_request_tickets (change_id, ticket_id) VALUES (?, ?)')
      .run(id, getTicket(ctx, ticketId).id);
  }
}

export function createChangeRequest(ctx: Ctx, input: CreateChangeInput): ChangeRequest {
  const v = parseInput(createSchema, input, 'change request');
  checkTimes(v.startsAt ?? null, v.endsAt ?? null);
  const id = ctx.newId();
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO change_requests (id, number, title, reason, risk, starts_at, ends_at, undo_plan,
           status, created_at, updated_at)
         VALUES (?, (SELECT coalesce(max(number), 0) + 1 FROM change_requests), ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
      )
      .run(
        id,
        v.title,
        v.reason,
        v.risk ?? 'medium',
        v.startsAt ?? null,
        v.endsAt ?? null,
        v.undoPlan ?? null,
        at,
        at,
      );
    saveTickets(ctx, id, v.ticketIds ?? []);
  })();
  return getChangeRequest(ctx, id);
}

const label = (r: ChangeRequest) => `Change ${String(r.number)}`;
const finished = (r: ChangeRequest) => r.status === 'done' || r.status === 'failed';

/** Changes the plan. It becomes a draft again, so an earlier yes no longer counts. */
export function updateChangeRequest(ctx: Ctx, id: string, patch: UpdateChangeInput): ChangeRequest {
  const { ticketIds, ...fields } = parseInput(updateSchema, patch, 'change request');
  const before = getChangeRequest(ctx, id);
  if (finished(before)) throw new SamError('CONFLICT', `${label(before)} is already finished`);
  const next = { ...before, ...given(fields) };
  checkTimes(next.startsAt, next.endsAt);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE change_requests SET title = ?, reason = ?, risk = ?, starts_at = ?, ends_at = ?,
           undo_plan = ?, status = 'draft', requested_by = NULL, requested_at = NULL, decided_by = NULL,
           decided_at = NULL, decision_note = NULL, updated_at = ? WHERE id = ?`,
      )
      .run(
        next.title,
        next.reason,
        next.risk,
        next.startsAt,
        next.endsAt,
        next.undoPlan,
        timestamp(ctx),
        id,
      );
    if (ticketIds !== undefined) saveTickets(ctx, id, ticketIds);
  })();
  return getChangeRequest(ctx, id);
}

/** Deletes a request that was never approved; approved and finished ones stay on record. */
export function deleteChangeRequest(ctx: Ctx, id: string): void {
  const r = getChangeRequest(ctx, id);
  if (r.status === 'approved' || finished(r)) {
    throw new SamError('CONFLICT', `${label(r)} was approved, so it stays on record`);
  }
  ctx.db.prepare('DELETE FROM change_requests WHERE id = ?').run(id);
}

function changeEvent(
  ctx: Ctx,
  r: ChangeRequest,
  type: 'change.approval_requested' | 'change.approval_decided' | 'change.finished',
  properties: Record<string, unknown>,
): void {
  recordEvent(ctx, {
    type,
    // The change is about nobody in particular, like a webhook that was turned off.
    anonymousId: `change:${r.id}`,
    source: 'user',
    properties: { changeId: r.id, number: r.number, title: r.title, ...properties },
  });
}

/** Asks an admin or owner to approve the plan. It needs a time and a way to undo it first. */
export function requestChangeApproval(ctx: Ctx, user: User, id: string): ChangeRequest {
  requirePermission(user, 'write');
  const r = getChangeRequest(ctx, id);
  if (r.status === 'pending') return r;
  if (r.status !== 'draft') {
    throw new SamError('CONFLICT', `${label(r)} was already ${r.status}; change the plan first`);
  }
  if (r.startsAt === null || r.undoPlan === null) {
    throw new SamError(
      'VALIDATION',
      'Say when it is planned and how to undo it before asking for approval',
    );
  }
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE change_requests SET status = 'pending', requested_by = ?, requested_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(user.id, at, at, id);
    changeEvent(ctx, r, 'change.approval_requested', { requestedBy: user.id, by: user.name });
  })();
  return getChangeRequest(ctx, id);
}

const decisionSchema = z
  .object({
    decision: z.enum(['approved', 'rejected']),
    note: z.string().trim().max(2000).nullish(),
  })
  .strict();

/** An admin or owner says yes or no, with an optional note. */
export function decideChangeRequest(
  ctx: Ctx,
  user: User,
  id: string,
  input: z.input<typeof decisionSchema>,
): ChangeRequest {
  requirePermission(user, 'configure');
  const v = parseInput(decisionSchema, input, 'decision');
  const r = getChangeRequest(ctx, id);
  if (r.status !== 'pending') {
    throw new SamError('CONFLICT', `${label(r)} isn't waiting for approval`);
  }
  const note = v.note == null || v.note === '' ? null : v.note;
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE change_requests SET status = ?, decided_by = ?, decided_at = ?, decision_note = ?,
           updated_at = ? WHERE id = ?`,
      )
      .run(v.decision, user.id, at, note, at, id);
    changeEvent(ctx, r, 'change.approval_decided', {
      decision: v.decision,
      requestedBy: r.requestedBy,
      by: user.name,
      ...(note === null ? {} : { note }),
    });
  })();
  return getChangeRequest(ctx, id);
}

const outcomeSchema = z
  .object({
    outcome: z.enum(['done', 'failed']),
    note: z.string().trim().max(2000).nullish(),
  })
  .strict();

/** Records how an approved change went. Nothing unapproved can be marked as done. */
export function finishChangeRequest(
  ctx: Ctx,
  user: User,
  id: string,
  input: z.input<typeof outcomeSchema>,
): ChangeRequest {
  requirePermission(user, 'write');
  const v = parseInput(outcomeSchema, input, 'outcome');
  const r = getChangeRequest(ctx, id);
  if (r.status !== 'approved') {
    throw new SamError('CONFLICT', `${label(r)} needs to be approved before it is carried out`);
  }
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE change_requests SET status = ?, outcome_note = ?, finished_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(v.outcome, v.note == null || v.note === '' ? null : v.note, at, at, id);
    changeEvent(ctx, r, 'change.finished', { outcome: v.outcome, by: user.name });
  })();
  return getChangeRequest(ctx, id);
}
