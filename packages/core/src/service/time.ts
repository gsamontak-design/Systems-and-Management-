import { z } from 'zod';
import { SamError } from '../errors.js';
import { getCompany } from '../crm/companies.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { getDeal } from '../crm/deals.js';
import { notFound, parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { addDays, businessToday, formatDate } from '../revenue/documents.js';
import { createInvoice, type Invoice } from '../revenue/invoices.js';
import { defaultCurrency, moneyInput, toCents } from '../revenue/money.js';
import { can, type User } from '../team/users.js';
import { drawFromContracts } from './contractUse.js';
import { getTicket } from './tickets.js';

/**
 * Time tracking and prepaid support hours (like HaloPSA's timesheets and "pre-pay" hours).
 * Billable time on a company comes out of its prepaid hours first, oldest block first; the
 * rest is billed once, on a draft invoice at the workspace's hourly rate.
 */
export interface TimeEntry {
  id: string;
  userId: string;
  userName: string;
  ticketId: string | null;
  dealId: string | null;
  companyId: string | null;
  companyName: string | null;
  /** What the time was spent on, in words: "#12 Printer broken", a deal or a company. */
  label: string;
  minutes: number;
  note: string | null;
  billable: boolean;
  workDate: string;
  /** Minutes already paid for: taken from prepaid hours or a service contract. */
  prepaidMinutes: number;
  /** Set once the time is on an invoice; it can't change after that. */
  invoiceId: string | null;
  createdAt: string;
}

interface EntryRow {
  id: string;
  user_id: string;
  user_name: string | null;
  ticket_id: string | null;
  deal_id: string | null;
  company_id: string | null;
  company_name: string | null;
  ticket_number: number | null;
  ticket_subject: string | null;
  deal_name: string | null;
  minutes: number;
  note: string | null;
  billable: number;
  work_date: string;
  prepaid: number;
  invoice_id: string | null;
  created_at: string;
}

const SELECT = `SELECT t.*, u.name AS user_name, c.name AS company_name, k.number AS ticket_number,
    k.subject AS ticket_subject, d.name AS deal_name,
    coalesce((SELECT sum(minutes) FROM hour_block_uses WHERE entry_id = t.id), 0)
      + coalesce((SELECT sum(minutes) FROM contract_uses WHERE entry_id = t.id), 0) AS prepaid
  FROM time_entries t LEFT JOIN users u ON u.id = t.user_id
  LEFT JOIN companies c ON c.id = t.company_id LEFT JOIN tickets k ON k.id = t.ticket_id
  LEFT JOIN deals d ON d.id = t.deal_id`;

const fromRow = (r: EntryRow): TimeEntry => ({
  id: r.id,
  userId: r.user_id,
  userName: r.user_name ?? 'Someone',
  ticketId: r.ticket_id,
  dealId: r.deal_id,
  companyId: r.company_id,
  companyName: r.company_name,
  label:
    r.ticket_number !== null
      ? `#${String(r.ticket_number)} ${r.ticket_subject ?? ''}`.trim()
      : (r.deal_name ?? r.company_name ?? 'General'),
  minutes: r.minutes,
  note: r.note,
  billable: r.billable === 1,
  workDate: r.work_date,
  prepaidMinutes: r.prepaid,
  invoiceId: r.invoice_id,
  createdAt: r.created_at,
});

/** "1h 30m", "45m", "2h". */
export function formatMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h === 0 ? `${String(m)}m` : m === 0 ? `${String(h)}h` : `${String(h)}h ${String(m)}m`;
}

const date = z.iso.date();
const fields = {
  /** At most a whole day in one entry. */
  minutes: z.number().int().min(1).max(1440),
  note: z.string().trim().min(1).max(2000).nullable().optional(),
  billable: z.boolean().optional(),
  workDate: date.optional(),
};
const logSchema = z
  .object({
    ticketId: z.string().min(1).optional(),
    dealId: z.string().min(1).optional(),
    companyId: z.string().min(1).optional(),
    ...fields,
  })
  .strict();
export type LogTimeInput = z.input<typeof logSchema>;
const patchSchema = z.object(fields).partial().strict();

export function getTimeEntry(ctx: Ctx, id: string): TimeEntry {
  const row = ctx.db.prepare(`${SELECT} WHERE t.id = ?`).get(id) as EntryRow | undefined;
  if (row === undefined) throw notFound('Time entry', id);
  return fromRow(row);
}

/** Records time worked by `userId`. The company comes from the ticket or deal when not given. */
export function logTime(ctx: Ctx, userId: string, input: LogTimeInput): TimeEntry {
  const v = parseInput(logSchema, input, 'time');
  if (v.ticketId === undefined && v.dealId === undefined && v.companyId === undefined) {
    throw new SamError('VALIDATION', 'Say what the time was for: a ticket, a deal or a company');
  }
  const ticket = v.ticketId === undefined ? null : getTicket(ctx, v.ticketId);
  const deal = v.dealId === undefined ? null : getDeal(ctx, v.dealId);
  const companyId = v.companyId ?? ticket?.companyId ?? deal?.companyId ?? null;
  if (companyId !== null) getCompany(ctx, companyId);
  const id = ctx.newId();
  const now = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO time_entries (id, user_id, ticket_id, deal_id, company_id, minutes, note, billable,
           work_date, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        userId,
        ticket?.id ?? null,
        deal?.id ?? null,
        companyId,
        v.minutes,
        v.note ?? null,
        v.billable === false ? 0 : 1,
        v.workDate ?? businessToday(ctx),
        now,
        now,
      );
    redraw(ctx, companyId, ticket?.id ?? null);
  })();
  return getTimeEntry(ctx, id);
}

function unbilled(ctx: Ctx, id: string): TimeEntry {
  const entry = getTimeEntry(ctx, id);
  if (entry.invoiceId !== null) {
    throw new SamError('CONFLICT', 'This time is already on an invoice, so it can not change');
  }
  return entry;
}

/** Only the person who logged the time, or someone who may delete things, can change it. */
export function canChangeTimeEntry(entry: TimeEntry, by: Pick<User, 'id' | 'role'>): boolean {
  return entry.userId === by.id || can(by, 'delete');
}

function mustBeAllowed(entry: TimeEntry, by: Pick<User, 'id' | 'role'>): void {
  if (!canChangeTimeEntry(entry, by)) {
    throw new SamError(
      'FORBIDDEN',
      'Only the person who logged this time, or an admin, can change it',
    );
  }
}

export function updateTimeEntry(
  ctx: Ctx,
  id: string,
  patch: z.input<typeof patchSchema>,
  by: Pick<User, 'id' | 'role'>,
): TimeEntry {
  const v = parseInput(patchSchema, patch, 'time change');
  const e = unbilled(ctx, id);
  mustBeAllowed(e, by);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'UPDATE time_entries SET minutes = ?, note = ?, billable = ?, work_date = ?, updated_at = ? WHERE id = ?',
      )
      .run(
        v.minutes ?? e.minutes,
        v.note === undefined ? e.note : v.note,
        (v.billable ?? e.billable) ? 1 : 0,
        v.workDate ?? e.workDate,
        timestamp(ctx),
        e.id,
      );
    redraw(ctx, e.companyId, e.ticketId);
  })();
  return getTimeEntry(ctx, e.id);
}

export function deleteTimeEntry(ctx: Ctx, id: string, by: Pick<User, 'id' | 'role'>): void {
  const e = unbilled(ctx, id);
  mustBeAllowed(e, by);
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM time_entries WHERE id = ?').run(e.id);
    redraw(ctx, e.companyId, e.ticketId);
  })();
}

const filterSchema = z
  .object({
    userId: z.string().min(1).optional(),
    companyId: z.string().min(1).optional(),
    ticketId: z.string().min(1).optional(),
    dealId: z.string().min(1).optional(),
    from: date.optional(),
    to: date.optional(),
    /** Only billable time not on an invoice yet. */
    unbilled: z.boolean().optional(),
  })
  .strict();
export type TimeFilter = z.input<typeof filterSchema>;

/** Time entries, newest work first (at most 1000). */
export function listTimeEntries(ctx: Ctx, filter: TimeFilter = {}): TimeEntry[] {
  const f = parseInput(filterSchema, filter, 'time filter');
  const where: string[] = [];
  const args: unknown[] = [];
  const add = (sql: string, value: unknown) => {
    if (value === undefined) return;
    where.push(sql);
    args.push(value);
  };
  add('t.user_id = ?', f.userId);
  add('t.company_id = ?', f.companyId);
  add('t.ticket_id = ?', f.ticketId);
  add('t.deal_id = ?', f.dealId);
  add('t.work_date >= ?', f.from);
  add('t.work_date <= ?', f.to);
  if (f.unbilled === true) where.push('t.billable = 1 AND t.invoice_id IS NULL');
  return (
    ctx.db
      .prepare(
        `${SELECT} ${where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`}
         ORDER BY t.work_date DESC, t.created_at DESC, t.id DESC LIMIT 1000`,
      )
      .all(...args) as EntryRow[]
  ).map(fromRow);
}

export interface Timesheet {
  /** The Monday the week starts on. */
  weekStart: string;
  days: { date: string; billableMinutes: number; otherMinutes: number }[];
  billableMinutes: number;
  otherMinutes: number;
  entries: TimeEntry[];
}

/** One person's week (Monday to Sunday) holding `day` (default today), totalled per day. */
export function timesheet(ctx: Ctx, userId: string, day?: string): Timesheet {
  const d = parseInput(date.optional(), day, 'day') ?? businessToday(ctx);
  const weekday = (new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7;
  const weekStart = addDays(d, -weekday);
  const entries = listTimeEntries(ctx, { userId, from: weekStart, to: addDays(weekStart, 6) });
  const days = [0, 1, 2, 3, 4, 5, 6].map((i) => {
    const on = entries.filter((e) => e.workDate === addDays(weekStart, i));
    const sum = (billable: boolean) =>
      on.filter((e) => e.billable === billable).reduce((n, e) => n + e.minutes, 0);
    return { date: addDays(weekStart, i), billableMinutes: sum(true), otherMinutes: sum(false) };
  });
  return {
    weekStart,
    days,
    billableMinutes: days.reduce((n, x) => n + x.billableMinutes, 0),
    otherMinutes: days.reduce((n, x) => n + x.otherMinutes, 0),
    entries,
  };
}

// ---------------------------------------------------------------- Hourly rate

const RATE_KEY = 'time_billing';

/** The hourly rate time is billed at, in cents of the business's currency (null: not set). */
export function getHourlyRate(ctx: Ctx): { rateCents: number | null; currency: string } {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(RATE_KEY) as
    { value: string } | undefined;
  const saved = row === undefined ? null : (JSON.parse(row.value) as { rateCents: number });
  return { rateCents: saved?.rateCents ?? null, currency: defaultCurrency(ctx) };
}

/** Sets the hourly rate, in normal units (75.5 = seventy-five fifty an hour). */
export function saveHourlyRate(ctx: Ctx, rate: number) {
  const v = parseInput(moneyInput, rate, 'hourly rate');
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(RATE_KEY, JSON.stringify({ rateCents: toCents(v) }));
  return getHourlyRate(ctx);
}

// ---------------------------------------------------------------- Prepaid hours

export interface HourBlock {
  id: string;
  companyId: string;
  minutes: number;
  usedMinutes: number;
  startsOn: string;
  expiresOn: string | null;
  note: string | null;
  createdAt: string;
}

interface BlockRow {
  id: string;
  company_id: string;
  minutes: number;
  used: number;
  starts_on: string;
  expires_on: string | null;
  note: string | null;
  created_at: string;
}

const blockRows = (ctx: Ctx, companyId: string): BlockRow[] =>
  ctx.db
    .prepare(
      `SELECT b.*, coalesce((SELECT sum(minutes) FROM hour_block_uses WHERE block_id = b.id), 0) AS used
       FROM hour_blocks b WHERE b.company_id = ? ORDER BY b.starts_on, b.created_at, b.id`,
    )
    .all(companyId) as BlockRow[];

const blockSchema = z
  .object({
    companyId: z.string().min(1),
    hours: z
      .number()
      .positive()
      .max(10_000)
      .refine((n) => Number.isInteger(Math.round(n * 60 * 1e6) / 1e6), 'must be whole minutes'),
    startsOn: date.optional(),
    expiresOn: date.nullable().optional(),
    note: z.string().trim().min(1).max(500).nullable().optional(),
  })
  .strict();
export type HourBlockInput = z.input<typeof blockSchema>;

/** Adds prepaid hours a company bought. Its unbilled time is drawn from them at once. */
export function addHourBlock(ctx: Ctx, input: HourBlockInput): HourBlock {
  const v = parseInput(blockSchema, input, 'prepaid hours');
  getCompany(ctx, v.companyId);
  const startsOn = v.startsOn ?? businessToday(ctx);
  if (v.expiresOn != null && v.expiresOn < startsOn) {
    throw new SamError('VALIDATION', 'The hours must run out after they start');
  }
  const id = ctx.newId();
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'INSERT INTO hour_blocks (id, company_id, minutes, starts_on, expires_on, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        v.companyId,
        Math.round(v.hours * 60),
        startsOn,
        v.expiresOn ?? null,
        v.note ?? null,
        timestamp(ctx),
      );
    drawDown(ctx, v.companyId);
  })();
  const b = blockRows(ctx, v.companyId).find((r) => r.id === id);
  if (b === undefined) throw notFound('Prepaid hours', id);
  return blockFromRow(b);
}

const blockFromRow = (b: BlockRow): HourBlock => ({
  id: b.id,
  companyId: b.company_id,
  minutes: b.minutes,
  usedMinutes: b.used,
  startsOn: b.starts_on,
  expiresOn: b.expires_on,
  note: b.note,
  createdAt: b.created_at,
});

/** After a change to time: what pays for it is worked out again. */
function redraw(ctx: Ctx, companyId: string | null, ticketId: string | null): void {
  const contactId = ticketId === null ? null : getTicket(ctx, ticketId).contactId;
  if (companyId !== null) drawDown(ctx, companyId);
  else if (contactId !== null) drawFromContracts(ctx, { contactId });
}

/** After a change to a contract: all the unbilled time it could pay for is worked out again. */
export function redrawFor(ctx: Ctx, contactId: string | null, companyId: string | null): void {
  const companies = ctx.db
    .prepare(
      `SELECT t.company_id AS id FROM time_entries t JOIN tickets k ON k.id = t.ticket_id
       WHERE k.contact_id = ? AND t.invoice_id IS NULL AND t.company_id IS NOT NULL
       UNION SELECT id FROM companies WHERE id = ?`,
    )
    .all(contactId, companyId) as { id: string }[];
  for (const { id } of companies) drawDown(ctx, id);
  if (contactId !== null) drawFromContracts(ctx, { contactId });
}

/**
 * Works out again which prepaid block each of the company's unbilled billable entries comes
 * out of (after what its service contracts cover): oldest work first, from the oldest block
 * that covers its date and has minutes left. Time already on an invoice keeps what it took. Records `hours.low` once per newest
 * block when the hours left fall under a tenth of those bought.
 */
function drawDown(ctx: Ctx, companyId: string): void {
  ctx.db
    .prepare(
      `DELETE FROM hour_block_uses WHERE entry_id IN
         (SELECT id FROM time_entries WHERE invoice_id IS NULL AND
           (company_id = ? OR id IN (SELECT entry_id FROM hour_block_uses u
              JOIN hour_blocks b ON b.id = u.block_id WHERE b.company_id = ?)))`,
    )
    .run(companyId, companyId);
  const blocks = blockRows(ctx, companyId).map((b) => ({ ...b, left: b.minutes - b.used }));
  const entries = ctx.db
    .prepare(
      `SELECT id, minutes, work_date FROM time_entries
       WHERE company_id = ? AND billable = 1 AND invoice_id IS NULL ORDER BY work_date, created_at, id`,
    )
    .all(companyId) as { id: string; minutes: number; work_date: string }[];
  const afterContracts = drawFromContracts(ctx, { companyId });
  const use = ctx.db.prepare(
    'INSERT INTO hour_block_uses (block_id, entry_id, minutes) VALUES (?, ?, ?)',
  );
  for (const e of entries) {
    let need = afterContracts.get(e.id) ?? e.minutes;
    for (const b of blocks) {
      if (need === 0) break;
      if (b.left <= 0 || b.starts_on > e.work_date) continue;
      if (b.expires_on !== null && e.work_date > b.expires_on) continue;
      const take = Math.min(need, b.left);
      use.run(b.id, e.id, take);
      b.left -= take;
      need -= take;
    }
  }
  const balance = companyBalance(ctx, companyId);
  const newest = blocks.at(-1);
  if (
    newest !== undefined &&
    balance.boughtMinutes > 0 &&
    balance.leftMinutes * 10 < balance.boughtMinutes
  ) {
    recordEvent(ctx, {
      type: 'hours.low',
      companyId,
      source: 'system',
      idempotencyKey: `hours.low:${newest.id}`,
      properties: {
        companyName: getCompany(ctx, companyId).name,
        leftMinutes: balance.leftMinutes,
        boughtMinutes: balance.boughtMinutes,
      },
    });
  }
}

export interface HourBalance {
  companyId: string;
  companyName: string;
  /** Prepaid minutes in blocks that haven't run out. */
  boughtMinutes: number;
  usedMinutes: number;
  leftMinutes: number;
  /** Billable time not covered by prepaid hours and not on an invoice yet. */
  unbilledMinutes: number;
  blocks: HourBlock[];
}

function companyBalance(
  ctx: Ctx,
  companyId: string,
): { boughtMinutes: number; usedMinutes: number; leftMinutes: number } {
  const today = businessToday(ctx);
  const live = blockRows(ctx, companyId).filter(
    (b) => b.expires_on === null || b.expires_on >= today,
  );
  const bought = live.reduce((n, b) => n + b.minutes, 0);
  const used = live.reduce((n, b) => n + b.used, 0);
  return { boughtMinutes: bought, usedMinutes: used, leftMinutes: bought - used };
}

/** Uncovered minutes of each unbilled billable entry of a company, oldest work first. */
function toBill(ctx: Ctx, companyId: string): TimeEntry[] {
  return listTimeEntries(ctx, { companyId, unbilled: true })
    .filter((e) => e.minutes > e.prepaidMinutes)
    .reverse();
}

/** Prepaid hours and unbilled time per company (all companies with either, or just one). */
export function hourBalances(ctx: Ctx, companyId?: string): HourBalance[] {
  const ids =
    companyId === undefined
      ? (
          ctx.db
            .prepare(
              `SELECT company_id AS id FROM hour_blocks UNION
               SELECT company_id FROM time_entries WHERE company_id IS NOT NULL AND billable = 1 AND invoice_id IS NULL`,
            )
            .all() as { id: string }[]
        ).map((r) => r.id)
      : [getCompany(ctx, companyId).id];
  return ids
    .map((id) => ({
      companyId: id,
      companyName: getCompany(ctx, id).name,
      ...companyBalance(ctx, id),
      unbilledMinutes: toBill(ctx, id).reduce((n, e) => n + e.minutes - e.prepaidMinutes, 0),
      blocks: blockRows(ctx, id).map(blockFromRow),
    }))
    .sort((a, b) => a.companyName.localeCompare(b.companyName));
}

/** One invoice takes at most this many entries; the rest wait for the next bill. */
const MAX_LINES = 200;

/**
 * Puts a company's unbilled billable time that prepaid hours don't cover on a new draft
 * invoice (one line per entry, at the hourly rate) and marks that time as billed, all at
 * once. Asking again bills nothing twice: there is nothing left to bill.
 */
export function billTime(ctx: Ctx, companyId: string): Invoice {
  const company = getCompany(ctx, companyId);
  const { rateCents } = getHourlyRate(ctx);
  if (rateCents === null) throw new SamError('VALIDATION', 'Set an hourly rate first');
  return ctx.db.transaction(() => {
    drawDown(ctx, company.id);
    const entries = toBill(ctx, company.id).slice(0, MAX_LINES);
    if (entries.length === 0) {
      throw new SamError('CONFLICT', `${company.name} has no unbilled time`);
    }
    const invoice = createInvoice(ctx, {
      companyId: company.id,
      lines: entries.map((e) => {
        const minutes = e.minutes - e.prepaidMinutes;
        return {
          name: `${e.label} (${formatMinutes(minutes)}, ${formatDate(e.workDate)})`.slice(0, 200),
          ...(e.note === null ? {} : { description: e.note }),
          quantity: 1,
          unitPrice: Math.round((minutes * rateCents) / 60) / 100,
        };
      }),
    });
    const mark = ctx.db.prepare(
      'UPDATE time_entries SET invoice_id = ?, updated_at = ? WHERE id = ? AND invoice_id IS NULL',
    );
    for (const e of entries) {
      if (mark.run(invoice.id, timestamp(ctx), e.id).changes !== 1) {
        throw new SamError('CONFLICT', 'Some of this time was billed already; try again');
      }
    }
    return invoice;
  })();
}

/** What the public API's description is made from. */
export const timeSchemas = { create: logSchema, update: patchSchema, list: filterSchema };
