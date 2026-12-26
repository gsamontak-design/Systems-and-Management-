import { z } from 'zod';
import { SamError } from '../errors.js';
import { getCompany } from '../crm/companies.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { given, notFound, parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { addDays, businessDate, businessToday } from '../revenue/documents.js';
import { currencyInput, defaultCurrency, toCents } from '../revenue/money.js';
import { getProduct } from '../revenue/products.js';
import { getRecurringInvoice } from '../revenue/recurring.js';
import {
  contractPeriod,
  contractsFor,
  countedTickets,
  ticketIncluded,
  usedMinutes,
  type ContractTerms,
  type Span,
} from './contractUse.js';
import { PAUSES, pausedOn } from './contractPaused.js';
import type { Ticket } from './tickets.js';
import { redrawFor } from './time.js';

/**
 * Service contracts: support a customer has already paid for, as hours or tickets in each
 * month, quarter or year (or once for the whole contract). Tickets and logged billable time
 * count against it, and time it covers is not billed again.
 */
export const CONTRACT_UNITS = ['hours', 'tickets'] as const;
export const CONTRACT_PERIODS = ['month', 'quarter', 'year', 'whole'] as const;
export type ContractPeriod = (typeof CONTRACT_PERIODS)[number];
/** Days ahead that the end of a contract is warned about. */
export const CONTRACT_ENDING_DAYS = 30;
/** Warn once this share of a period's hours or tickets is used. */
const NEARLY_USED = 0.8;

export interface ServiceContract {
  id: string;
  name: string;
  /** Just the person, or everyone at the company. */
  covers: 'person' | 'company';
  contactId: string | null;
  contactName: string | null;
  companyId: string | null;
  companyName: string | null;
  startsOn: string;
  endsOn: string | null;
  unit: 'hours' | 'tickets';
  /** Minutes for an hours contract, else a number of tickets; so are used and left. */
  included: number;
  period: ContractPeriod;
  recurringInvoiceId: string | null;
  recurringInvoiceName: string | null;
  productId: string | null;
  productName: string | null;
  notes: string | null;
  status: 'upcoming' | 'running' | 'paused' | 'ended';
  /** What it brings in each month, for one without a repeat invoice. */
  monthlyCents: number | null;
  monthlyCurrency: string | null;
  /** The period today falls in; null unless the contract is running. */
  current: (Span & { used: number; left: number }) | null;
  nearlyUsed: boolean;
  endingSoon: boolean;
  createdAt: string;
  updatedAt: string;
}

interface ContractRow extends ContractTerms {
  name: string;
  contact_name: string | null;
  company_name: string | null;
  recurring_invoice_id: string | null;
  recurring_name: string | null;
  product_id: string | null;
  product_name: string | null;
  notes: string | null;
  monthly_cents: number | null;
  monthly_currency: string | null;
  created_at: string;
  updated_at: string;
}

const used = (ctx: Ctx, c: ContractTerms, span: Span): number =>
  c.unit === 'hours' ? usedMinutes(ctx, c.id, span) : countedTickets(ctx, c, span).length;

function fromRow(ctx: Ctx, r: ContractRow): ServiceContract {
  const today = businessToday(ctx);
  const span = contractPeriod(r, today);
  const ended = r.ends_on !== null && r.ends_on < today;
  const n = span === null ? 0 : used(ctx, r, span);
  return {
    id: r.id,
    name: r.name,
    covers: r.covers,
    contactId: r.contact_id,
    contactName: r.contact_name,
    companyId: r.company_id,
    companyName: r.company_name,
    startsOn: r.starts_on,
    endsOn: r.ends_on,
    unit: r.unit,
    included: r.included,
    period: r.period,
    recurringInvoiceId: r.recurring_invoice_id,
    recurringInvoiceName: r.recurring_name,
    productId: r.product_id,
    productName: r.product_name,
    notes: r.notes,
    monthlyCents: r.monthly_cents,
    monthlyCurrency: r.monthly_currency,
    status:
      today < r.starts_on
        ? 'upcoming'
        : ended
          ? 'ended'
          : pausedOn(r, today)
            ? 'paused'
            : 'running',
    current: span === null ? null : { ...span, used: n, left: Math.max(0, r.included - n) },
    nearlyUsed: span !== null && n >= r.included * NEARLY_USED,
    endingSoon:
      today >= r.starts_on &&
      !ended &&
      r.ends_on !== null &&
      r.ends_on <= addDays(today, CONTRACT_ENDING_DAYS),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const SELECT = `SELECT s.*, ${PAUSES}, co.name AS company_name, i.name AS recurring_name, p.name AS product_name,
    coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''), c.email)
      AS contact_name
  FROM service_contracts s LEFT JOIN companies co ON co.id = s.company_id
  LEFT JOIN contacts c ON c.id = s.contact_id LEFT JOIN products p ON p.id = s.product_id
  LEFT JOIN recurring_invoices i ON i.id = s.recurring_invoice_id`;

const day = z.iso.date();
const updateSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    contactId: z.string().min(1).nullable(),
    /** With a company, everyone there is covered; the person is then just who to talk to. */
    companyId: z.string().min(1).nullable(),
    startsOn: day,
    endsOn: day.nullable(),
    unit: z.enum(CONTRACT_UNITS),
    /** Hours (2.5 = two and a half) or a number of tickets, in each period. */
    included: z.number().positive().max(100_000),
    period: z.enum(CONTRACT_PERIODS),
    recurringInvoiceId: z.string().min(1).nullable(),
    productId: z.string().min(1).nullable(),
    notes: z.string().trim().max(5000).nullable(),
    /** What it brings in each month, when no repeat invoice says so. */
    monthly: z.number().nonnegative().max(1e9).nullable(),
    monthlyCurrency: currencyInput.nullable(),
  })
  .partial()
  .strict();
const createSchema = updateSchema.required({ name: true, unit: true, included: true });
export type UpdateContractInput = z.input<typeof updateSchema>;
export type CreateContractInput = z.input<typeof createSchema>;

export function getContract(ctx: Ctx, id: string): ServiceContract {
  const row = ctx.db.prepare(`${SELECT} WHERE s.id = ?`).get(id) as ContractRow | undefined;
  if (row === undefined) throw notFound('Service contract', id);
  return fromRow(ctx, row);
}

type Terms = Pick<
  ServiceContract,
  'name' | 'contactId' | 'companyId' | 'startsOn' | 'endsOn' | 'unit' | 'included' | 'period'
> &
  Pick<
    ServiceContract,
    'recurringInvoiceId' | 'productId' | 'notes' | 'monthlyCents' | 'monthlyCurrency'
  >;

/** `included` as stored: whole minutes, or whole tickets. */
function toStored(unit: ServiceContract['unit'], included: number): number {
  const n = unit === 'hours' ? Math.round(included * 60) : included;
  if (!Number.isInteger(n) || n < 1) {
    throw new SamError('VALIDATION', 'Say how many whole tickets, or how much time, is included');
  }
  return n;
}

const monthlyValue = (ctx: Ctx, v: UpdateContractInput) =>
  v.monthly == null
    ? { monthlyCents: null, monthlyCurrency: null }
    : {
        monthlyCents: toCents(v.monthly),
        monthlyCurrency: v.monthlyCurrency ?? defaultCurrency(ctx),
      };

function check(ctx: Ctx, v: UpdateContractInput, next: Terms): void {
  if (v.contactId != null) getContact(ctx, v.contactId);
  if (v.companyId != null) getCompany(ctx, v.companyId);
  if (v.productId != null) getProduct(ctx, v.productId);
  if (v.recurringInvoiceId != null) getRecurringInvoice(ctx, v.recurringInvoiceId);
  if (next.contactId === null && next.companyId === null) {
    throw new SamError('VALIDATION', 'Say who the contract is for: a company or a person');
  }
  if (next.endsOn !== null && next.endsOn < next.startsOn) {
    throw new SamError('VALIDATION', 'A contract can not end before it starts');
  }
}

export function createContract(ctx: Ctx, input: CreateContractInput): ServiceContract {
  const v = parseInput(createSchema, input, 'service contract');
  const next: Terms = {
    name: v.name,
    contactId: v.contactId ?? null,
    companyId: v.companyId ?? null,
    startsOn: v.startsOn ?? businessToday(ctx),
    endsOn: v.endsOn ?? null,
    unit: v.unit,
    included: toStored(v.unit, v.included),
    period: v.period ?? 'month',
    recurringInvoiceId: v.recurringInvoiceId ?? null,
    productId: v.productId ?? null,
    notes: v.notes ?? null,
    ...monthlyValue(ctx, v),
  };
  check(ctx, v, next);
  const id = ctx.newId();
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO service_contracts (id, name, covers, contact_id, company_id, starts_on, ends_on,
           unit, included, period, recurring_invoice_id, product_id, notes, monthly_cents, monthly_currency,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ...columns(next), at, at);
    redrawFor(ctx, next.contactId, next.companyId);
  })();
  return getContract(ctx, id);
}

const columns = (t: Terms) => [
  t.name,
  t.companyId === null ? 'person' : 'company',
  t.contactId,
  t.companyId,
  t.startsOn,
  t.endsOn,
  t.unit,
  t.included,
  t.period,
  t.recurringInvoiceId,
  t.productId,
  t.notes,
  t.monthlyCents,
  t.monthlyCurrency,
];

export function updateContract(ctx: Ctx, id: string, patch: UpdateContractInput): ServiceContract {
  const v = parseInput(updateSchema, patch, 'service contract change');
  const before = getContract(ctx, id);
  const { monthly: _m, monthlyCurrency: _c, ...terms } = v;
  const next: Terms = {
    ...before,
    ...given(terms),
    ...(v.monthly === undefined ? {} : monthlyValue(ctx, v)),
  };
  if (v.included !== undefined) next.included = toStored(next.unit, v.included);
  else if (next.unit !== before.unit) {
    throw new SamError('VALIDATION', 'Say how much is included when changing hours to tickets');
  }
  check(ctx, v, next);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE service_contracts SET name = ?, covers = ?, contact_id = ?, company_id = ?, starts_on = ?,
           ends_on = ?, unit = ?, included = ?, period = ?, recurring_invoice_id = ?, product_id = ?,
           notes = ?, monthly_cents = ?, monthly_currency = ?, updated_at = ? WHERE id = ?`,
      )
      .run(...columns(next), timestamp(ctx), id);
    // A later end is a renewal, for the report.
    if (before.endsOn !== null && (next.endsOn === null || next.endsOn > before.endsOn)) {
      ctx.db
        .prepare(
          'INSERT INTO contract_extensions (id, contract_id, old_end, new_end, extended_on) VALUES (?, ?, ?, ?, ?)',
        )
        .run(ctx.newId(), id, before.endsOn, next.endsOn, businessToday(ctx));
    }
    redrawFor(ctx, before.contactId, before.companyId);
    redrawFor(ctx, next.contactId, next.companyId);
  })();
  return getContract(ctx, id);
}

/** Deletes the contract; unbilled time it covered is no longer covered. */
export function deleteContract(ctx: Ctx, id: string): void {
  const c = getContract(ctx, id);
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM service_contracts WHERE id = ?').run(id);
    redrawFor(ctx, c.contactId, c.companyId);
  })();
}

const listSchema = z
  .object({ contactId: z.string().min(1).optional(), companyId: z.string().min(1).optional() })
  .strict();

/** Contracts, the ones ending first on top and ended ones last (at most 500). */
export function listContracts(ctx: Ctx, query: z.input<typeof listSchema> = {}): ServiceContract[] {
  const q = parseInput(listSchema, query, 'contract list');
  const order = { running: 0, paused: 0, upcoming: 1, ended: 2 };
  return (
    ctx.db
      .prepare(
        `${SELECT} WHERE (@contact IS NULL OR s.contact_id = @contact)
           AND (@company IS NULL OR s.company_id = @company)
         ORDER BY coalesce(s.ends_on, '9999'), s.id LIMIT 500`,
      )
      .all({ contact: q.contactId ?? null, company: q.companyId ?? null }) as ContractRow[]
  )
    .map((r) => fromRow(ctx, r))
    .sort((a, b) => order[a.status] - order[b.status]);
}

/** Whether a ticket's customer has a contract, and if it still has something left. */
export interface Coverage {
  state: 'none' | 'covered' | 'used_up' | 'ended';
  contract: ServiceContract | null;
}

export function ticketCoverage(ctx: Ctx, ticket: Ticket): Coverage {
  const today = businessToday(ctx);
  const opened = businessDate(ctx, new Date(ticket.createdAt));
  const facts = {
    id: ticket.id,
    contact_id: ticket.contactId,
    company_id: ticket.companyId,
    created_at: ticket.createdAt,
  };
  const started = contractsFor(ctx, ticket.contactId, ticket.companyId).filter(
    (c) => c.starts_on <= today,
  );
  // Tickets are counted on the day they were opened; hours on the day the work is done.
  const running = started.filter(
    (c) => contractPeriod(c, c.unit === 'tickets' ? opened : today) !== null,
  );
  const covering = running.find((c) => {
    if (c.unit === 'tickets') return ticketIncluded(ctx, c, facts);
    const span = contractPeriod(c, today);
    return span !== null && usedMinutes(ctx, c.id, span) < c.included;
  });
  const [state, contract] =
    covering !== undefined
      ? (['covered', covering] as const)
      : running[0] !== undefined
        ? (['used_up', running[0]] as const)
        : (['ended', started.at(-1)] as const);
  return contract === undefined
    ? { state: 'none', contract: null }
    : { state, contract: getContract(ctx, contract.id) };
}

/**
 * Tells the team, once each, when a contract is nearly used up in this period
 * (`contract.nearly_used`) or ends within 30 days (`contract.ending`). Run it hourly.
 */
export function checkContracts(ctx: Ctx): number {
  let told = 0;
  // Merged customers or a ticket's new customer can change what a contract pays for.
  ctx.db.transaction(() => {
    for (const c of listContracts(ctx)) redrawFor(ctx, c.contactId, c.companyId);
  })();
  for (const c of listContracts(ctx)) {
    if (c.status === 'upcoming' || c.status === 'ended') continue;
    if (c.contactId === null && c.companyId === null) continue;
    const tell = (type: string, key: string, properties: Record<string, unknown>) => {
      const seen = ctx.db.prepare('SELECT 1 FROM events WHERE idempotency_key = ?').get(key);
      if (seen !== undefined) return;
      recordEvent(ctx, {
        type,
        ...(c.contactId === null ? {} : { contactId: c.contactId }),
        ...(c.companyId === null ? {} : { companyId: c.companyId }),
        source: 'system',
        properties: {
          contractId: c.id,
          name: c.name,
          for: c.companyName ?? c.contactName,
          ...properties,
        },
        idempotencyKey: key,
      });
      told += 1;
    };
    if (c.nearlyUsed && c.current !== null) {
      tell('contract.nearly_used', `contract-used:${c.id}:${c.current.start}`, {
        unit: c.unit,
        left: c.current.left,
      });
    }
    if (c.endingSoon) {
      tell('contract.ending', `contract-ending:${c.id}:${c.endsOn ?? ''}`, { endsOn: c.endsOn });
    }
  }
  return told;
}
