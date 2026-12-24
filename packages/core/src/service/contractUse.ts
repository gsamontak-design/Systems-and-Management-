import type { ContractPeriod } from './contracts.js';
import type { Ctx } from '../crm/context.js';
import { addDays, businessDate } from '../revenue/documents.js';
import { PAUSES, pausedOn } from './contractPaused.js';
import { periodDate } from '../revenue/recurring.js';

/**
 * How logged time and tickets are counted against service contracts. A person's own contract
 * is used before their company's. Used by time.ts (what is left to bill) and contracts.ts.
 */

/** The columns that decide what a contract covers. */
export interface ContractTerms {
  id: string;
  covers: 'person' | 'company';
  contact_id: string | null;
  company_id: string | null;
  starts_on: string;
  ends_on: string | null;
  unit: 'hours' | 'tickets';
  included: number;
  period: ContractPeriod;
  /** The pauses as JSON: [["2026-07-01","2026-07-31"], ...], see PAUSES. */
  pauses?: string;
}

/** First and last day of a period; `end` is null when it never ends. */
export interface Span {
  start: string;
  end: string | null;
}

const MONTHS = { month: 1, quarter: 3, year: 12 };
const within = (s: Span, date: string) => date >= s.start && (s.end === null || date <= s.end);

/** The contract's period that holds `date`, or null when it isn't running or is paused then. */
export function contractPeriod(
  c: Pick<ContractTerms, 'starts_on' | 'ends_on' | 'period' | 'pauses'>,
  date: string,
): Span | null {
  if (!within({ start: c.starts_on, end: c.ends_on }, date) || pausedOn(c, date)) return null;
  if (c.period === 'whole') return { start: c.starts_on, end: c.ends_on };
  const months = MONTHS[c.period];
  let k = 0;
  while (periodDate(c.starts_on, 'month', months, k + 1) <= date) k++;
  const last = addDays(periodDate(c.starts_on, 'month', months, k + 1), -1);
  return {
    start: periodDate(c.starts_on, 'month', months, k),
    end: c.ends_on !== null && c.ends_on < last ? c.ends_on : last,
  };
}

/** Contracts that cover this person or company at some time, in the order they are used. */
export function contractsFor(
  ctx: Ctx,
  contactId: string | null,
  companyId: string | null,
): ContractTerms[] {
  return ctx.db
    .prepare(
      `SELECT s.*, ${PAUSES} FROM service_contracts s
       WHERE (covers = 'person' AND contact_id = ?) OR (covers = 'company' AND company_id = ?)
       ORDER BY covers = 'company', unit = 'hours', starts_on, id`,
    )
    .all(contactId, companyId) as ContractTerms[];
}

interface TicketFacts {
  id: string;
  contact_id: string | null;
  company_id: string | null;
  created_at: string;
}

/** The tickets contract a ticket counts against (by the day it was opened), if any. */
export function ticketsContract(ctx: Ctx, t: TicketFacts): ContractTerms | null {
  const opened = businessDate(ctx, new Date(t.created_at));
  return (
    contractsFor(ctx, t.contact_id, t.company_id).find(
      (c) => c.unit === 'tickets' && contractPeriod(c, opened) !== null,
    ) ?? null
  );
}

/** The ids of the tickets that count against a tickets contract in one period, oldest first. */
export function countedTickets(ctx: Ctx, c: ContractTerms, span: Span): string[] {
  const [column, id] =
    c.covers === 'person' ? ['contact_id', c.contact_id] : ['company_id', c.company_id];
  // A day of slack each side, because the dates are the business's own; checked exactly below.
  const rows = ctx.db
    .prepare(
      `SELECT id, contact_id, company_id, created_at FROM tickets
       WHERE ${column} = ? AND merged_into IS NULL AND created_at >= ? AND created_at < ?
       ORDER BY created_at, number`,
    )
    .all(id, addDays(span.start, -1), span.end === null ? '9999' : addDays(span.end, 2));
  return (rows as TicketFacts[])
    .filter(
      (t) =>
        within(span, businessDate(ctx, new Date(t.created_at))) &&
        ticketsContract(ctx, t)?.id === c.id,
    )
    .map((t) => t.id);
}

/** Minutes of logged time an hours contract has paid for in one period. */
export function usedMinutes(ctx: Ctx, contractId: string, span: Span): number {
  return (
    ctx.db
      .prepare(
        `SELECT coalesce(sum(u.minutes), 0) AS n FROM contract_uses u
         JOIN time_entries t ON t.id = u.entry_id
         WHERE u.contract_id = ? AND t.work_date >= ? AND t.work_date <= ?`,
      )
      .get(contractId, span.start, span.end ?? '9999') as { n: number }
  ).n;
}

/** Is this ticket inside what its tickets contract includes? */
export function ticketIncluded(ctx: Ctx, c: ContractTerms, t: TicketFacts): boolean {
  const span = contractPeriod(c, businessDate(ctx, new Date(t.created_at)));
  if (span === null) return false;
  const rank = countedTickets(ctx, c, span).indexOf(t.id);
  return rank >= 0 && rank < c.included;
}

/**
 * Works out again what contracts pay for in the unbilled billable time of a company (or of a
 * person with no company), oldest work first. Returns the minutes of each entry that no
 * contract covers. Time already on an invoice keeps what it had.
 */
export function drawFromContracts(
  ctx: Ctx,
  whose: { companyId: string } | { contactId: string },
): Map<string, number> {
  const [scope, id] =
    'companyId' in whose
      ? ['t.company_id = ?', whose.companyId]
      : ['t.company_id IS NULL AND k.contact_id = ?', whose.contactId];
  const entries = ctx.db
    .prepare(
      `SELECT t.id, t.minutes, t.work_date, t.billable, t.company_id, k.id AS ticket_id, k.contact_id, k.created_at,
         k.company_id AS ticket_company
       FROM time_entries t LEFT JOIN tickets k ON k.id = t.ticket_id
       WHERE t.invoice_id IS NULL AND ${scope} ORDER BY t.work_date, t.created_at, t.id`,
    )
    .all(id) as {
    id: string;
    minutes: number;
    work_date: string;
    billable: number;
    company_id: string | null;
    ticket_id: string | null;
    contact_id: string | null;
    created_at: string | null;
    ticket_company: string | null;
  }[];
  const forget = ctx.db.prepare('DELETE FROM contract_uses WHERE entry_id = ?');
  for (const e of entries) forget.run(e.id);
  const use = ctx.db.prepare(
    'INSERT INTO contract_uses (contract_id, entry_id, minutes) VALUES (?, ?, ?)',
  );
  const uncovered = new Map<string, number>();
  for (const e of entries.filter((x) => x.billable === 1)) {
    let need = e.minutes;
    for (const c of contractsFor(ctx, e.contact_id, e.company_id)) {
      const span = contractPeriod(c, e.work_date);
      let take = 0;
      if (c.unit === 'tickets') {
        // Work on a ticket the contract includes is included too.
        if (e.ticket_id === null || e.created_at === null) continue;
        const ticket = {
          id: e.ticket_id,
          contact_id: e.contact_id,
          company_id: e.ticket_company,
          created_at: e.created_at,
        };
        if (ticketIncluded(ctx, c, ticket)) take = need;
      } else if (span !== null) {
        take = Math.min(need, Math.max(0, c.included - usedMinutes(ctx, c.id, span)));
      }
      if (take > 0) use.run(c.id, e.id, take);
      need -= take;
      if (need === 0) break;
    }
    uncovered.set(e.id, need);
  }
  return uncovered;
}
