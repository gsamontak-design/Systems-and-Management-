import { z } from 'zod';
import { SamError } from '../errors.js';
import { whoCoversName } from '../team/away.js';
import { getCompany } from '../crm/companies.js';
import { getContact } from '../crm/contacts.js';
import { checkOwner, nextInTurn } from '../crm/owners.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { madeByAi } from '../crm/history.js';
import { DEFAULT_PAGE_SIZE, toPage, type Page } from '../crm/pagination.js';
import { notFound, parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { contactForEmail } from '../inbound/inbound.js';
import { getSettings } from '../settings/settings.js';
import { addWorkingMinutes, closedDates, workingMinutesBetween } from './hours.js';
import { applyCustomValues } from '../crm/customFields.js';
import { adaptTicketPlan } from './ticketPlans.js';
import { fieldsForType, getTicketType } from './ticketTypes.js';

/**
 * Tickets: customer questions and problems, from any channel, worked until solved. Each has
 * a priority with service targets (first reply and resolution), counted in business hours
 * and paused while waiting on the customer.
 */
export const TICKET_STATUSES = ['new', 'open', 'pending', 'solved', 'closed'] as const;
export const TICKET_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export const TICKET_CHANNELS = ['email', 'chat', 'sms', 'form', 'phone', 'manual'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];
export type TicketPriority = (typeof TICKET_PRIORITIES)[number];
export type TicketChannel = (typeof TICKET_CHANNELS)[number];

export interface Ticket {
  id: string;
  number: number;
  subject: string;
  status: TicketStatus;
  priority: TicketPriority;
  channel: TicketChannel;
  contactId: string | null;
  companyId: string | null;
  assignee: string | null;
  tags: string[];
  sourceRef: string | null;
  firstResponseDueAt: string | null;
  resolutionDueAt: string | null;
  firstRespondedAt: string | null;
  firstResponseBreachedAt: string | null;
  resolutionBreachedAt: string | null;
  pendingSince: string | null;
  solvedAt: string | null;
  closedAt: string | null;
  /** Set when this ticket was a duplicate, merged into (and carried on by) another ticket. */
  mergedInto: string | null;
  /** The item of equipment it is about, if any. */
  assetId: string | null;
  /** The main ticket for the same problem, when this one is a report of it. */
  problemId: string | null;
  /** The kind of ticket, which decides the details it asks for (see ticketTypes.ts). */
  typeId: string | null;
  /** Which AI made it (and who approved that), or null when people did. */
  madeByAi: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TicketMessage {
  id: string;
  ticketId: string;
  /** customer: from the customer; reply: to the customer; note: only the team sees it. */
  kind: 'customer' | 'reply' | 'note';
  author: string | null;
  body: string;
  createdAt: string;
}

interface TicketRow {
  id: string;
  number: number;
  subject: string;
  status: TicketStatus;
  priority: TicketPriority;
  channel: TicketChannel;
  contact_id: string | null;
  company_id: string | null;
  assignee: string | null;
  tags: string;
  source_ref: string | null;
  first_response_due_at: string | null;
  resolution_due_at: string | null;
  first_responded_at: string | null;
  first_response_breached_at: string | null;
  resolution_breached_at: string | null;
  pending_since: string | null;
  solved_at: string | null;
  closed_at: string | null;
  merged_into: string | null;
  asset_id: string | null;
  problem_id: string | null;
  type_id: string | null;
  made_by_ai: string | null;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  ticket_id: string;
  kind: TicketMessage['kind'];
  author: string | null;
  body: string;
  created_at: string;
}

const fromRow = (r: TicketRow): Ticket => ({
  id: r.id,
  number: r.number,
  subject: r.subject,
  status: r.status,
  priority: r.priority,
  channel: r.channel,
  contactId: r.contact_id,
  companyId: r.company_id,
  assignee: r.assignee,
  tags: JSON.parse(r.tags) as string[],
  sourceRef: r.source_ref,
  firstResponseDueAt: r.first_response_due_at,
  resolutionDueAt: r.resolution_due_at,
  firstRespondedAt: r.first_responded_at,
  firstResponseBreachedAt: r.first_response_breached_at,
  resolutionBreachedAt: r.resolution_breached_at,
  pendingSince: r.pending_since,
  solvedAt: r.solved_at,
  closedAt: r.closed_at,
  mergedInto: r.merged_into,
  assetId: r.asset_id,
  problemId: r.problem_id,
  typeId: r.type_id,
  madeByAi: r.made_by_ai,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const messageFromRow = (r: MessageRow): TicketMessage => ({
  id: r.id,
  ticketId: r.ticket_id,
  kind: r.kind,
  author: r.author,
  body: r.body,
  createdAt: r.created_at,
});

// ---- Service targets --------------------------------------------------------------------

const target = z
  .object({
    firstResponseHours: z.number().positive().max(2000),
    resolutionHours: z.number().positive().max(10_000),
  })
  .strict()
  .refine((t) => t.resolutionHours >= t.firstResponseHours, {
    error: 'resolution can not be due before the first reply',
  });
const policySchema = z
  .object({ low: target, normal: target, high: target, urgent: target })
  .strict();
export type ServicePolicy = z.infer<typeof policySchema>;

/** Common targets for a small business, counted in business hours when they are set. */
export const DEFAULT_SERVICE_POLICY: ServicePolicy = {
  urgent: { firstResponseHours: 1, resolutionHours: 8 },
  high: { firstResponseHours: 4, resolutionHours: 24 },
  normal: { firstResponseHours: 8, resolutionHours: 48 },
  low: { firstResponseHours: 24, resolutionHours: 120 },
};
const POLICY_KEY = 'service_policy';

export function getServicePolicy(ctx: Ctx): ServicePolicy {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(POLICY_KEY) as
    { value: string } | undefined;
  return row === undefined ? DEFAULT_SERVICE_POLICY : policySchema.parse(JSON.parse(row.value));
}

export function saveServicePolicy(ctx: Ctx, input: ServicePolicy): ServicePolicy {
  const v = parseInput(policySchema, input, 'service targets');
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(POLICY_KEY, JSON.stringify(v));
  return v;
}

function clock(ctx: Ctx) {
  const settings = getSettings(ctx);
  const hours = settings?.businessHours;
  const tz = settings?.timezone ?? 'UTC';
  const closed = closedDates(settings);
  return {
    add: (from: Date, h: number) => addWorkingMinutes(from, Math.round(h * 60), hours, tz, closed),
    between: (from: Date, to: Date) => workingMinutesBetween(from, to, hours, tz, closed),
  };
}

function dueTimes(ctx: Ctx, priority: TicketPriority, from: Date) {
  const t = getServicePolicy(ctx)[priority];
  const c = clock(ctx);
  return {
    firstResponse: c.add(from, t.firstResponseHours).toISOString(),
    resolution: c.add(from, t.resolutionHours).toISOString(),
  };
}

// ---- Assignment rules -------------------------------------------------------------------

const ruleSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    /** Matches when the subject or first message contains any of these words (any case). */
    words: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
    channels: z.array(z.enum(TICKET_CHANNELS)).min(1).max(6).optional(),
    priorities: z.array(z.enum(TICKET_PRIORITIES)).min(1).max(4).optional(),
    /** Who gets the ticket; with more than one, they take turns. */
    userIds: z.array(z.string().min(1)).min(1).max(100),
  })
  .strict();
const rulesSchema = z.array(ruleSchema).max(20);
export type TicketRule = z.infer<typeof ruleSchema>;
const RULES_KEY = 'ticket_rules';

function storedRules(ctx: Ctx): (TicketRule & { next: number })[] {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(RULES_KEY) as
    { value: string } | undefined;
  return row === undefined ? [] : (JSON.parse(row.value) as (TicketRule & { next: number })[]);
}

function storeRules(ctx: Ctx, rules: (TicketRule & { next: number })[]): void {
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(RULES_KEY, JSON.stringify(rules));
}

/** Who new tickets go to, checked in order; the first rule that matches decides. */
export function getTicketRules(ctx: Ctx): TicketRule[] {
  return storedRules(ctx).map(({ next: _next, ...rule }) => rule);
}

export function saveTicketRules(ctx: Ctx, input: unknown): TicketRule[] {
  const rules = parseInput(rulesSchema, input, 'assignment rules');
  for (const r of rules) for (const id of r.userIds) checkOwner(ctx, id);
  storeRules(
    ctx,
    rules.map((r) => ({ ...r, userIds: [...new Set(r.userIds)], next: 0 })),
  );
  return getTicketRules(ctx);
}

/** The team member a new ticket goes to by the rules (taking turns), or null if none match. */
function assignByRules(
  ctx: Ctx,
  t: { subject: string; body: string; channel: TicketChannel; priority: TicketPriority },
): { name: string; rule: string | null } | null {
  const rules = storedRules(ctx);
  const text = `${t.subject} ${t.body}`.toLowerCase();
  for (const rule of rules) {
    if (rule.channels !== undefined && !rule.channels.includes(t.channel)) continue;
    if (rule.priorities !== undefined && !rule.priorities.includes(t.priority)) continue;
    if (rule.words !== undefined && !rule.words.some((w) => text.includes(w.toLowerCase()))) {
      continue;
    }
    const turn = nextInTurn(ctx, rule.userIds, rule.next);
    if (turn === null) continue;
    rule.next = turn.next;
    storeRules(ctx, rules);
    const user = ctx.db.prepare('SELECT name FROM users WHERE id = ?').get(turn.id) as {
      name: string;
    };
    return { name: user.name, rule: rule.name ?? null };
  }
  return null;
}

// ---- Tickets ----------------------------------------------------------------------------

const tags = z.array(z.string().trim().min(1).max(50)).max(20);
const createSchema = z
  .object({
    subject: z.string().trim().min(1).max(300),
    body: z.string().trim().min(1).max(50_000).optional(),
    /** Who wrote the body. "team": SAM or the team did (it still waits for a first reply). */
    bodyFrom: z.enum(['customer', 'team']).optional(),
    priority: z.enum(TICKET_PRIORITIES).optional(),
    channel: z.enum(TICKET_CHANNELS).optional(),
    contactId: z.string().min(1).optional(),
    /** Finds or creates the contact by email when there is no contactId. */
    email: z.email().optional(),
    companyId: z.string().min(1).optional(),
    assignee: z.string().trim().min(1).max(200).optional(),
    tags: tags.optional(),
    /** Where it came from (e.g. "chat:abc"); a second ticket from the same place is refused. */
    sourceRef: z.string().min(1).max(300).optional(),
    typeId: z.string().min(1).nullish(),
    /** Own fields. */
    custom: z.record(z.string(), z.unknown()).optional(),
    /** The equipment it is about; without a customer given, it is for whose equipment it is. */
    assetId: z.string().min(1).nullish(),
  })
  .strict();
export type CreateTicketInput = z.input<typeof createSchema>;

export function getTicket(ctx: Ctx, id: string): Ticket {
  const row = ctx.db.prepare('SELECT * FROM tickets WHERE id = ?').get(id) as TicketRow | undefined;
  if (row === undefined) throw notFound('Ticket', id);
  return fromRow(row);
}

export function findTicketByNumber(ctx: Ctx, number: number): Ticket | null {
  const row = ctx.db.prepare('SELECT * FROM tickets WHERE number = ?').get(number) as
    TicketRow | undefined;
  return row === undefined ? null : fromRow(row);
}

export function findTicketBySource(ctx: Ctx, sourceRef: string): Ticket | null {
  const row = ctx.db.prepare('SELECT * FROM tickets WHERE source_ref = ?').get(sourceRef) as
    TicketRow | undefined;
  return row === undefined ? null : fromRow(row);
}

function ticketEvent(ctx: Ctx, t: Ticket, type: string, extra: Record<string, unknown> = {}) {
  if (t.contactId === null) return;
  recordEvent(ctx, {
    type,
    contactId: t.contactId,
    source: 'system',
    properties: {
      ticketId: t.id,
      number: t.number,
      subject: t.subject,
      priority: t.priority,
      ...extra,
    },
  });
}

function assetOwner(ctx: Ctx, id: string) {
  const row = ctx.db.prepare('SELECT contact_id, company_id FROM assets WHERE id = ?').get(id) as
    { contact_id: string | null; company_id: string | null } | undefined;
  if (row === undefined) throw notFound('Equipment', id);
  return row;
}

export function createTicket(ctx: Ctx, input: CreateTicketInput): Ticket {
  const v = parseInput(createSchema, input, 'ticket');
  return ctx.db.transaction(() => {
    if (v.sourceRef !== undefined) {
      const existing = findTicketBySource(ctx, v.sourceRef);
      if (existing !== null) {
        throw new SamError('CONFLICT', `Ticket #${String(existing.number)} already covers this`, {
          details: { existingId: existing.id },
        });
      }
    }
    const typeId = v.typeId == null ? null : getTicketType(ctx, v.typeId).id;
    const custom =
      v.custom === undefined
        ? {}
        : applyCustomValues(ctx, 'ticket', {}, v.custom, null, fieldsForType(ctx, typeId));
    const asset = v.assetId == null ? null : assetOwner(ctx, v.assetId);
    const forAsset = v.contactId === undefined && v.email === undefined ? asset : null;
    let contactId = v.contactId ?? forAsset?.contact_id ?? null;
    if (contactId !== null) getContact(ctx, contactId);
    else if (v.email !== undefined) contactId = contactForEmail(ctx, v.email, {}, 'ticket').id;
    let companyId = v.companyId ?? forAsset?.company_id ?? null;
    if (companyId !== null) getCompany(ctx, companyId);
    else if (contactId !== null) companyId = getContact(ctx, contactId).companyId;
    const now = ctx.now();
    const priority = v.priority ?? 'normal';
    const channel = v.channel ?? 'manual';
    const routed =
      v.assignee === undefined
        ? assignByRules(ctx, { subject: v.subject, body: v.body ?? '', channel, priority })
        : null;
    const due = dueTimes(ctx, priority, now);
    const next = ctx.db
      .prepare('SELECT coalesce(max(number), 1000) + 1 AS n FROM tickets WHERE number > 1000')
      .get() as {
      n: number;
    };
    const id = ctx.newId();
    const at = now.toISOString();
    ctx.db
      .prepare(
        `INSERT INTO tickets (id, number, subject, status, priority, channel, contact_id, company_id, assignee, tags,
           source_ref, first_response_due_at, resolution_due_at, made_by_ai, type_id, custom, asset_id, created_at, updated_at)
         VALUES (?, ?, ?, 'new', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        next.n,
        v.subject,
        priority,
        channel,
        contactId,
        companyId,
        v.assignee === undefined ? (routed?.name ?? null) : whoCoversName(ctx, v.assignee),
        JSON.stringify(v.tags ?? []),
        v.sourceRef ?? null,
        due.firstResponse,
        due.resolution,
        madeByAi(ctx),
        typeId,
        JSON.stringify(custom),
        v.assetId ?? null,
        at,
        at,
      );
    if (v.body !== undefined) {
      const kind = v.bodyFrom === 'team' ? 'reply' : 'customer';
      insertMessage(ctx, id, kind, null, v.body, null, at);
    }
    adaptTicketPlan(ctx, id);
    const t = getTicket(ctx, id);
    ticketEvent(ctx, t, 'ticket.created', { channel: t.channel });
    if (routed !== null)
      ticketEvent(ctx, t, 'ticket.assigned', { assignee: routed.name, rule: routed.rule });
    return t;
  })();
}

const updateSchema = z
  .object({
    subject: z.string().trim().min(1).max(300).optional(),
    status: z.enum(TICKET_STATUSES).optional(),
    priority: z.enum(TICKET_PRIORITIES).optional(),
    assignee: z.string().trim().min(1).max(200).nullable().optional(),
    tags: tags.optional(),
    companyId: z.string().min(1).nullable().optional(),
    typeId: z.string().min(1).nullable().optional(),
  })
  .strict();
export type UpdateTicketInput = z.input<typeof updateSchema>;

/**
 * Changes a ticket. Changing priority resets its targets from when it was opened. Waiting
 * on the customer ("pending") pauses the resolution target; it resumes when work does.
 */
export function updateTicket(ctx: Ctx, id: string, patch: UpdateTicketInput): Ticket {
  const v = parseInput(updateSchema, patch, 'ticket change');
  return ctx.db.transaction(() => {
    const before = getTicket(ctx, id);
    if (v.companyId != null) getCompany(ctx, v.companyId);
    if (v.typeId != null) getTicketType(ctx, v.typeId);
    const now = ctx.now();
    const at = now.toISOString();
    const next = { ...before };
    if (v.subject !== undefined) next.subject = v.subject;
    if (v.assignee !== undefined) next.assignee = v.assignee;
    if (v.tags !== undefined) next.tags = v.tags;
    if (v.companyId !== undefined) next.companyId = v.companyId;
    if (v.typeId !== undefined) next.typeId = v.typeId;
    if (v.priority !== undefined && v.priority !== before.priority) {
      next.priority = v.priority;
      const due = dueTimes(ctx, v.priority, new Date(before.createdAt));
      next.firstResponseDueAt = due.firstResponse;
      const paused = pausedSoFar(ctx, before, now);
      next.resolutionDueAt = clock(ctx)
        .add(new Date(due.resolution), paused / 60)
        .toISOString();
    }
    if (v.status !== undefined && v.status !== before.status) {
      applyStatus(ctx, next, v.status, now);
    }
    ctx.db
      .prepare(
        `UPDATE tickets SET subject = ?, status = ?, priority = ?, assignee = ?, tags = ?, company_id = ?,
           first_response_due_at = ?, resolution_due_at = ?, pending_since = ?, solved_at = ?, closed_at = ?,
           updated_at = ?, type_id = ? WHERE id = ?`,
      )
      .run(
        next.subject,
        next.status,
        next.priority,
        next.assignee,
        JSON.stringify(next.tags),
        next.companyId,
        next.firstResponseDueAt,
        next.resolutionDueAt,
        next.pendingSince,
        next.solvedAt,
        next.closedAt,
        at,
        next.typeId,
        id,
      );
    adaptTicketPlan(ctx, id);
    const after = getTicket(ctx, id);
    if (after.status !== before.status) {
      ticketEvent(ctx, after, `ticket.${after.status}`, { from: before.status });
    }
    if (after.assignee !== null && after.assignee !== before.assignee) {
      ticketEvent(ctx, after, 'ticket.assigned', { assignee: after.assignee, rule: null });
    }
    return after;
  })();
}

/** Working minutes the ticket has spent waiting on the customer, up to `now`. */
function pausedSoFar(ctx: Ctx, t: Ticket, now: Date): number {
  return t.pendingSince === null ? 0 : clock(ctx).between(new Date(t.pendingSince), now);
}

/** Moves a ticket (in memory) to a new status, keeping its timestamps right. */
function applyStatus(ctx: Ctx, t: Ticket, status: TicketStatus, now: Date): void {
  const at = now.toISOString();
  // Leaving "pending": the time spent waiting on the customer doesn't count.
  if (t.pendingSince !== null && status !== 'pending') {
    const paused = pausedSoFar(ctx, t, now);
    if (t.resolutionDueAt !== null && paused > 0) {
      t.resolutionDueAt = clock(ctx)
        .add(new Date(t.resolutionDueAt), paused / 60)
        .toISOString();
    }
    t.pendingSince = null;
  }
  if (status === 'pending' && t.pendingSince === null) t.pendingSince = at;
  if (status === 'solved' || status === 'closed') t.solvedAt = t.solvedAt ?? at;
  else t.solvedAt = null;
  t.closedAt = status === 'closed' ? at : null;
  t.status = status;
}

function insertMessage(
  ctx: Ctx,
  ticketId: string,
  kind: TicketMessage['kind'],
  author: string | null,
  body: string,
  externalId: string | null,
  at: string,
): string {
  const id = ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO ticket_messages (id, ticket_id, kind, author, body, external_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ticketId, kind, author, body, externalId, at);
  return id;
}

function getTicketMessage(ctx: Ctx, id: string): TicketMessage {
  return messageFromRow(
    ctx.db.prepare('SELECT * FROM ticket_messages WHERE id = ?').get(id) as MessageRow,
  );
}

export function ticketMessages(ctx: Ctx, ticketId: string): TicketMessage[] {
  getTicket(ctx, ticketId);
  return (
    ctx.db
      .prepare('SELECT * FROM ticket_messages WHERE ticket_id = ? ORDER BY created_at, rowid')
      .all(ticketId) as MessageRow[]
  ).map(messageFromRow);
}

const bodySchema = z.string().trim().min(1).max(50_000);

/**
 * Something the customer sent about a ticket. A solved or pending ticket opens again.
 * With an `externalId` (the email or chat message id), the same message is added once.
 */
export function addCustomerMessage(
  ctx: Ctx,
  ticketId: string,
  input: { body: string; externalId?: string; at?: Date },
): TicketMessage {
  const body = parseInput(bodySchema, input.body, 'message');
  return ctx.db.transaction(() => {
    if (input.externalId !== undefined) {
      const seen = ctx.db
        .prepare('SELECT * FROM ticket_messages WHERE external_id = ?')
        .get(input.externalId) as MessageRow | undefined;
      if (seen !== undefined) return messageFromRow(seen);
    }
    let t = getTicket(ctx, ticketId);
    // A merged duplicate carries on in the ticket it was merged into.
    while (t.mergedInto !== null) t = getTicket(ctx, t.mergedInto);
    const at = (input.at ?? ctx.now()).toISOString();
    const id = insertMessage(ctx, t.id, 'customer', null, body, input.externalId ?? null, at);
    if (t.status === 'pending' || t.status === 'solved' || t.status === 'closed') {
      // Anything new from the customer opens the ticket again.
      updateTicket(ctx, t.id, { status: 'open' });
    } else {
      ctx.db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(timestamp(ctx), t.id);
    }
    return getTicketMessage(ctx, id);
  })();
}

/**
 * The team's answer (or an internal note). The first answer meets the first-reply target.
 * Delivering it to the customer is the channel's job (see sendTicketReply for email).
 */
export function replyToTicket(
  ctx: Ctx,
  ticketId: string,
  input: { body: string; author?: string; internal?: boolean; status?: TicketStatus },
): TicketMessage {
  const body = parseInput(bodySchema, input.body, 'reply');
  return ctx.db.transaction(() => {
    const t = getTicket(ctx, ticketId);
    const at = timestamp(ctx);
    const kind = input.internal === true ? 'note' : 'reply';
    const id = insertMessage(ctx, t.id, kind, input.author ?? null, body, null, at);
    if (kind === 'reply') {
      if (t.firstRespondedAt === null) {
        ctx.db.prepare('UPDATE tickets SET first_responded_at = ? WHERE id = ?').run(at, t.id);
      }
      ticketEvent(ctx, t, 'ticket.replied', { messageId: id });
    }
    const status = input.status ?? (t.status === 'new' ? 'open' : undefined);
    if (status !== undefined && status !== t.status) updateTicket(ctx, t.id, { status });
    else ctx.db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(at, t.id);
    return getTicketMessage(ctx, id);
  })();
}

/**
 * Merges a duplicate ticket into the primary one (like HubSpot's "Merge"): its messages and
 * notes (kept in time order), tags, sent emails and survey answers move to the primary, and
 * the duplicate is closed with a note pointing to the primary. Events stay on the timeline as
 * they happened (they can never change); a "ticket.merged" event records the merge.
 * Tickets of different customers merge only when `force` is set.
 */
export function mergeTickets(
  ctx: Ctx,
  primaryId: string,
  duplicateId: string,
  options: { force?: boolean; author?: string } = {},
): Ticket {
  return ctx.db.transaction(() => {
    const primary = getTicket(ctx, primaryId);
    const dup = getTicket(ctx, duplicateId);
    const num = (t: Ticket) => `#${String(t.number)}`;
    if (primary.id === dup.id) {
      throw new SamError('VALIDATION', 'A ticket can not be merged into itself');
    }
    if (primary.mergedInto !== null || primary.status === 'closed') {
      throw new SamError('CONFLICT', `Ticket ${num(primary)} is closed; pick an open ticket`);
    }
    if (dup.mergedInto !== null) {
      throw new SamError('CONFLICT', `Ticket ${num(dup)} was already merged`);
    }
    if (primary.contactId !== dup.contactId && options.force !== true) {
      throw new SamError(
        'CONFLICT',
        `Tickets ${num(primary)} and ${num(dup)} are from different customers`,
        { details: { needsForce: true } },
      );
    }
    for (const table of [
      'ticket_messages',
      'messages',
      'survey_responses',
      'files',
      'time_entries',
    ]) {
      ctx.db
        .prepare(`UPDATE ${table} SET ticket_id = ? WHERE ticket_id = ?`)
        .run(primary.id, dup.id);
    }
    // The duplicate's checklist follows the primary's own steps.
    ctx.db
      .prepare(
        `UPDATE ticket_steps SET ticket_id = @to, position = position +
           (SELECT coalesce(max(position), 0) FROM ticket_steps WHERE ticket_id = @to)
         WHERE ticket_id = @from`,
      )
      .run({ to: primary.id, from: dup.id });
    moveLinks(ctx, primary, dup);
    ctx.db
      .prepare('UPDATE field_jobs SET ticket_id = ? WHERE ticket_id = ?')
      .run(primary.id, dup.id);
    ctx.db
      .prepare('UPDATE caller_checks SET ticket_id = ? WHERE ticket_id = ?')
      .run(primary.id, dup.id);
    ctx.db
      .prepare('UPDATE OR IGNORE major_problems SET ticket_id = ? WHERE ticket_id = ?')
      .run(primary.id, dup.id);
    // Change requests about the duplicate are about the primary now (once, if about both).
    ctx.db
      .prepare('UPDATE OR IGNORE change_request_tickets SET ticket_id = ? WHERE ticket_id = ?')
      .run(primary.id, dup.id);
    ctx.db.prepare('DELETE FROM change_request_tickets WHERE ticket_id = ?').run(dup.id);
    const tags = [...new Set([...primary.tags, ...dup.tags])].slice(0, 20);
    if (tags.length !== primary.tags.length) updateTicket(ctx, primary.id, { tags });
    if (dup.status !== 'closed') updateTicket(ctx, dup.id, { status: 'closed' });
    const at = timestamp(ctx);
    const author = options.author ?? null;
    ctx.db.prepare('UPDATE tickets SET merged_into = ? WHERE id = ?').run(primary.id, dup.id);
    insertMessage(ctx, dup.id, 'note', author, `Merged into ticket ${num(primary)}.`, null, at);
    insertMessage(
      ctx,
      primary.id,
      'note',
      author,
      `Ticket ${num(dup)} was merged into this one.`,
      null,
      at,
    );
    // The kept ticket takes the duplicate's equipment if it had none.
    ctx.db
      .prepare('UPDATE tickets SET updated_at = ?, asset_id = coalesce(asset_id, ?) WHERE id = ?')
      .run(at, dup.assetId, primary.id);
    const after = getTicket(ctx, primary.id);
    ticketEvent(ctx, after, 'ticket.merged', { mergedTicketId: dup.id, mergedNumber: dup.number });
    return after;
  })();
}

/**
 * Keeps linked tickets right when `dup` is merged into `primary`: its reports move to the
 * primary (or to the main ticket the primary reports to), and nothing stays linked to `dup`.
 */
function moveLinks(ctx: Ctx, primary: Ticket, dup: Ticket): void {
  const set = ctx.db.prepare('UPDATE tickets SET problem_id = ? WHERE id = ?');
  const own = primary.problemId === dup.id ? null : primary.problemId;
  set.run(own, primary.id);
  set.run(null, dup.id);
  ctx.db
    .prepare('UPDATE tickets SET problem_id = ? WHERE problem_id = ?')
    .run(own ?? primary.id, dup.id);
  // The primary takes over the duplicate's link when it has none and is not a main ticket.
  if (own === null && dup.problemId !== null && dup.problemId !== primary.id) {
    const isMain = ctx.db.prepare('SELECT 1 FROM tickets WHERE problem_id = ?').get(primary.id);
    if (isMain === undefined) set.run(dup.problemId, primary.id);
  }
}

const listSchema = z
  .object({
    status: z.array(z.enum(TICKET_STATUSES)).min(1).optional(),
    priority: z.enum(TICKET_PRIORITIES).optional(),
    assignee: z.string().min(1).nullable().optional(),
    contactId: z.string().min(1).optional(),
    assetId: z.string().min(1).optional(),
    /** Reports linked to this main ticket. */
    problemId: z.string().min(1).optional(),
    typeId: z.string().min(1).optional(),
    tag: z.string().min(1).optional(),
    /** Only those whose customer the AI thinks is upset or angry (ticketMood.ts). */
    upset: z.boolean().optional(),
    limit: z.number().int().min(1).max(500).optional(),
    after: z.string().min(1).optional(),
  })
  .strict();

/** Tickets, most urgent first (the soonest resolution target), then oldest. */
export function listTickets(ctx: Ctx, query: z.input<typeof listSchema> = {}): Page<Ticket> {
  const q = parseInput(listSchema, query, 'ticket search');
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (q.status !== undefined) {
    where.push(`status IN (${q.status.map(() => '?').join(', ')})`);
    params.push(...q.status);
  }
  if (q.priority !== undefined) {
    where.push('priority = ?');
    params.push(q.priority);
  }
  if (q.assignee === null) where.push('assignee IS NULL');
  else if (q.assignee !== undefined) {
    where.push('assignee = ?');
    params.push(q.assignee);
  }
  if (q.contactId !== undefined) {
    where.push('contact_id = ?');
    params.push(q.contactId);
  }
  if (q.assetId !== undefined) {
    where.push('asset_id = ?');
    params.push(q.assetId);
  }
  if (q.problemId !== undefined) {
    where.push('problem_id = ?');
    params.push(q.problemId);
  }
  if (q.typeId !== undefined) {
    where.push('type_id = ?');
    params.push(q.typeId);
  }
  if (q.tag !== undefined) {
    where.push('EXISTS (SELECT 1 FROM json_each(tags) WHERE lower(value) = lower(?))');
    params.push(q.tag);
  }
  if (q.upset === true) {
    where.push(
      "id IN (SELECT ticket_id FROM ticket_hints WHERE mood IN ('upset', 'angry') AND dismissed = 0)",
    );
  }
  const sortKey = "coalesce(resolution_due_at, '9999') || '|' || id";
  if (q.after !== undefined) {
    const cursor = ctx.db
      .prepare(`SELECT ${sortKey} AS k FROM tickets WHERE id = ?`)
      .get(q.after) as { k: string } | undefined;
    if (cursor === undefined) throw new SamError('VALIDATION', 'The page cursor is not valid');
    where.push(`${sortKey} > ?`);
    params.push(cursor.k);
  }
  const limit = q.limit ?? DEFAULT_PAGE_SIZE;
  const rows = ctx.db
    .prepare(
      `SELECT * FROM tickets ${where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`}
       ORDER BY ${sortKey} LIMIT ?`,
    )
    .all(...params, limit + 1) as TicketRow[];
  return toPage(rows, limit, fromRow);
}

/**
 * Marks tickets that have missed a target, once each, and records `ticket.sla_breached`
 * on the customer's timeline (workflows can react, e.g. tell a manager). Run it often.
 */
export function checkServiceTargets(ctx: Ctx): Ticket[] {
  const now = timestamp(ctx);
  const late = ctx.db
    .prepare(
      `SELECT * FROM tickets WHERE status IN ('new', 'open', 'pending') AND (
         (first_responded_at IS NULL AND first_response_breached_at IS NULL AND first_response_due_at <= ?)
         OR (status != 'pending' AND resolution_breached_at IS NULL AND resolution_due_at <= ?))`,
    )
    .all(now, now) as TicketRow[];
  return late.map((row) =>
    ctx.db.transaction(() => {
      const t = fromRow(row);
      const missed: string[] = [];
      if (
        t.firstRespondedAt === null &&
        t.firstResponseBreachedAt === null &&
        t.firstResponseDueAt !== null &&
        t.firstResponseDueAt <= now
      ) {
        ctx.db
          .prepare('UPDATE tickets SET first_response_breached_at = ? WHERE id = ?')
          .run(now, t.id);
        missed.push('first_response');
      }
      if (
        t.status !== 'pending' &&
        t.resolutionBreachedAt === null &&
        t.resolutionDueAt !== null &&
        t.resolutionDueAt <= now
      ) {
        ctx.db.prepare('UPDATE tickets SET resolution_breached_at = ? WHERE id = ?').run(now, t.id);
        missed.push('resolution');
      }
      const after = getTicket(ctx, t.id);
      ticketEvent(ctx, after, 'ticket.sla_breached', { missed });
      return after;
    })(),
  );
}

/** What the public API's description is made from. */
export const ticketSchemas = { create: createSchema, update: updateSchema, list: listSchema };
