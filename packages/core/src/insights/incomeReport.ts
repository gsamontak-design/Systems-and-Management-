import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { convertCents } from '../revenue/currency.js';
import { addDays, businessDate, businessToday } from '../revenue/documents.js';
import { currencyInput } from '../revenue/money.js';
import { MONTHS_PER, periodDate, type BillingUnit } from '../revenue/recurring.js';
import { csvCell } from '../util/csv.js';

/**
 * What contracts and repeat invoices bring in a month, and how that moved: what was there at the
 * start of each month, what came new, grew, shrank or ended, and what is there at its end.
 *
 * It looks at what was so on the last day of each month: a repeat invoice counts with what it
 * really billed for the period of that day, before tax, and a contract with the price it had
 * then. A contract paid by a repeat invoice counts through that invoice only.
 */
interface Amount {
  cents: number;
  currency: string;
}
interface Stream {
  id: string;
  kind: 'repeat invoice' | 'contract';
  name: string;
  who: string;
  contactId: string | null;
  companyId: string | null;
  at: (day: string) => Amount | null;
}

export type IncomeMove = 'start' | 'new' | 'more' | 'less' | 'ended' | 'end';

export interface IncomeMonth {
  /** 2026-12 */
  month: string;
  /** The day its end was looked at: its last, or today. */
  until: string;
  currency: string;
  start: number;
  new: number;
  more: number;
  /** These two are taken off. */
  less: number;
  ended: number;
  end: number;
  /** How many contracts and repeat invoices bring in the amount at the end. */
  count: number;
}

export interface IncomeItem {
  id: string;
  kind: Stream['kind'];
  name: string;
  who: string;
  contactId: string | null;
  companyId: string | null;
  /** A month: before, and after. */
  before: number;
  after: number;
  /** It had brought something in before, and stopped for a while. */
  again: boolean;
}

export interface IncomeReport {
  months: IncomeMonth[];
  /** Contracts in no number, as SAM does not know what they bring in. */
  noValue: number;
  /** With one currency for all: the day whose exchange rate was used, and what has no rate. */
  rateOf: string | null;
  leftOut: string[];
}

const WHO = `coalesce(co.name, nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''), c.email, 'Someone')`;

function repeatInvoices(ctx: Ctx): Stream[] {
  const subs = ctx.db
    .prepare(
      `SELECT r.id, r.name, r.unit, r.every, r.status, r.anchor_date, r.next_date, r.cancelled_at,
         r.contact_id AS contactId, c.company_id AS companyId, ${WHO} AS who
       FROM recurring_invoices r JOIN contacts c ON c.id = r.contact_id
       LEFT JOIN companies co ON co.id = c.company_id`,
    )
    .all() as {
    id: string;
    name: string;
    unit: BillingUnit;
    every: number;
    status: string;
    anchor_date: string;
    next_date: string | null;
    cancelled_at: string | null;
    contactId: string;
    companyId: string | null;
    who: string;
  }[];
  const billed = ctx.db.prepare(
    `SELECT period, currency, subtotal_cents - discount_cents AS cents FROM invoices
     WHERE subscription_id = ? AND status IN ('open', 'paid') ORDER BY period DESC`,
  );
  return subs.map((s) => {
    const months = MONTHS_PER[s.unit] * s.every;
    // The first day each bill no longer covers, counted from the start so month ends stay so.
    const starts: string[] = [];
    const endOf = (period: string) => {
      while ((starts.at(-1) ?? '') <= period) {
        starts.push(periodDate(s.anchor_date, s.unit, s.every, starts.length));
      }
      return starts.find((d) => d > period) ?? period;
    };
    const bills = (billed.all(s.id) as (Amount & { period: string })[]).map((b) => ({
      ...b,
      end: endOf(b.period),
    }));
    const stopped = s.cancelled_at === null ? null : businessDate(ctx, new Date(s.cancelled_at));
    return {
      ...{ id: s.id, kind: 'repeat invoice' as const, name: s.name, who: s.who },
      ...{ contactId: s.contactId, companyId: s.companyId },
      at: (day) => {
        const bill = bills.find((b) => b.period <= day);
        if (bill === undefined || (stopped !== null && day >= stopped)) return null;
        // Due but not made yet: it goes on. Otherwise nobody was billed for this day.
        const due = s.status === 'active' && s.next_date !== null && s.next_date <= day;
        return day < bill.end || due
          ? { cents: Math.round(bill.cents / months), currency: bill.currency }
          : null;
      },
    };
  });
}

function contracts(ctx: Ctx): { streams: Stream[]; noValue: number } {
  const rows = ctx.db
    .prepare(
      `SELECT s.id, s.name, s.starts_on, s.ends_on, s.monthly_cents, s.contact_id AS contactId,
         s.company_id AS companyId, ${WHO} AS who
       FROM service_contracts s LEFT JOIN contacts c ON c.id = s.contact_id
       LEFT JOIN companies co ON co.id = s.company_id WHERE s.recurring_invoice_id IS NULL`,
    )
    .all() as {
    id: string;
    name: string;
    starts_on: string;
    ends_on: string | null;
    monthly_cents: number | null;
    contactId: string | null;
    companyId: string | null;
    who: string;
  }[];
  const prices = ctx.db.prepare(
    'SELECT since, cents, currency FROM contract_prices WHERE contract_id = ? AND cents IS NOT NULL ORDER BY since DESC',
  );
  const pauses = ctx.db.prepare(
    'SELECT from_on, until_on FROM contract_pauses WHERE contract_id = ?',
  );
  const known = rows.filter((r) => r.monthly_cents !== null);
  return {
    noValue: rows.length - known.length,
    streams: known.map((r) => {
      const had = (prices.all(r.id) as (Amount & { since: string })[]).map((p) => ({
        ...p,
        from: businessDate(ctx, new Date(p.since)),
      }));
      const off = pauses.all(r.id) as { from_on: string; until_on: string }[];
      return {
        ...{ id: r.id, kind: 'contract' as const, name: r.name, who: r.who },
        ...{ contactId: r.contactId, companyId: r.companyId },
        at: (day) => {
          if (day < r.starts_on || (r.ends_on !== null && day > r.ends_on)) return null;
          if (off.some((p) => p.from_on <= day && p.until_on >= day)) return null;
          // Before the first price SAM knows, that one is the best there is.
          return had.find((p) => p.from <= day) ?? had.at(-1) ?? null;
        },
      };
    }),
  };
}

const optionsSchema = z
  .object({
    months: z.number().int().min(1).max(60).default(12),
    /** Everything in this currency; without it, each currency apart. */
    currency: currencyInput.optional(),
  })
  .strict();
export type IncomeOptions = z.input<typeof optionsSchema>;

interface Seen extends IncomeItem {
  month: string;
  currency: string;
  move: 'new' | 'more' | 'less' | 'ended' | 'same';
}

function work(ctx: Ctx, options: IncomeOptions) {
  const o = parseInput(optionsSchema, options, 'report');
  const today = businessToday(ctx);
  const { streams, noValue } = contracts(ctx);
  const [y = 0, m = 1] = today.split('-').map(Number);
  const firstOf = (back: number) =>
    new Date(Date.UTC(y, m - 1 - back, 1)).toISOString().slice(0, 10);
  const months = Array.from({ length: o.months }, (_, i) => {
    const back = o.months - 1 - i;
    const last = addDays(firstOf(back - 1), -1);
    return {
      month: firstOf(back).slice(0, 7),
      before: addDays(firstOf(back), -1),
      until: last < today ? last : today,
    };
  });
  const leftOut = new Set<string>();
  const seen: Seen[] = [];
  for (const s of [...repeatInvoices(ctx), ...streams]) {
    // One rate for all months: a moving rate would look like customers paying more or less.
    const at = (day: string): Amount | null => {
      const a = s.at(day);
      if (a === null || a.cents === 0) return null;
      if (o.currency === undefined) return { cents: a.cents, currency: a.currency };
      const cents = convertCents(ctx, a.cents, a.currency, o.currency, today);
      if (cents === null) leftOut.add(a.currency);
      return cents === null ? null : { cents, currency: o.currency };
    };
    const { at: _at, ...item } = s;
    const had = new Set<string>();
    let before = at(months[0]?.before ?? today);
    for (const { month, until } of months) {
      const after = at(until);
      for (const currency of new Set([before, after].flatMap((a) => a?.currency ?? []))) {
        const was = before?.currency === currency ? before.cents : 0;
        const is = after?.currency === currency ? after.cents : 0;
        seen.push({
          ...{ ...item, month, currency, before: was, after: is },
          again: was === 0 && had.has(currency),
          move: was === 0 ? 'new' : is === 0 ? 'ended' : is > was ? 'more' : is < was ? 'less' : 'same', // prettier-ignore
        });
        had.add(currency);
      }
      before = after;
    }
  }
  return { months, seen, noValue, leftOut: [...leftOut].sort(), today, currency: o.currency };
}

export function incomeReport(ctx: Ctx, options: IncomeOptions = {}): IncomeReport {
  const { months, seen, noValue, leftOut, today, currency } = work(ctx, options);
  const currencies = [...new Set(seen.map((s) => s.currency))].sort();
  return {
    months: currencies.flatMap((c) =>
      months.map(({ month, until }) => {
        const mine = seen.filter((s) => s.currency === c && s.month === month);
        const sum = (of: (s: Seen) => number) => mine.reduce((n, s) => n + of(s), 0);
        const moved = (move: Seen['move']) =>
          Math.abs(sum((s) => (s.move === move ? s.after - s.before : 0)));
        return {
          ...{ month, until, currency: c, start: sum((s) => s.before) },
          ...{ new: moved('new'), more: moved('more'), less: moved('less'), ended: moved('ended') },
          ...{ end: sum((s) => s.after), count: mine.filter((s) => s.after > 0).length },
        };
      }),
    ),
    noValue,
    rateOf: currency === undefined ? null : today,
    leftOut,
  };
}

/** The contracts and repeat invoices behind one number of the report. */
export function incomeBehind(
  ctx: Ctx,
  input: IncomeOptions & { month: string; of: string; what: IncomeMove },
): IncomeItem[] {
  const { month, of, what, ...options } = input;
  const mine = work(ctx, options).seen.filter((s) => s.month === month && s.currency === of);
  return mine
    .filter((s) =>
      what === 'start' ? s.before > 0 : what === 'end' ? s.after > 0 : s.move === what,
    )
    .map(({ month: _m, currency: _c, move: _v, ...item }) => item)
    .sort((a, b) => Math.abs(b.after - b.before) - Math.abs(a.after - a.before) || b.after - a.after || a.who.localeCompare(b.who)); // prettier-ignore
}

/** The report as a file for a spreadsheet. */
export function incomeReportFile(
  ctx: Ctx,
  options: IncomeOptions = {},
): { name: string; csv: string } {
  const { months } = incomeReport(ctx, options);
  if (months.length === 0) throw new SamError('CONFLICT', 'There is nothing in this report yet');
  const rows = months.map((r) => [
    r.month,
    r.until,
    r.currency,
    ...[r.start, r.new, r.more, r.less, r.ended, r.end].map((n) => (n / 100).toFixed(2)),
    r.count,
  ]);
  const head = ['Month', 'Looked at on', 'Currency', 'At the start', 'New', 'More', 'Less', 'Ended', 'At the end', 'Contracts and repeat invoices']; // prettier-ignore
  return {
    name: `contract-income-${businessToday(ctx)}.csv`,
    csv: `\ufeff${[head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`,
  };
}
