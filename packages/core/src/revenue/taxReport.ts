import type { Ctx } from '../crm/context.js';
import { resolvePeriod, type PeriodInput } from '../insights/period.js';
import { csvCell } from '../util/csv.js';
import type { CreditLine } from './creditNotes.js';
import { addDays, businessToday } from './documents.js';
import { splitByWeights } from './split.js';

/**
 * Tax charged in a period, by currency and rate, with credit notes taken off. It goes by the date
 * on the invoice and on the credit note, not by when the money came in. Drafts and voided
 * invoices are left out.
 */
export interface TaxRow {
  currency: string;
  taxRateBp: number;
  /** Before tax, on invoices. */
  salesCents: number;
  taxCents: number;
  /** Before tax, on credit notes. */
  creditedCents: number;
  creditedTaxCents: number;
}

export interface TaxReport {
  /** Both days are included. */
  from: string;
  to: string;
  rows: TaxRow[];
  totals: Omit<TaxRow, 'taxRateBp'>[];
}

/** A period as business dates: `from` and `to` are both included. */
export function businessPeriod(ctx: Ctx, input: PeriodInput = {}): { from: string; to: string } {
  const noon = new Date(`${businessToday(ctx)}T12:00:00Z`);
  const p = resolvePeriod({ ...ctx, now: () => noon }, input, 'this_quarter');
  return { from: p.start.slice(0, 10), to: addDays(p.end.slice(0, 10), -1) };
}

/** What a rate took of each invoice, to share out credits that name only an amount. */
export function ratesOf(ctx: Ctx, invoiceId: string) {
  return ctx.db
    .prepare(
      `SELECT tax_rate_bp AS rate, sum(net_cents) AS net, sum(tax_cents) AS tax FROM line_items
       WHERE invoice_id = ? GROUP BY tax_rate_bp ORDER BY tax_rate_bp DESC`,
    )
    .all(invoiceId) as { rate: number; net: number; tax: number }[];
}

export function taxReport(ctx: Ctx, input: PeriodInput = {}): TaxReport {
  const { from, to } = businessPeriod(ctx, input);
  const rows = new Map<string, TaxRow>();
  const add = (currency: string, rate: number, part: Partial<TaxRow>) => {
    const key = `${currency} ${String(rate)}`;
    const r = rows.get(key) ?? {
      currency,
      taxRateBp: rate,
      salesCents: 0,
      taxCents: 0,
      creditedCents: 0,
      creditedTaxCents: 0,
    };
    r.salesCents += part.salesCents ?? 0;
    r.taxCents += part.taxCents ?? 0;
    r.creditedCents += part.creditedCents ?? 0;
    r.creditedTaxCents += part.creditedTaxCents ?? 0;
    rows.set(key, r);
  };
  const sales = ctx.db
    .prepare(
      `SELECT i.currency, l.tax_rate_bp AS rate, sum(l.net_cents) AS net, sum(l.tax_cents) AS tax
       FROM invoices i JOIN line_items l ON l.invoice_id = i.id
       WHERE i.status IN ('open', 'paid') AND i.issue_date BETWEEN ? AND ?
       GROUP BY i.currency, l.tax_rate_bp`,
    )
    .all(from, to) as { currency: string; rate: number; net: number; tax: number }[];
  for (const s of sales) add(s.currency, s.rate, { salesCents: s.net, taxCents: s.tax });
  const credits = ctx.db
    .prepare(
      'SELECT invoice_id, currency, lines FROM credit_notes WHERE issue_date BETWEEN ? AND ?',
    )
    .all(from, to) as { invoice_id: string; currency: string; lines: string }[];
  for (const c of credits) {
    for (const l of JSON.parse(c.lines) as CreditLine[]) {
      if (l.invoiceLineId !== null) {
        add(c.currency, l.taxRateBp, { creditedCents: l.netCents, creditedTaxCents: l.taxCents });
        continue;
      }
      const rates = ratesOf(ctx, c.invoice_id);
      const net = splitByWeights(
        l.netCents,
        rates.map((r) => r.net),
      );
      const tax = splitByWeights(
        l.taxCents,
        rates.map((r) => r.tax),
      );
      rates.forEach((r, i) => {
        add(c.currency, r.rate, { creditedCents: net[i] ?? 0, creditedTaxCents: tax[i] ?? 0 });
      });
    }
  }
  const sorted = [...rows.values()].sort(
    (a, b) => a.currency.localeCompare(b.currency) || b.taxRateBp - a.taxRateBp,
  );
  const totals = new Map<string, Omit<TaxRow, 'taxRateBp'>>();
  for (const { taxRateBp: _rate, ...r } of sorted) {
    const t = totals.get(r.currency);
    if (t === undefined) totals.set(r.currency, { ...r });
    else {
      t.salesCents += r.salesCents;
      t.taxCents += r.taxCents;
      t.creditedCents += r.creditedCents;
      t.creditedTaxCents += r.creditedTaxCents;
    }
  }
  return { from, to, rows: sorted, totals: [...totals.values()] };
}

/** The tax report as a spreadsheet file. */
export function taxReportCsv(ctx: Ctx, input: PeriodInput = {}): { name: string; text: string } {
  const r = taxReport(ctx, input);
  const plain = (cents: number) => (cents / 100).toFixed(2);
  const table = [
    [
      'From',
      'To',
      'Currency',
      'Tax rate %',
      'Sales before tax',
      'Tax charged',
      'Credited before tax',
      'Tax credited',
      'Sales left',
      'Tax left',
    ],
    ...r.rows.map((x) => [
      r.from,
      r.to,
      x.currency,
      String(x.taxRateBp / 100),
      plain(x.salesCents),
      plain(x.taxCents),
      plain(x.creditedCents),
      plain(x.creditedTaxCents),
      plain(x.salesCents - x.creditedCents),
      plain(x.taxCents - x.creditedTaxCents),
    ]),
  ];
  // A minus sign would be taken for a formula, but these are plain numbers made here.
  const cell = (v: string) => (/^-?\d+(\.\d+)?$/.test(v) ? v : csvCell(v));
  return {
    name: `Tax ${r.from} to ${r.to}.csv`,
    // The mark at the start makes spreadsheet apps read it as UTF-8.
    text: `\ufeff${table.map((row) => row.map(cell).join(',')).join('\r\n')}\r\n`,
  };
}
