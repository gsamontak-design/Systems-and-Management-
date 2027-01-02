import { z } from 'zod';
import type { Workspace } from '../config/workspace.js';
import { getContact } from '../crm/contacts.js';
import type { Ctx } from '../crm/context.js';
import { createFileLink, type FileLink } from '../crm/fileLinks.js';
import { attachFile } from '../crm/files.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { convertedSql, missingRates, MONEY_IN } from '../revenue/currency.js';
import { businessDate, businessToday, formatDate, needSettings } from '../revenue/documents.js';
import { receivables } from '../revenue/invoices.js';
import { defaultCurrency, formatMoney } from '../revenue/money.js';
import { listRecurringInvoices } from '../revenue/recurring.js';
import { wordsPdf, type Words } from '../revenue/wordsPdf.js';
import { listAssets } from '../service/assets.js';
import { listContracts } from '../service/contracts.js';
import { listWrittenContracts } from '../service/writtenContracts.js';
import { getSettings } from '../settings/settings.js';
import { audit } from '../team/audit.js';
import type { User } from '../team/users.js';
import { listOurWays } from '../team/ourWays.js';
import { hideWords } from '../util/hideWords.js';

/**
 * The file somebody asks for before they buy a business: what comes in, from whom and for what
 * work, how much hangs on one customer, and what stays when the owner leaves. Customers have
 * letters instead of names until the owner decides otherwise.
 */
export interface Handover {
  currency: string;
  /** Currencies without an exchange rate: what was paid in them is not counted. */
  leftOut: string[];
  years: { year: string; cents: number }[];
  customers: { name: string; cents: number; share: number }[];
  /** How many more customers paid in the last 12 months than are listed. */
  moreCustomers: number;
  work: { name: string; cents: number; share: number }[];
  /** Part of the last 12 months' income, 0 to 1. */
  biggestShare: number | null;
  topFiveShare: number | null;
  yearCents: number;
  repeat: { name: string; customer: string; monthly: string }[];
  repeatMonthly: string[];
  contracts: { name: string; customer: string; until: string | null }[];
  equipment: { name: string; kind: string; boughtOn: string | null }[];
  ways: { name: string; steps: number }[];
  owed: string[];
  /** From 0 to 100: how many of the questions below have an answer. */
  ready: number;
  checks: { ok: boolean; what: string; todo: string | null }[];
}

const LISTED = 10;
const share = (part: number, whole: number) => (whole <= 0 ? 0 : part / whole);

export function handover(ctx: Ctx, options: { names?: boolean } = {}): Handover {
  const currency = defaultCurrency(ctx);
  const home = (cents: string, cur: string, day: string) => convertedSql(ctx, cents, cur, day);
  const now = ctx.now();
  const today = businessToday(ctx);
  const since = new Date(now.getTime() - 365 * 86_400_000).toISOString();
  const paid = `(SELECT substr(m.paid_at, 1, 10) AS day, m.contact_id, ${home('m.kept', 'm.currency', 'substr(m.paid_at, 1, 10)')} AS cents FROM ${MONEY_IN} m)`;
  const years = ctx.db
    .prepare(
      `SELECT substr(day, 1, 4) AS year, CAST(round(sum(cents)) AS INTEGER) AS cents FROM ${paid}
       GROUP BY 1 HAVING sum(cents) <> 0 ORDER BY 1`,
    )
    .all() as Handover['years'];
  // A company counts as one customer, however many of its people were on the invoices.
  const payers = ctx.db
    .prepare(
      `SELECT CASE WHEN c.company_id IS NOT NULL THEN 'company:' || c.company_id WHEN c.id IS NOT NULL THEN 'contact:' || c.id ELSE '' END AS id,
         coalesce((SELECT name FROM companies WHERE id = c.company_id), nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''), c.email, 'Not known') AS name,
         CAST(round(sum(p.cents)) AS INTEGER) AS cents
       FROM ${paid} p LEFT JOIN contacts c ON c.id = p.contact_id WHERE p.day >= ? GROUP BY 1 HAVING sum(p.cents) > 0 ORDER BY 3 DESC, 1`,
    )
    .all(since.slice(0, 10)) as { id: string; name: string; cents: number }[];
  const yearCents = payers.reduce((n, p) => n + p.cents, 0);
  const known = payers.filter((p) => p.id !== '');
  const letters = new Map(known.map((p, i) => [p.id, `Customer ${letter(i)}`]));
  const hide = new Set<string>();
  const person = ctx.db.prepare('SELECT first_name AS first, last_name AS last, company_id AS company FROM contacts WHERE id = ?'); // prettier-ignore
  const companyName = ctx.db.prepare('SELECT name FROM companies WHERE id = ?').pluck();
  /** What a customer is called in the file. Hidden ones are kept out of every other text too. */
  const called = (o: { contactId: string | null; companyId?: string | null }): string => {
    const c = person.get(o.contactId) as { first: string | null; last: string | null; company: string | null } | undefined; // prettier-ignore
    const companyId = o.companyId ?? c?.company ?? null;
    const company = (companyName.get(companyId) as string | undefined) ?? '';
    const name = [c?.first, c?.last].filter(Boolean).join(' ');
    for (const w of [company, name, c?.first ?? '', c?.last ?? '']) if (w.length > 2) hide.add(w);
    const key = companyId !== null ? `company:${companyId}` : c === undefined ? null : `contact:${o.contactId ?? ''}`; // prettier-ignore
    if (key === null) return 'no customer named';
    if (options.names === true) return company || name || 'a customer';
    if (!letters.has(key)) letters.set(key, `Customer ${letter(letters.size)}`);
    return letters.get(key) ?? '';
  };
  const payerPeople = ctx.db
    .prepare(
      `SELECT DISTINCT contact_id FROM invoices WHERE contact_id IS NOT NULL AND coalesce(issue_date, substr(created_at, 1, 10)) >= ?`,
    )
    .pluck()
    .all(since.slice(0, 10)) as string[];
  for (const contactId of payerPeople) called({ contactId });
  const text = (t: string) => (options.names === true ? t : hideWords(t, [...hide]));
  const work = ctx.db
    .prepare(
      `SELECT coalesce((SELECT name FROM products WHERE id = l.product_id), l.name) AS name,
         CAST(round(sum(${home('l.net_cents', 'i.currency', "coalesce(i.issue_date, substr(i.created_at, 1, 10))")})) AS INTEGER) AS cents
       FROM line_items l JOIN invoices i ON i.id = l.invoice_id
       WHERE i.status IN ('open', 'paid') AND coalesce(i.issue_date, substr(i.created_at, 1, 10)) >= ?
       GROUP BY lower(1), 1 HAVING cents > 0 ORDER BY 2 DESC, 1`,
    )
    .all(since.slice(0, 10)) as { name: string; cents: number }[]; // prettier-ignore
  const billed = work.reduce((n, w) => n + w.cents, 0);

  const repeat = listRecurringInvoices(ctx, { status: 'active' });
  const monthly = new Map<string, number>();
  for (const r of repeat) monthly.set(r.currency, (monthly.get(r.currency) ?? 0) + r.monthlyCents);
  const support = listContracts(ctx).filter((c) => c.status === 'running' || c.status === 'paused');
  const written = listWrittenContracts(ctx).filter(
    (c) => c.status === 'signed' && (c.endsOn === null || c.endsOn >= today),
  );
  // Without a customer it belongs to the business itself.
  const equipment = listAssets(ctx).filter(
    (a) => a.contactId === null && a.companyId === null && a.status !== 'retired',
  );
  const ways = listOurWays(ctx);
  const owed = receivables(ctx);
  const late = owed.some((o) => o.overdueCents > o.openCents / 4);

  const biggest = known[0] === undefined ? null : share(known[0].cents, yearCents);
  const check = (ok: boolean, what: string, todo: string) => ({ ok, what, todo: ok ? null : todo });
  const checks = [
    check(years.length >= 3, 'Income of three years', 'Bring in older invoices, so that three years can be seen.'),
    check(known.length > 0 && payers.every((p) => p.id !== '' || p.cents < yearCents / 20), 'Income by customer', 'Put a customer on every invoice.'),
    check(biggest !== null && biggest <= 0.25, 'No customer is more than a quarter of the income', 'One customer is a large part of your income. A longer contract with them, or more customers, makes this safer for a buyer.'),
    check(repeat.length > 0 || support.length > 0, 'Income that comes back by itself', 'Set up repeat invoices or contracts for customers who come back.'),
    check(written.length > 0, 'Signed contracts', 'Have your agreements signed in SAM, so that a buyer can see they exist.'),
    check(equipment.length > 0, 'A list of equipment', 'Add what the business owns on the Equipment page, without a customer.'),
    check(ways.length >= 5, 'How the work is done', `Write down how you do things. There ${ways.length === 1 ? 'is 1' : `are ${String(ways.length)}`}, and 5 is a good start.`),
    check(!late, 'Invoices are paid on time', 'More than a quarter of what customers owe is late. Send reminders.'),
    check((getSettings(ctx)?.postalAddress ?? '') !== '', 'Details of the business', 'Fill in the details of the business in Settings.'),
  ]; // prettier-ignore
  const repeating = repeat.map((r) => ({ name: r.name, customer: called(r), monthly: formatMoney(r.monthlyCents, r.currency) })); // prettier-ignore
  const contracts = [
    ...support.map((c) => ({ name: c.name, customer: called(c), until: c.endsOn })),
    ...written.map((c) => ({ name: c.title, customer: called(c), until: c.endsOn })),
  ];
  const plain = <T extends { name: string }>(rows: T[]): T[] =>
    rows.map((r) => ({ ...r, name: text(r.name) }));
  return {
    currency,
    leftOut: missingRates(ctx),
    years,
    customers: known.slice(0, LISTED).map((p) => ({
      name: options.names === true ? p.name : (letters.get(p.id) ?? ''),
      cents: p.cents,
      share: share(p.cents, yearCents),
    })),
    moreCustomers: Math.max(0, known.length - LISTED),
    work: plain(work.slice(0, LISTED)).map((w) => ({ ...w, share: share(w.cents, billed) })),
    biggestShare: biggest,
    topFiveShare: known.length === 0 ? null : share(known.slice(0, 5).reduce((n, p) => n + p.cents, 0), yearCents), // prettier-ignore
    yearCents,
    repeat: plain(repeating),
    repeatMonthly: [...monthly].map(([cur, cents]) => formatMoney(cents, cur)),
    contracts: plain(contracts),
    equipment: equipment.map((a) => ({ name: a.name, kind: a.kind, boughtOn: a.purchasedOn })),
    ways: plain(ways).map((w) => ({ name: w.name, steps: w.steps.length })),
    owed: owed.map((o) => `${formatMoney(o.openCents, o.currency)}, of which ${formatMoney(o.overdueCents, o.currency)} is late`), // prettier-ignore
    ready: Math.round((100 * checks.filter((c) => c.ok).length) / checks.length),
    checks,
  };
}

/** A, B ... Z, AA, AB ... */
const letter = (i: number): string =>
  (i < 26 ? '' : letter(Math.floor(i / 26) - 1)) + String.fromCharCode(65 + (i % 26));

const part = (n: number) => `${String(Math.round(n * 100))}%`;

/** The same as a PDF to hand over. What is missing is for the owner and is not in it. */
export function handoverPdf(ctx: Ctx, options: { names?: boolean } = {}): Buffer {
  const h = handover(ctx, options);
  const s = needSettings(ctx);
  const money = (cents: number) => formatMoney(cents, h.currency);
  const lines = (rows: string[], none: string): Words[] =>
    rows.length === 0 ? [{ text: none }] : rows.map((text) => ({ text }));
  const head = (text: string): Words => ({ kind: 'heading', text });
  const until = (d: string | null) => (d === null ? 'no end date' : `until ${formatDate(d)}`);
  return wordsPdf(options.names === true ? `About ${s.businessName}` : 'About this business', [
    {
      text: `Made by SAM on ${formatDate(businessDate(ctx, ctx.now()))} from the records of the business. Amounts are what customers paid, less what was given back, in ${h.currency}. This is not an accountant’s statement.${h.leftOut.length === 0 ? '' : ` Not counted, for want of an exchange rate: ${h.leftOut.join(', ')}.`}`,
    },
    head('Income by year'),
    ...lines(h.years.map((y) => `${y.year}: ${money(y.cents)}`), 'No payments are in SAM yet.'),
    head('Customers in the last 12 months'),
    ...lines(
      h.customers.map((c) => `${c.name}: ${money(c.cents)} (${part(c.share)})`),
      'No payments in this time.',
    ),
    ...(h.moreCustomers === 0 ? [] : [{ text: `And ${String(h.moreCustomers)} more.` }]),
    ...(h.biggestShare === null ? [] : [{ text: `The biggest customer is ${part(h.biggestShare)} of the income, and the biggest five are ${part(h.topFiveShare ?? 0)}.` }]),
    head('Kinds of work in the last 12 months, as invoiced before tax'),
    ...lines(h.work.map((w) => `${w.name}: ${money(w.cents)} (${part(w.share)})`), 'No invoices in this time.'),
    head('Income that comes back'),
    ...lines(h.repeat.map((r) => `${r.name}, ${r.customer}: ${r.monthly} a month`), 'No repeat invoices.'),
    ...(h.repeatMonthly.length === 0 ? [] : [{ text: `Together ${h.repeatMonthly.join(' and ')} a month.` }]),
    head('Contracts'),
    ...lines(h.contracts.map((c) => `${c.name}, ${c.customer}, ${until(c.until)}`), 'No contracts are in SAM.'),
    head('Equipment'),
    ...lines(h.equipment.map((e) => `${e.name} (${e.kind})${e.boughtOn === null ? '' : `, bought ${formatDate(e.boughtOn)}`}`), 'No equipment is listed.'),
    head('How the work is done'),
    ...lines(h.ways.map((w) => `${w.name}: written down in ${String(w.steps)} ${w.steps === 1 ? 'step' : 'steps'}`), 'Nothing is written down yet.'),
    head('Still to be paid by customers'),
    ...lines(h.owed, 'Nothing.'),
    ...(options.names === true ? [] : [{ kind: 'note' as const, text: 'Customers have letters here. Their names follow once both sides have agreed to keep them private.' }]),
  ]); // prettier-ignore
}

const shareSchema = z
  .object({
    /** The buyer or broker, as a contact: the file and its link are kept with them. */
    contactId: z.string().min(1),
    names: z.boolean().default(false),
    days: z.number().int().min(1).max(365).default(30),
  })
  .strict();

/** Puts the file with one contact and makes a private link that ends; SAM logs each opening. */
export function shareHandover(ctx: Ctx, workspace: Workspace, user: User, input: unknown): FileLink {
  if (user.role !== 'owner') {
    throw new SamError('FORBIDDEN', 'Only the owner can share this file');
  }
  const v = parseInput(shareSchema, input, 'handover file');
  getContact(ctx, v.contactId);
  const bytes = handoverPdf(ctx, { names: v.names });
  const file = attachFile(ctx, workspace, {
    recordType: 'contact',
    recordId: v.contactId,
    name: `About the business ${businessToday(ctx)}.pdf`,
    data: bytes.toString('base64'),
  });
  audit(ctx, {
    action: 'handover.shared',
    objectType: 'contact',
    objectId: v.contactId,
    summary: `Shared the handover file for a buyer, ${v.names ? 'with' : 'without'} names of customers`,
  });
  return createFileLink(ctx, file.id, { days: v.days });
} // prettier-ignore
