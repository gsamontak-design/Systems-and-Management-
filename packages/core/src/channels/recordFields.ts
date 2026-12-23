import type { Ctx } from '../crm/context.js';
import { listCustomFields } from '../crm/customFields.js';
import { formatMoney } from '../revenue/money.js';
import { SamError } from '../errors.js';

/**
 * Details of a deal or a ticket inside an email, such as {{deal.name}} or {{ticket.number}}.
 * Which one is used: the one chosen when sending, else the one that started the automation,
 * else the person's newest open one. Someone without any gets the fallbacks written in the
 * email; when a detail has no fallback, the email isn't sent to them.
 */
const DEAL = ['deal.name', 'deal.amount', 'deal.stage', 'deal.closeDate'];
const TICKET = ['ticket.number', 'ticket.subject', 'ticket.status'];
const STATUS: Record<string, string> = {
  new: 'new',
  open: 'open',
  pending: 'waiting for you',
  solved: 'solved',
  closed: 'closed',
};

/** "3 Dec 2026", as documents.ts writes it (which sends emails itself, so it can't be used here). */
const dayWords = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });

export function recordFieldNames(ctx: Ctx): string[] {
  return [
    ...DEAL,
    ...listCustomFields(ctx, 'deal').map((d) => `deal.custom.${d.key}`),
    ...TICKET,
    ...listCustomFields(ctx, 'ticket').map((d) => `ticket.custom.${d.key}`),
  ];
}

const TAG = /\{\{\s*((deal|ticket)\.[a-zA-Z0-9_.-]+)\s*(\|\s*[^}]*?\s*)?\}\}/g;

/** The deal and ticket details a text uses, each once. */
export const recordTags = (text: string): string[] => [
  ...new Set([...text.matchAll(TAG)].map((m) => m[1] ?? '')),
];

/** Left out or null: their newest open one. Empty text: none, so the fallbacks are used. */
export interface RecordChoice {
  dealId?: string | null | undefined;
  ticketId?: string | null | undefined;
}

export interface UsedRecord {
  id: string;
  name: string;
}

export interface RecordValues {
  values: Record<string, string>;
  deal: UsedRecord | null;
  ticket: UsedRecord | null;
  /** Why the email can't be filled in for this person, or null. */
  problem: string | null;
}

interface DealRow {
  id: string;
  name: string;
  amount_cents: number | null;
  currency: string;
  close_date: string | null;
  custom: string;
  stage: string;
}

const THEIRS = `(d.contact_id = @contactId OR EXISTS (SELECT 1 FROM deal_contacts x
  WHERE x.deal_id = d.id AND x.contact_id = @contactId)) AND d.archived_at IS NULL`;

function findDeal(ctx: Ctx, contactId: string, chosen: string | null): DealRow | undefined {
  const pick = chosen === null ? "s.outcome = 'open'" : 'd.id = @chosen';
  return ctx.db
    .prepare(
      `SELECT d.id, d.name, d.amount_cents, d.currency, d.close_date, d.custom, s.name AS stage
       FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id
       WHERE ${THEIRS} AND ${pick} ORDER BY d.created_at DESC, d.id DESC LIMIT 1`,
    )
    .get({ contactId, ...(chosen === null ? {} : { chosen }) }) as DealRow | undefined;
}

interface TicketRow {
  id: string;
  number: number;
  subject: string;
  status: string;
  custom: string;
}

function findTicket(ctx: Ctx, contactId: string, chosen: string | null): TicketRow | undefined {
  const pick = chosen === null ? "status IN ('new', 'open', 'pending')" : 'id = @chosen';
  return ctx.db
    .prepare(
      `SELECT id, number, subject, status, custom FROM tickets
       WHERE contact_id = @contactId AND ${pick} ORDER BY created_at DESC, number DESC LIMIT 1`,
    )
    .get({ contactId, ...(chosen === null ? {} : { chosen }) }) as TicketRow | undefined;
}

/** The deals and tickets of a person an email could be about, the one used by itself first. */
export function emailRecords(
  ctx: Ctx,
  contactId: string,
): { deals: UsedRecord[]; tickets: UsedRecord[] } {
  const deals = ctx.db
    .prepare(
      `SELECT d.id, d.name || ' (' || s.name || ')' AS name FROM deals d
       JOIN pipeline_stages s ON s.id = d.stage_id WHERE ${THEIRS}
       ORDER BY s.outcome <> 'open', d.created_at DESC, d.id DESC LIMIT 50`,
    )
    .all({ contactId }) as UsedRecord[];
  const tickets = ctx.db
    .prepare(
      `SELECT id, '#' || number || ' ' || subject AS name FROM tickets WHERE contact_id = ?
       ORDER BY status NOT IN ('new', 'open', 'pending'), created_at DESC, number DESC LIMIT 50`,
    )
    .all(contactId) as UsedRecord[];
  return { deals, tickets };
}

/**
 * The deal and ticket details for one person. With `strict`, a chosen record that isn't
 * theirs is refused; an automation's falls back to their newest open one.
 */
export function recordValues(
  ctx: Ctx,
  contactId: string,
  text: string,
  choice: RecordChoice = {},
  strict = true,
): RecordValues {
  const tags = recordTags(text);
  const out: RecordValues = { values: {}, deal: null, ticket: null, problem: null };
  const bare = new Set(
    [...text.matchAll(TAG)].filter((m) => m[3] === undefined).map((m) => m[2] ?? ''),
  );
  const find = <T>(kind: string, id: string | null | undefined, by: (x: string | null) => T) => {
    if (id === null || id === undefined) return by(null);
    if (id === '') return undefined;
    const row = by(id);
    if (row !== undefined) return row;
    if (strict) throw new SamError('VALIDATION', `That ${kind} isn’t this person’s`);
    return by(null);
  };
  const custom = (kind: string, json: string) => {
    for (const [k, v] of Object.entries(JSON.parse(json) as Record<string, unknown>))
      out.values[`${kind}.custom.${k}`] = String(v);
  };
  if (tags.some((t) => t.startsWith('deal.'))) {
    const d = find('deal', choice.dealId, (x) => findDeal(ctx, contactId, x));
    if (d !== undefined) {
      out.deal = { id: d.id, name: d.name };
      Object.assign(out.values, {
        'deal.name': d.name,
        'deal.amount': d.amount_cents === null ? '' : formatMoney(d.amount_cents, d.currency),
        'deal.stage': d.stage,
        'deal.closeDate': d.close_date === null ? '' : dayWords(d.close_date),
      });
      custom('deal', d.custom);
    } else if (bare.has('deal')) {
      out.problem = 'it uses details of a deal, and this person has no open deal';
    }
  }
  if (tags.some((t) => t.startsWith('ticket.'))) {
    const t = find('ticket', choice.ticketId, (x) => findTicket(ctx, contactId, x));
    if (t !== undefined) {
      out.ticket = { id: t.id, name: `#${String(t.number)} ${t.subject}` };
      Object.assign(out.values, {
        'ticket.number': String(t.number),
        'ticket.subject': t.subject,
        'ticket.status': STATUS[t.status] ?? t.status,
      });
      custom('ticket', t.custom);
    } else if (bare.has('ticket')) {
      out.problem ??= 'it uses details of a ticket, and this person has no open ticket';
    }
  }
  return out;
}

/** The deal or ticket that started an automation's run, if one did. */
export function runRecord(ctx: Ctx, enrollmentId: string): RecordChoice {
  const row = ctx.db
    .prepare(
      `SELECT ev.deal_id AS dealId, json_extract(ev.properties, '$.ticketId') AS ticketId
       FROM enrollments en JOIN events ev ON ev.id = en.trigger_event_id WHERE en.id = ?`,
    )
    .get(enrollmentId) as { dealId: string | null; ticketId: unknown } | undefined;
  return {
    dealId: row?.dealId ?? null,
    ticketId: typeof row?.ticketId === 'string' ? row.ticketId : null,
  };
}
