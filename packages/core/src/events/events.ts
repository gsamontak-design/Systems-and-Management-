import { z } from 'zod';
import { SamError } from '../errors.js';
import { hot, timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';

/**
 * The event log is SAM's single source of truth for "what happened": every CRM change, email
 * open, click, form fill, page view and app event is one append-only row. A contact's
 * timeline, workflow triggers and revenue attribution are all read from it.
 */
export const EVENT_SOURCES = ['system', 'api', 'tracking', 'workflow', 'import', 'user'] as const;
export type EventSource = (typeof EVENT_SOURCES)[number];

export type EventProperties = Record<string, unknown>;

export interface SamEvent {
  id: string;
  type: string;
  contactId: string | null;
  anonymousId: string | null;
  companyId: string | null;
  dealId: string | null;
  occurredAt: string;
  recordedAt: string;
  source: EventSource;
  properties: EventProperties;
}

interface EventRow {
  id: string;
  type: string;
  contact_id: string | null;
  anonymous_id: string | null;
  company_id: string | null;
  deal_id: string | null;
  occurred_at: string;
  recorded_at: string;
  source: EventSource;
  properties: string;
  idempotency_key: string | null;
}

/** Dotted lower_snake names: `email.opened`, `deal.stage_changed`, `app.trial_started`. */
export const EVENT_TYPE_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$/;
const MAX_PROPERTIES_BYTES = 32 * 1024;
const MAX_DEPTH = 6;
/** Events may be stamped slightly in the future to allow for clock drift between devices. */
const MAX_FUTURE_MS = 5 * 60 * 1000;

function depth(value: unknown): number {
  if (value === null || typeof value !== 'object') return 0;
  const children = Array.isArray(value) ? value : Object.values(value);
  return 1 + Math.max(0, ...children.map(depth));
}

const recordSchema = z
  .object({
    type: z.string().regex(EVENT_TYPE_PATTERN, 'must look like "email.opened"'),
    contactId: z.string().min(1).optional(),
    anonymousId: z.string().min(1).max(200).optional(),
    companyId: z.string().min(1).optional(),
    dealId: z.string().min(1).optional(),
    occurredAt: z.iso.datetime({ offset: true }).optional(),
    source: z.enum(EVENT_SOURCES).optional(),
    properties: z.record(z.string(), z.unknown()).optional(),
    idempotencyKey: z.string().min(1).max(200).optional(),
  })
  .strict()
  .refine(
    (v) => [v.contactId, v.anonymousId, v.companyId, v.dealId].some((x) => x !== undefined),
    'an event needs a contact, anonymous visitor, company or deal',
  );

export type RecordEventInput = z.input<typeof recordSchema>;

function fromRow(r: EventRow): SamEvent {
  return {
    id: r.id,
    type: r.type,
    contactId: r.contact_id,
    anonymousId: r.anonymous_id,
    companyId: r.company_id,
    dealId: r.deal_id,
    occurredAt: r.occurred_at,
    recordedAt: r.recorded_at,
    source: r.source,
    properties: JSON.parse(r.properties) as EventProperties,
  };
}

function invalid(message: string): SamError {
  return new SamError('VALIDATION', `Invalid event: ${message}`);
}

function assertExists(
  ctx: Ctx,
  table: 'contacts' | 'companies' | 'deals',
  id: string | undefined,
): void {
  if (id === undefined) return;
  if (ctx.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id) === undefined) {
    throw notFound(
      table
        .slice(0, -1)
        .replace(/^./, (c) => c.toUpperCase())
        .replace('Companie', 'Company'),
      id,
    );
  }
}

/**
 * Appends one event. With an `idempotencyKey`, recording the same event twice (a retried
 * webhook, a double-loaded pixel) returns the first one instead of adding a copy. Events
 * from an anonymous visitor who has since been identified go straight to their contact.
 */
export function recordEvent(ctx: Ctx, input: RecordEventInput): SamEvent {
  const v = parseInput(recordSchema, input, 'event');
  if (v.idempotencyKey !== undefined) {
    const existing = ctx.db
      .prepare('SELECT * FROM events WHERE idempotency_key = ?')
      .get(v.idempotencyKey) as EventRow | undefined;
    if (existing !== undefined) return fromRow(existing);
  }
  let source = v.source ?? 'api';
  let properties = v.properties ?? {};
  if (ctx.origin !== undefined && (source === 'system' || source === 'workflow')) {
    source = 'workflow';
    properties = { ...properties, workflowId: ctx.origin.workflowId };
  }
  if (ctx.past === true) source = 'import';
  const json = JSON.stringify(properties);
  if (Buffer.byteLength(json) > MAX_PROPERTIES_BYTES)
    throw invalid('properties are larger than 32 KB');
  if (depth(properties) > MAX_DEPTH)
    throw invalid(`properties are nested more than ${MAX_DEPTH} deep`);
  const now = ctx.now();
  const occurred = v.occurredAt === undefined ? now : new Date(v.occurredAt);
  if (occurred.getTime() - now.getTime() > MAX_FUTURE_MS)
    throw invalid('occurredAt is in the future');
  assertExists(ctx, 'contacts', v.contactId);
  assertExists(ctx, 'companies', v.companyId);
  assertExists(ctx, 'deals', v.dealId);
  let contactId = v.contactId ?? null;
  if (contactId === null && v.anonymousId !== undefined) {
    const known = ctx.db
      .prepare('SELECT contact_id FROM identities WHERE anonymous_id = ?')
      .get(v.anonymousId) as { contact_id: string } | undefined;
    contactId = known?.contact_id ?? null;
  }
  const row: EventRow = {
    id: ctx.newId(),
    type: v.type,
    contact_id: contactId,
    anonymous_id: v.anonymousId ?? null,
    company_id: v.companyId ?? null,
    deal_id: v.dealId ?? null,
    occurred_at: occurred.toISOString(),
    recorded_at: now.toISOString(),
    source,
    properties: json,
    idempotency_key: v.idempotencyKey ?? null,
  };
  hot(
    ctx,
    `INSERT INTO events (id, type, contact_id, anonymous_id, company_id, deal_id, occurred_at,
         recorded_at, source, properties, idempotency_key)
       VALUES (@id, @type, @contact_id, @anonymous_id, @company_id, @deal_id, @occurred_at,
         @recorded_at, @source, @properties, @idempotency_key)`,
  ).run(row);
  return fromRow(row);
}

export function getEvent(ctx: Ctx, id: string): SamEvent {
  const row = ctx.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow | undefined;
  if (row === undefined) throw notFound('Event', id);
  return fromRow(row);
}

/**
 * Links an anonymous visitor to a contact: their past events move onto the contact's
 * timeline, and future events with that anonymous id go there too.
 * Returns how many past events were linked.
 */
export function identify(ctx: Ctx, anonymousId: string, contactId: string): number {
  if (anonymousId.trim() === '') throw invalid('anonymousId is empty');
  assertExists(ctx, 'contacts', contactId);
  return ctx.db.transaction(() => {
    const existing = ctx.db
      .prepare('SELECT contact_id FROM identities WHERE anonymous_id = ?')
      .get(anonymousId) as { contact_id: string } | undefined;
    if (existing !== undefined && existing.contact_id !== contactId) {
      throw new SamError(
        'CONFLICT',
        `Visitor ${anonymousId} is already linked to another contact`,
        {
          details: { existingId: existing.contact_id },
        },
      );
    }
    if (existing === undefined) {
      ctx.db
        .prepare(
          'INSERT INTO identities (anonymous_id, contact_id, identified_at) VALUES (?, ?, ?)',
        )
        .run(anonymousId, contactId, timestamp(ctx));
    }
    return ctx.db
      .prepare('UPDATE events SET contact_id = ? WHERE anonymous_id = ? AND contact_id IS NULL')
      .run(contactId, anonymousId).changes;
  })();
}

/** Moves every event and visitor link from one contact to another (used by merge). */
export function reassignContactEvents(ctx: Ctx, fromContactId: string, toContactId: string): void {
  ctx.db
    .prepare('UPDATE events SET contact_id = ? WHERE contact_id = ?')
    .run(toContactId, fromContactId);
  ctx.db
    .prepare('UPDATE identities SET contact_id = ? WHERE contact_id = ?')
    .run(toContactId, fromContactId);
}

/** Moves a company's events onto another company (when companies are merged). */
export function reassignCompanyEvents(ctx: Ctx, fromCompanyId: string, toCompanyId: string): void {
  ctx.db
    .prepare('UPDATE events SET company_id = ? WHERE company_id = ?')
    .run(toCompanyId, fromCompanyId);
}

const timelineSchema = z
  .object({
    limit: z.number().int().min(1).max(500).optional(),
    before: z
      .string()
      .regex(/^[^|]+\|[^|]+$/, 'not a timeline cursor')
      .optional(),
    types: z
      .array(z.string().regex(/^[a-z0-9_.*]+$/))
      .min(1)
      .max(50)
      .optional(),
  })
  .strict();
export type TimelineOptions = z.input<typeof timelineSchema>;

export interface TimelinePage {
  items: SamEvent[];
  /** Pass as `before` to load older events; null at the beginning of history. */
  nextCursor: string | null;
}

/**
 * What is only known some time after a call: its price, its recording, and what was typed about
 * it. An event never changes, so these stay with the call and are added when it is shown.
 */
function withCallFacts(ctx: Ctx, items: SamEvent[]): SamEvent[] {
  const ids = items.filter((e) => /^(call|meeting)\./.test(e.type)).map((e) => e.id);
  if (ids.length === 0) return items;
  const facts = new Map(
    (
      ctx.db
        .prepare(
          `SELECT j.value AS id, p.outcome, p.said AS notes, p.cost_micros AS costMicros, p.currency,
             (SELECT min(n.id) FROM call_notes n WHERE n.event_id = j.value) AS callNoteId
           FROM json_each(?) j LEFT JOIN phone_calls p ON p.event_id = j.value`,
        )
        .all(JSON.stringify(ids)) as (Record<string, unknown> & { id: string })[]
    ).map(({ id, ...late }) => [
      id,
      Object.fromEntries(Object.entries(late).filter(([, v]) => v !== null)),
    ]),
  );
  return items.map((e) => ({ ...e, properties: { ...e.properties, ...facts.get(e.id) } }));
}

function timelineFor(
  ctx: Ctx,
  subjectSql: string,
  subjectParams: unknown[],
  options: TimelineOptions,
): TimelinePage {
  const v = parseInput(timelineSchema, options, 'timeline options');
  const limit = v.limit ?? 50;
  const where = [subjectSql];
  const params = [...subjectParams];
  if (v.before !== undefined) {
    const [at, id] = v.before.split('|') as [string, string];
    where.push('(occurred_at < ? OR (occurred_at = ? AND id < ?))');
    params.push(at, at, id);
  }
  if (v.types !== undefined) {
    // "email.*" matches every email event.
    where.push(`(${v.types.map(() => 'type GLOB ?').join(' OR ')})`);
    params.push(...v.types);
  }
  const rows = ctx.db
    .prepare(
      `SELECT * FROM events WHERE ${where.join(' AND ')} ORDER BY occurred_at DESC, id DESC LIMIT ?`,
    )
    .all(...params, limit + 1) as EventRow[];
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: withCallFacts(ctx, page.map(fromRow)),
    nextCursor: rows.length > limit && last !== undefined ? `${last.occurred_at}|${last.id}` : null,
  };
}

/** Everything that happened to one contact, newest first. */
export function contactTimeline(
  ctx: Ctx,
  contactId: string,
  options: TimelineOptions = {},
): TimelinePage {
  assertExists(ctx, 'contacts', contactId);
  return timelineFor(ctx, 'contact_id = ?', [contactId], options);
}

/** A company's own events plus those of every contact at the company, newest first. */
export function companyTimeline(
  ctx: Ctx,
  companyId: string,
  options: TimelineOptions = {},
): TimelinePage {
  assertExists(ctx, 'companies', companyId);
  return timelineFor(
    ctx,
    '(company_id = ? OR contact_id IN (SELECT id FROM contacts WHERE company_id = ?))',
    [companyId, companyId],
    options,
  );
}

export function dealTimeline(
  ctx: Ctx,
  dealId: string,
  options: TimelineOptions = {},
): TimelinePage {
  assertExists(ctx, 'deals', dealId);
  return timelineFor(ctx, 'deal_id = ?', [dealId], options);
}

/** Nothing SAM made up as sample data (see start/sampleData.ts), and no moved-in history. */
const REAL = `source <> 'import' AND NOT EXISTS (SELECT 1 FROM sample_records s
  WHERE s.record_id IN (events.contact_id, events.company_id, events.deal_id))`;

/**
 * Reads events in the order they were recorded, after a cursor (an event id). Workflow
 * triggers use this to process every event exactly once, even across restarts.
 */
export function eventsAfter(ctx: Ctx, afterId: string | null, limit = 500): SamEvent[] {
  const rows = (
    afterId === null
      ? ctx.db.prepare(`SELECT * FROM events WHERE ${REAL} ORDER BY id LIMIT ?`).all(limit)
      : ctx.db
          .prepare(`SELECT * FROM events WHERE id > ? AND ${REAL} ORDER BY id LIMIT ?`)
          .all(afterId, limit)
  ) as EventRow[];
  return rows.map(fromRow);
}
