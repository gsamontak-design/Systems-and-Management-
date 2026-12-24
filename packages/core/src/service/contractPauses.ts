import { z } from 'zod';
import type { EmailTransport } from '../channels/email.js';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { addDays, businessToday, formatDate, sendDocumentEmail } from '../revenue/documents.js';
import { getRecurringInvoice } from '../revenue/recurring.js';
import { getContract, type ServiceContract } from './contracts.js';
import { redrawFor } from './time.js';

/**
 * Pausing a service contract from one day to another. On those days work and tickets don't
 * count against it (and it covers nothing), and the end can move by the same number of days.
 */
export interface ContractPause {
  id: string;
  contractId: string;
  from: string;
  until: string;
  /** Days the contract's end was moved. */
  movedEnd: number;
  toldAt: string | null;
}

const COLUMNS = `id, contract_id AS contractId, from_on AS "from", until_on AS until,
  moved_end AS movedEnd, told_at AS toldAt`;
const days = (from: string, until: string) =>
  Math.round((Date.parse(until) - Date.parse(from)) / 86_400_000) + 1;

export function contractPauses(ctx: Ctx, contractId: string): ContractPause[] {
  return ctx.db
    .prepare(`SELECT ${COLUMNS} FROM contract_pauses WHERE contract_id = ? ORDER BY from_on DESC`)
    .all(contractId) as ContractPause[];
}

function getPause(ctx: Ctx, id: string): ContractPause {
  const row = ctx.db.prepare(`SELECT ${COLUMNS} FROM contract_pauses WHERE id = ?`).get(id) as
    ContractPause | undefined;
  if (row === undefined) throw notFound('Pause', id);
  return row;
}

const moveEnd = (ctx: Ctx, c: ServiceContract, by: number) => {
  if (c.endsOn !== null && by !== 0) {
    ctx.db
      .prepare('UPDATE service_contracts SET ends_on = ?, updated_at = ? WHERE id = ?')
      .run(addDays(c.endsOn, by), timestamp(ctx), c.id);
  }
  redrawFor(ctx, c.contactId, c.companyId);
};

const pauseSchema = z
  .object({ from: z.iso.date(), until: z.iso.date(), moveEnd: z.boolean() })
  .strict();

export function pauseContract(ctx: Ctx, contractId: string, input: unknown): ContractPause {
  const v = parseInput(pauseSchema, input, 'pause');
  const c = getContract(ctx, contractId);
  if (v.until < v.from) throw new SamError('VALIDATION', 'The pause ends before it starts');
  if (v.from < c.startsOn || (c.endsOn !== null && v.from > c.endsOn)) {
    throw new SamError('VALIDATION', 'The pause has to start while the contract runs');
  }
  if (!v.moveEnd && c.endsOn !== null && v.until > c.endsOn) {
    throw new SamError('VALIDATION', 'The contract ends before the pause does. Move its end too.');
  }
  if (contractPauses(ctx, c.id).some((p) => v.from <= p.until && v.until >= p.from)) {
    throw new SamError('CONFLICT', 'The contract is already paused on some of these days');
  }
  const id = ctx.newId();
  const by = v.moveEnd && c.endsOn !== null ? days(v.from, v.until) : 0;
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO contract_pauses (id, contract_id, from_on, until_on, moved_end, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, c.id, v.from, v.until, by, timestamp(ctx));
    moveEnd(ctx, c, by);
  })();
  return getPause(ctx, id);
}

/** Ends a pause today, or takes it away when it hasn't begun. The end moves back with it. */
export function endContractPause(ctx: Ctx, id: string): void {
  const p = getPause(ctx, id);
  const c = getContract(ctx, p.contractId);
  const today = businessToday(ctx);
  if (p.until < today) throw new SamError('CONFLICT', 'This pause is over already');
  // Today counts again, so the last paused day is yesterday.
  const until = addDays(today, -1);
  ctx.db.transaction(() => {
    const kept = until < p.from ? 0 : days(p.from, until);
    if (kept === 0) ctx.db.prepare('DELETE FROM contract_pauses WHERE id = ?').run(id);
    else {
      ctx.db
        .prepare('UPDATE contract_pauses SET until_on = ?, moved_end = ? WHERE id = ?')
        .run(until, Math.min(kept, p.movedEnd), id);
    }
    moveEnd(ctx, c, Math.min(kept, p.movedEnd) - p.movedEnd);
  })();
}

/** Tells the contract's contact about the pause, in the business's own mail. */
export async function tellContractPause(
  ctx: Ctx,
  transport: EmailTransport,
  id: string,
): Promise<void> {
  const p = getPause(ctx, id);
  const c = getContract(ctx, p.contractId);
  if (c.contactId === null) {
    throw new SamError('VALIDATION', 'This contract names no person to write to');
  }
  if (p.toldAt !== null) throw new SamError('CONFLICT', 'The customer was told already');
  await sendDocumentEmail(ctx, transport, {
    contactId: c.contactId,
    subject: `Your contract ${c.name} is paused`,
    intro: [
      'Hello,',
      `Your contract ${c.name} is paused from ${formatDate(p.from)} up to and including ${formatDate(p.until)}. Nothing counts against it on those days, and it does not cover work on them.`,
    ],
    table: { text: '', html: '' },
    outro: [
      ...(p.movedEnd > 0 && c.endsOn !== null
        ? [`It now ends on ${formatDate(c.endsOn)}, ${String(p.movedEnd)} days later.`]
        : []),
      'Please reply if this is not what we agreed.',
    ],
  });
  ctx.db.prepare('UPDATE contract_pauses SET told_at = ? WHERE id = ?').run(timestamp(ctx), id);
}

// ---------------------------------------------------------------- Income report

export interface ContractMonth {
  /** 2026-12 */
  month: string;
  currency: string;
  signed: Tally;
  renewed: Tally;
  paused: Tally;
  lost: Tally;
  /** What the contracts that ran on its last day (or today) bring in each month. */
  running: Tally;
}
export interface Tally {
  count: number;
  cents: number;
}

interface Row {
  id: string;
  contact_id: string | null;
  company_id: string | null;
  starts_on: string;
  ends_on: string | null;
  recurring: string | null;
  cents: number | null;
  currency: string;
}

/** A contract that starts within a month of an earlier one's end goes on from it. */
const FOLLOWS = 31;

export function contractIncome(ctx: Ctx, months = 12): { rows: ContractMonth[]; noValue: number } {
  const n = parseInput(z.number().int().min(1).max(60), months, 'number of months');
  const today = businessToday(ctx);
  const all = (
    ctx.db
      .prepare(
        `SELECT id, contact_id, company_id, starts_on, ends_on, recurring_invoice_id AS recurring,
           monthly_cents AS cents, monthly_currency AS currency FROM service_contracts ORDER BY starts_on, id`,
      )
      .all() as (Omit<Row, 'currency'> & { currency: string | null })[]
  ).flatMap((r): Row[] => {
    if (r.recurring === null) return [{ ...r, currency: r.currency ?? '' }];
    const inv = getRecurringInvoice(ctx, r.recurring);
    return [{ ...r, cents: inv.monthlyCents, currency: inv.currency }];
  });
  const valued = all.filter((c) => c.cents !== null);
  const pauses = ctx.db.prepare('SELECT contract_id, from_on, until_on FROM contract_pauses').all() as { contract_id: string; from_on: string; until_on: string }[]; // prettier-ignore
  const extensions = ctx.db.prepare('SELECT contract_id, extended_on FROM contract_extensions').all() as { contract_id: string; extended_on: string }[]; // prettier-ignore

  const sameCustomer = (a: Row, b: Row) =>
    a.id !== b.id &&
    (a.company_id === null
      ? b.company_id === null && a.contact_id !== null && a.contact_id === b.contact_id
      : a.company_id === b.company_id);
  /** Each ended contract is followed by one at most, and each new one follows one at most. */
  const follows = new Map<string, string>();
  for (const next of all) {
    const before = all.find(
      (c) =>
        c.ends_on !== null &&
        sameCustomer(c, next) &&
        !follows.has(c.id) &&
        c.starts_on < next.starts_on &&
        Math.abs(days(c.ends_on, next.starts_on) - 1) <= FOLLOWS,
    );
    if (before !== undefined) follows.set(before.id, next.id);
  }
  const renewals = new Set(follows.values());

  /** One repeat invoice may pay for several contracts: its money is counted once. */
  const tally = (list: Row[]): Tally => {
    const seen = new Set<string>();
    let cents = 0;
    for (const c of list) {
      if (c.recurring !== null && seen.has(c.recurring)) continue;
      if (c.recurring !== null) seen.add(c.recurring);
      cents += c.cents ?? 0;
    }
    return { count: list.length, cents };
  };
  const rows: ContractMonth[] = [];
  const first = `${today.slice(0, 7)}-01`;
  const currencies = [...new Set(valued.map((c) => c.currency))].sort();
  for (let k = 0; k < n; k++) {
    const d = new Date(`${first}T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - k);
    const month = d.toISOString().slice(0, 7);
    d.setUTCMonth(d.getUTCMonth() + 1);
    const last = addDays(d.toISOString().slice(0, 10), -1);
    const at = last < today ? last : today;
    const inMonth = (date: string) => date.startsWith(month) && date <= today;
    for (const currency of currencies) {
      const mine = valued.filter((c) => c.currency === currency);
      const paused = (c: Row, from: string, to: string) =>
        pauses.some((p) => p.contract_id === c.id && p.from_on <= to && p.until_on >= from);
      const runs = (c: Row, day: string) =>
        c.starts_on <= day && (c.ends_on === null || c.ends_on >= day);
      rows.push({
        month,
        currency,
        signed: tally(mine.filter((c) => inMonth(c.starts_on) && !renewals.has(c.id))),
        renewed: tally(
          mine.filter(
            (c) =>
              (inMonth(c.starts_on) && renewals.has(c.id)) ||
              extensions.some((e) => e.contract_id === c.id && inMonth(e.extended_on)),
          ),
        ),
        paused: tally(mine.filter((c) => paused(c, `${month}-01`, at))),
        // Lost from the day after its last one.
        lost: tally(
          mine.filter((c) => c.ends_on !== null && inMonth(addDays(c.ends_on, 1)) && !follows.has(c.id)),
        ), // prettier-ignore
        running: tally(mine.filter((c) => runs(c, at) && !paused(c, at, at))),
      });
    }
  }
  return { rows, noValue: all.length - valued.length };
}
