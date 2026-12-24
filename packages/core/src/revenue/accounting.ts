import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { given, parseInput } from '../crm/validation.js';
import type { PeriodInput } from '../insights/period.js';
import { splitByWeights } from './split.js';
import { businessDate } from './documents.js';
import { creditNoteLabel, listCreditNotes } from './creditNotes.js';
import { getInvoice } from './invoices.js';
import { defaultCurrency, formatMoney } from './money.js';
import { businessPeriod, ratesOf } from './taxReport.js';
import {
  accountingFiles,
  PROGRAMS,
  takes,
  type AccountingKind,
  type BookEntry,
  type BookLine,
  type BookSetup,
  type Program,
} from './accountingFiles.js';

/**
 * Invoices, credit notes, payments, refunds and expenses as the import files of an accounting
 * program. SAM remembers what was put in, so nothing goes in twice, and says what the program
 * can't take instead of leaving it out quietly.
 */
const KEY = 'accounting_setup';
const code = z.string().trim().max(150);
const setupSchema = z
  .object({
    currency: z.string().trim().toUpperCase().length(3),
    sales: code,
    bank: code,
    expenses: code,
    /** Other accounts for some kinds of expense. */
    categories: z.record(z.string().max(200), code),
    /** The code for each tax rate, by hundredths of a percent ("1900" is 19%). */
    saleTax: z.record(z.string().regex(/^\d{1,5}$/), code),
    costTax: z.record(z.string().regex(/^\d{1,5}$/), code),
    /** Sage 50 and GnuCash need one that exists already. */
    customer: code,
    supplier: code,
    receivable: code,
    payable: code,
    dates: z.enum(['dmy', 'mdy', 'ymd']),
  })
  .partial()
  .strict();

const EMPTY: BookSetup = {
  currency: '',
  sales: '',
  bank: '',
  expenses: '',
  categories: {},
  saleTax: {},
  costTax: {},
  customer: '',
  supplier: '',
  receivable: '',
  payable: '',
  dates: 'dmy',
};

const programOf = (v: unknown): Program => parseInput(z.enum(PROGRAMS), v, 'accounting program');

function allSetups(ctx: Ctx): Partial<Record<Program, BookSetup>> {
  const raw = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').pluck().get(KEY);
  return typeof raw === 'string' ? (JSON.parse(raw) as Partial<Record<Program, BookSetup>>) : {};
}

export function accountingSetup(ctx: Ctx, program: string): BookSetup {
  const saved = allSetups(ctx)[programOf(program)];
  return { ...EMPTY, currency: defaultCurrency(ctx), ...saved };
}

export function saveAccountingSetup(ctx: Ctx, program: string, input: unknown): BookSetup {
  const p = programOf(program);
  const next = { ...accountingSetup(ctx, p), ...given(parseInput(setupSchema, input, 'accounts')) };
  if (p === 'sage' && (next.customer.length > 8 || next.supplier.length > 8)) {
    throw new SamError('VALIDATION', 'An account reference in Sage 50 has 8 characters at most');
  }
  ctx.db
    .prepare(
      `INSERT INTO workspace_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(KEY, JSON.stringify({ ...allSetups(ctx), [p]: next }));
  return next;
}

/** Everything of the period, each with lines that add up to its total. */
function entries(ctx: Ctx, from: string, to: string, setup: BookSetup): BookEntry[] {
  const out: BookEntry[] = [];
  const ids = (sql: string, ...args: string[]) =>
    ctx.db.prepare(sql).all(...args) as Record<string, string>[];
  const who = (invoiceId: string) => {
    const r = ctx.db
      .prepare(
        `SELECT coalesce(o.name, nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''), c.email, 'Customer') AS name,
           coalesce(c.email, '') AS email
         FROM invoices i LEFT JOIN contacts c ON c.id = i.contact_id
         LEFT JOIN companies o ON o.id = i.company_id WHERE i.id = ?`,
      )
      .get(invoiceId) as { name: string; email: string };
    return r;
  };

  for (const { id = '' } of ids(
    `SELECT id FROM invoices WHERE status IN ('open', 'paid') AND issue_date BETWEEN ? AND ? ORDER BY number`,
    from,
    to,
  )) {
    const i = getInvoice(ctx, id);
    out.push({
      kind: 'invoice', id, label: `INV-${String(i.number)}`, date: i.issueDate ?? '', due: i.dueDate ?? i.issueDate ?? '',
      ...who(id), currency: i.currency, cents: i.totalCents, about: '', method: '',
      lines: i.lines.map((l) => ({
        text: `${l.quantity === 1 ? '' : `${String(l.quantity)} x `}${l.name}`,
        netCents: l.netCents, taxCents: l.taxCents, rateBp: l.taxRateBp, category: '',
      })),
    }); // prettier-ignore
  }

  for (const n of listCreditNotes(ctx)
    .filter((c) => c.issueDate >= from && c.issueDate <= to)
    .reverse()) {
    const lines = n.lines.flatMap((l): BookLine[] => {
      if (l.invoiceLineId !== null) {
        return [{ text: l.name, netCents: l.netCents, taxCents: l.taxCents, rateBp: l.taxRateBp, category: '' }]; // prettier-ignore
      }
      // A plain amount is shared over the rates of its invoice, as in the tax report.
      const rates = ratesOf(ctx, n.invoiceId);
      const [net, tax] = [
        splitByWeights(l.netCents, rates.map((r) => r.net)),
        splitByWeights(l.taxCents, rates.map((r) => r.tax)),
      ]; // prettier-ignore
      return rates.map((r, k) => ({ text: l.name, netCents: net[k] ?? 0, taxCents: tax[k] ?? 0, rateBp: r.rate, category: '' })); // prettier-ignore
    });
    out.push({
      kind: 'credit_note', id: n.id, label: creditNoteLabel(n), date: n.issueDate, due: n.issueDate,
      ...who(n.invoiceId), currency: n.currency, cents: n.totalCents, about: n.invoice, method: '', lines,
    }); // prettier-ignore
  }

  const money = (kind: 'payment' | 'refund', rows: Record<string, string | number>[]) => {
    for (const r of rows) {
      const date = businessDate(ctx, new Date(String(r.at)));
      if (date < from || date > to) continue;
      const invoice = `INV-${String(r.number)}`;
      out.push({
        kind, id: String(r.id), label: `${kind === 'payment' ? 'Payment for' : 'Refund on'} ${invoice}`, date, due: date,
        ...who(String(r.invoice)), currency: String(r.currency), cents: Number(r.cents), about: invoice,
        method: String(r.method), lines: [],
      }); // prettier-ignore
    }
  };
  money(
    'payment',
    ids(`SELECT p.id, p.amount_cents AS cents, p.paid_at AS at, p.method, i.id AS invoice, i.number, i.currency
         FROM payments p JOIN invoices i ON i.id = p.invoice_id ORDER BY p.paid_at, p.rowid`),
  );
  money(
    'refund',
    ids(`SELECT r.id, r.amount_cents AS cents, coalesce(r.finished_at, r.created_at) AS at, p.method, i.id AS invoice, i.number, i.currency
         FROM refunds r JOIN payments p ON p.id = r.payment_id JOIN invoices i ON i.id = p.invoice_id
         WHERE r.status = 'done' ORDER BY r.created_at, r.rowid`),
  );

  const costs = ctx.db
    .prepare(
      `SELECT e.id, e.amount_cents AS cents, e.currency, e.spent_on AS date, e.category, r.tax_cents AS tax,
         coalesce(s.name, r.shop, e.category) AS name, coalesce(e.note, '') AS note
       FROM expenses e LEFT JOIN suppliers s ON s.id = e.supplier_id
       LEFT JOIN expense_receipts r ON r.expense_id = e.id
       WHERE e.spent_on BETWEEN ? AND ? ORDER BY e.spent_on, e.rowid`,
    )
    .all(from, to) as {
    id: string; cents: number; currency: string; date: string; category: string; tax: number | null; name: string; note: string;
  }[]; // prettier-ignore
  for (const e of costs) {
    const tax = e.tax ?? 0;
    const net = e.cents - tax;
    // A receipt tells the tax, not the rate: the rate you use that gives this tax, to 2 cents.
    const fits = Object.keys(setup.costTax)
      .map(Number)
      .find((r) => r > 0 && Math.abs(Math.round((net * r) / 10_000) - tax) <= 2);
    const rateBp = tax === 0 ? 0 : (fits ?? (net > 0 ? Math.round((tax / net) * 1000) * 10 : 0));
    out.push({
      kind: 'expense', id: e.id, label: `${e.category}, ${e.date}`, date: e.date, due: e.date, name: e.name, email: '',
      currency: e.currency, cents: e.cents, about: e.note, method: '',
      lines: [{ text: e.note === '' ? e.category : `${e.category}: ${e.note}`, netCents: net, taxCents: tax, rateBp, category: e.category }],
    }); // prettier-ignore
  }
  return out;
}

export interface AccountingRow {
  kind: AccountingKind;
  id: string;
  label: string;
  name: string;
  date: string;
  currency: string;
  cents: number;
  taxCents: number;
}
export interface AccountingPreview {
  program: Program;
  from: string;
  to: string;
  /** What goes into the files, to compare with what the program says after the import. */
  totals: { kind: AccountingKind; currency: string; count: number; cents: number; taxCents: number }[]; // prettier-ignore
  ready: AccountingRow[];
  /** What this program can't take from a file, with why: to type in by hand. */
  byHand: (AccountingRow & { why: string })[];
  /** Left out because it is marked as put in already. */
  alreadySent: number;
  /** Put in before, and changed or taken back in SAM since. */
  changed: { kind: AccountingKind; label: string; what: string }[];
  /** Settings that are still missing for these files. */
  missing: string[];
  notes: string[];
  categories: string[];
  saleRates: number[];
  costRates: number[];
}

function gather(ctx: Ctx, program: Program, input: PeriodInput) {
  const setup = accountingSetup(ctx, program);
  const { from, to } = businessPeriod(ctx, input);
  const sent = new Map(
    (
      ctx.db.prepare('SELECT * FROM accounting_sent WHERE program = ?').all(program) as {
        kind: AccountingKind; record_id: string; label: string; cents: number; currency: string;
      }[]
    ).map((s) => [`${s.kind} ${s.record_id}`, s]),
  ); // prettier-ignore
  const all = entries(ctx, from, to, setup);
  const waiting = all.filter((e) => !sent.has(`${e.kind} ${e.id}`));
  const ready: BookEntry[] = [];
  const byHand: { entry: BookEntry; why: string }[] = [];
  for (const entry of waiting) {
    const why = takes(program, entry, setup);
    if (why === null) ready.push(entry);
    else byHand.push({ entry, why });
  }
  return { setup, from, to, sent, all, waiting, ready, byHand };
}

/** What was put in earlier and is no longer the same here. */
function changedSince(
  ctx: Ctx,
  sent: Iterable<{
    kind: AccountingKind;
    record_id: string;
    label: string;
    cents: number;
    currency: string;
  }>,
) {
  const now: Record<AccountingKind, string> = {
    invoice: "SELECT total_cents FROM invoices WHERE id = ? AND status <> 'void'",
    credit_note: 'SELECT total_cents FROM credit_notes WHERE id = ?',
    payment: 'SELECT amount_cents FROM payments WHERE id = ?',
    refund: 'SELECT amount_cents FROM refunds WHERE id = ?',
    expense: 'SELECT amount_cents FROM expenses WHERE id = ?',
  };
  return [...sent].flatMap((s) => {
    const cents = ctx.db.prepare(now[s.kind]).pluck().get(s.record_id) as number | undefined;
    if (cents === s.cents) return [];
    const was = formatMoney(s.cents, s.currency);
    return [{
      kind: s.kind,
      label: s.label,
      what: cents === undefined ? `taken back in SAM; it was put in with ${was}` : `now ${formatMoney(cents, s.currency)}; it was put in with ${was}`,
    }]; // prettier-ignore
  });
}

const taxOf = (e: BookEntry) => e.lines.reduce((n, l) => n + l.taxCents, 0);
const rowOf = (e: BookEntry): AccountingRow => ({
  kind: e.kind, id: e.id, label: e.label, name: e.name, date: e.date, currency: e.currency, cents: e.cents, taxCents: taxOf(e),
}); // prettier-ignore

export function accountingPreview(
  ctx: Ctx,
  program: string,
  period: PeriodInput = {},
): AccountingPreview {
  const p = programOf(program);
  const g = gather(ctx, p, period);
  const totals = new Map<string, AccountingPreview['totals'][number]>();
  for (const e of g.ready) {
    const key = `${e.kind} ${e.currency}`;
    const t = totals.get(key) ?? { kind: e.kind, currency: e.currency, count: 0, cents: 0, taxCents: 0 };
    totals.set(key, { ...t, count: t.count + 1, cents: t.cents + e.cents, taxCents: t.taxCents + taxOf(e) });
  } // prettier-ignore
  const made = accountingFiles(p, g.ready, g.setup);
  const rates = (kinds: AccountingKind[]) =>
    [...new Set(g.all.filter((e) => kinds.includes(e.kind)).flatMap((e) => e.lines.map((l) => l.rateBp)))].sort((a, b) => b - a); // prettier-ignore
  return {
    program: p,
    from: g.from,
    to: g.to,
    totals: [...totals.values()],
    ready: g.ready.map(rowOf),
    byHand: g.byHand.map(({ entry, why }) => ({ ...rowOf(entry), why })),
    alreadySent: g.all.length - g.waiting.length,
    changed: changedSince(ctx, g.sent.values()),
    missing: made.missing,
    notes: made.notes,
    categories: [...new Set(g.all.flatMap((e) => e.lines.map((l) => l.category)).filter(Boolean))].sort(), // prettier-ignore
    saleRates: rates(['invoice', 'credit_note']),
    costRates: rates(['expense']),
  };
}

/** The files themselves, by name. Refused while an account or tax code is missing. */
export function accountingExport(
  ctx: Ctx,
  program: string,
  period: PeriodInput = {},
): { name: string; files: Record<string, string> } {
  const p = programOf(program);
  const g = gather(ctx, p, period);
  const made = accountingFiles(p, g.ready, g.setup, g.byHand);
  if (made.missing.length > 0) {
    throw new SamError('VALIDATION', `Fill these in first: ${made.missing.join(', ')}`);
  }
  if (Object.keys(made.files).length === 0) {
    throw new SamError('VALIDATION', 'There is nothing new in this period');
  }
  return { name: `${p} ${g.from} to ${g.to}`, files: made.files };
}

const markSchema = z
  .array(z.object({ kind: z.enum(['invoice', 'credit_note', 'payment', 'refund', 'expense']), id: z.string(), cents: z.number().int() }).strict())
  .min(1)
  .max(20_000); // prettier-ignore

/**
 * Marks exactly what a person saw as put in. One that changed meanwhile is not marked, so it
 * comes back in the next files with what it is now.
 */
export function markAccountingSent(
  ctx: Ctx,
  program: string,
  period: PeriodInput,
  input: unknown,
): { marked: number; changed: number } {
  const p = programOf(program);
  const wanted = parseInput(markSchema, input, 'records');
  const now = new Map(gather(ctx, p, period).waiting.map((e) => [`${e.kind} ${e.id}`, e]));
  const add = ctx.db.prepare(
    `INSERT INTO accounting_sent (program, kind, record_id, label, cents, currency, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  );
  return ctx.db.transaction(() => {
    let marked = 0;
    for (const w of wanted) {
      const e = now.get(`${w.kind} ${w.id}`);
      if (e?.cents !== w.cents) continue;
      marked += add.run(p, e.kind, e.id, e.label, e.cents, e.currency, timestamp(ctx)).changes;
    }
    return { marked, changed: wanted.length - marked };
  })();
}

/** Takes the marks of a period off again, when an import went wrong and was removed there. */
export function unmarkAccountingSent(ctx: Ctx, program: string, period: PeriodInput): number {
  const p = programOf(program);
  const { all } = gather(ctx, p, period);
  const drop = ctx.db.prepare(
    'DELETE FROM accounting_sent WHERE program = ? AND kind = ? AND record_id = ?',
  );
  return ctx.db.transaction(() => all.reduce((n, e) => n + drop.run(p, e.kind, e.id).changes, 0))();
}
