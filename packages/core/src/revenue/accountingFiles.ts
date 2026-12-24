import { csvCell } from '../util/csv.js';

/**
 * The files each accounting program reads. Every line is written as one piece at its net
 * amount, so the program can't round a quantity times a price differently from SAM.
 *
 * Checked with the maker's own page: Sage 50 (columns A to K), GnuCash (22 fields),
 * QuickBooks Online (invoices: needed fields and limits), Zoho Books (invoices: the person
 * matches the columns there). Xero's own page can't be read by a program: its 27 columns are from
 * two guides that agree (syslumelab.com, invoicedataextraction.com), for invoices only, which Xero
 * takes in as drafts. Wave and Manager are left out: not found on their own pages.
 */
export const PROGRAMS = ['xero', 'quickbooks', 'sage', 'zoho', 'gnucash'] as const;
export type Program = (typeof PROGRAMS)[number];
export type AccountingKind = 'invoice' | 'credit_note' | 'payment' | 'refund' | 'expense';

export interface BookLine {
  text: string;
  netCents: number;
  taxCents: number;
  rateBp: number;
  /** Expenses only. */
  category: string;
}
export interface BookEntry {
  kind: AccountingKind;
  id: string;
  label: string;
  date: string;
  due: string;
  name: string;
  email: string;
  currency: string;
  cents: number;
  /** The invoice it belongs to, or a note. */
  about: string;
  method: string;
  lines: BookLine[];
}
export interface BookSetup {
  currency: string;
  sales: string;
  bank: string;
  expenses: string;
  categories: Record<string, string>;
  saleTax: Record<string, string>;
  costTax: Record<string, string>;
  customer: string;
  supplier: string;
  receivable: string;
  payable: string;
  dates: 'dmy' | 'mdy' | 'ymd';
}

const NAMES: Record<Program, string> = {
  xero: 'Xero',
  quickbooks: 'QuickBooks Online',
  sage: 'Sage 50',
  zoho: 'Zoho Books',
  gnucash: 'GnuCash',
};

const plain = (cents: number) => (cents / 100).toFixed(2);
/** Text is made safe for spreadsheets; an amount SAM made itself may start with a minus. */
const cell = (v: string) => (/^-?\d+(\.\d+)?$/.test(v) ? v : csvCell(v.replace(/\s+/g, ' ')));
const csv = (rows: string[][]) => `${rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;

function dateIn(order: BookSetup['dates'], date: string): string {
  const [y = '', m = '', d = ''] = date.split('-');
  return order === 'ymd' ? date : order === 'mdy' ? `${m}/${d}/${y}` : `${d}/${m}/${y}`;
}

/** Why a program can't take this from a file; null when it can. */
export function takes(program: Program, e: BookEntry, setup: BookSetup): string | null {
  const name = NAMES[program];
  const kinds: Record<Program, AccountingKind[]> = {
    xero: ['invoice'],
    quickbooks: ['invoice'],
    sage: ['invoice', 'credit_note', 'payment', 'expense'],
    zoho: ['invoice'],
    gnucash: ['invoice', 'expense'],
  };
  if (!kinds[program].includes(e.kind)) {
    return program !== 'sage' && program !== 'gnucash'
      ? `SAM could only confirm the invoice file of ${name}.`
      : `${name} doesn’t take these from a file.`;
  }
  // Bank lines and the simple files have no place for a currency.
  const manyCurrencies = program !== 'sage' && program !== 'gnucash';
  if (e.currency !== setup.currency && !manyCurrencies) {
    return `It is in ${e.currency}, and this file can only hold ${setup.currency}.`;
  }
  const sum = e.lines.reduce((n, l) => n + l.netCents + l.taxCents, 0);
  if (e.lines.length > 0 && sum !== e.cents) return 'Its lines don’t add up to its total.';
  if (e.cents <= 0) return 'Its total is zero.';
  const negative = e.lines.some((l) => l.netCents < 0);
  if (negative && program === 'quickbooks') return 'QuickBooks takes no lines below zero.';
  if (negative && program === 'sage' && byRate(e).some((l) => l.netCents < 0)) {
    return 'Sage 50 takes no amounts below zero.';
  }
  if (program === 'quickbooks' && e.lines.length > 1000) return 'It has more than 1,000 lines.';
  return null;
}

/** One line for each tax rate: Sage books amounts, not products. */
function byRate(e: BookEntry): BookLine[] {
  const rates = new Map<number, BookLine>();
  for (const l of e.lines) {
    const r = rates.get(l.rateBp);
    rates.set(l.rateBp, r === undefined
      ? { ...l }
      : { ...r, text: `${r.text}, ${l.text}`, netCents: r.netCents + l.netCents, taxCents: r.taxCents + l.taxCents }); // prettier-ignore
  }
  return [...rates.values()];
}

export function accountingFiles(
  program: Program,
  entries: BookEntry[],
  s: BookSetup,
  byHand: { entry: BookEntry; why: string }[] = [],
): { files: Record<string, string>; missing: string[]; notes: string[] } {
  const missing = new Set<string>();
  const need = (value: string, what: string) => {
    if (value === '') missing.add(what);
    return value;
  };
  const percent = (bp: number) => `${String(bp / 100)}%`;
  const tax = (e: BookEntry, l: BookLine) =>
    e.kind === 'expense'
      ? need(s.costTax[String(l.rateBp)] ?? '', `tax code for costs with ${percent(l.rateBp)}`)
      : need(s.saleTax[String(l.rateBp)] ?? '', `tax code for sales with ${percent(l.rateBp)}`);
  const own = (l: BookLine) => s.categories[l.category] ?? '';
  const account = (e: BookEntry, l: BookLine) =>
    e.kind === 'expense'
      ? need(own(l) === '' ? s.expenses : own(l), 'account for expenses')
      : need(s.sales, 'account for sales');
  const of = (...kinds: AccountingKind[]) => entries.filter((e) => kinds.includes(e.kind));
  const files: Record<string, string> = {};
  const put = (name: string, head: string[] | null, rows: string[][]) => {
    if (rows.length > 0) files[name] = csv(head === null ? rows : [head, ...rows]);
  };
  const notes: string[] = [];
  const number = (e: BookEntry) => (e.kind === 'expense' ? `EXP-${e.id.slice(-8)}` : e.label);

  if (program === 'xero') {
    const head = [
      '*ContactName', 'EmailAddress', 'POAddressLine1', 'POAddressLine2', 'POAddressLine3', 'POAddressLine4', 'POCity', 'PORegion', 'POPostalCode', 'POCountry',
      '*InvoiceNumber', 'Reference', '*InvoiceDate', '*DueDate', 'InventoryItemCode', '*Description', '*Quantity', '*UnitAmount', 'Discount', '*AccountCode', '*TaxType',
      'TrackingName1', 'TrackingOption1', 'TrackingName2', 'TrackingOption2', 'Currency', 'BrandingTheme',
    ]; // prettier-ignore
    const none = (n: number) => Array<string>(n).fill('');
    const list = of('invoice');
    // Bigger files are known to fail there.
    for (let i = 0; i < list.length; i += 500) {
      put(
        `invoices-${String(i / 500 + 1)}.csv`,
        head,
        list.slice(i, i + 500).flatMap((e) =>
          e.lines.map((l) => [
            e.name, e.email, ...none(8), number(e), '', dateIn(s.dates, e.date), dateIn(s.dates, e.due), '', l.text, '1', plain(l.netCents), '', account(e, l), tax(e, l),
            ...none(4), e.currency, '',
          ]),
        ),
      ); // prettier-ignore
    }
    notes.push(
      'In Xero, go to Sales > Invoices > Import. Choose “Tax Exclusive” when it asks about the amounts.',
      'The tax code is the name of the tax rate, written exactly as in Xero, such as “20% (VAT on Income)”.',
      'Xero brings them in as drafts and works out the tax itself. Compare the totals below before you approve them.',
      'SAM could not check this file against Xero’s own page. Try one invoice first. If Xero refuses the headings, download its template there and copy the columns over; the order is the same.',
    );
  } else if (program === 'quickbooks') {
    const head = ['InvoiceNo', 'Customer', 'InvoiceDate', 'DueDate', 'ItemDescription', 'ItemAmount', 'ItemTaxCode', 'ItemTaxAmount', 'Currency']; // prettier-ignore
    // At most 100 invoices and 1,000 rows in one file.
    const parts: BookEntry[][] = [];
    let rows = Infinity;
    for (const e of of('invoice')) {
      if (rows + e.lines.length > 1000 || (parts.at(-1)?.length ?? 0) >= 100) {
        parts.push([]);
        rows = 0;
      }
      parts.at(-1)?.push(e);
      rows += e.lines.length;
    }
    const items = (list: BookEntry[], more: (e: BookEntry, l: BookLine) => string[]) =>
      list.flatMap(
        (e) =>
        e.lines.map((l) => [number(e), e.name, dateIn(s.dates, e.date), dateIn(s.dates, e.due), ...more(e, l)]), // prettier-ignore
      );
    parts.forEach((list, i) => {
      put(`invoices-${String(i + 1)}.csv`, head, items(list, (e, l) => [l.text, plain(l.netCents), tax(e, l), plain(l.taxCents), e.currency])); // prettier-ignore
    });
    notes.push('QuickBooks asks which column is what. Choose “Exclusive of tax”.');
  } else if (program === 'sage') {
    const head = ['Type', 'Account', 'Nominal Code', 'Department', 'Date', 'Reference', 'Details', 'Net', 'T/C', 'Tax']; // prettier-ignore
    const row = (type: string, acc: string, nominal: string, e: BookEntry, details: string, net: number, t: string, taxCents: number) =>
      [type, acc, nominal, '', dateIn('dmy', e.date), number(e).slice(0, 30), details.replace(/\s+/g, ' ').slice(0, 60), plain(net), t, plain(taxCents)]; // prettier-ignore
    put(
      'audit-trail-transactions.csv',
      head,
      entries.flatMap((e) => {
        const customer = () => need(s.customer, 'customer account');
        const bank = () => need(s.bank, 'bank account');
        if (e.kind === 'payment') {
          return [row('SA', customer(), bank(), { ...e, label: e.about }, `${e.name} payment`, e.cents, 'T9', 0)]; // prettier-ignore
        }
        return byRate(e).map((l) =>
          e.kind === 'expense'
            ? row('BP', bank(), account(e, l), e, `${e.name}: ${l.text}`, l.netCents, tax(e, l), l.taxCents)
            : row(e.kind === 'invoice' ? 'SI' : 'SC', customer(), account(e, l), e, `${e.name}: ${l.text}`, l.netCents, tax(e, l), l.taxCents),
        ); // prettier-ignore
      }),
    );
    notes.push(
      'In Sage 50, say that the first row holds headings. Make a backup in Sage first.',
      'All sales go to the one customer account you name, with the customer’s name in the details.',
      'Sage 50 takes payments only “on account”. Match them to the invoices in Sage by the reference.',
    );
  } else if (program === 'zoho') {
    put(
      'invoices.csv',
      ['Invoice Number', 'Invoice Date', 'Due Date', 'Customer Name', 'Item Name', 'Quantity', 'Item Price', 'Item Tax', 'Item Tax %', 'Account', 'Currency Code'],
      of('invoice').flatMap((e) =>
        e.lines.map((l) => [number(e), dateIn('ymd', e.date), dateIn('ymd', e.due), e.name, l.text, '1', plain(l.netCents), tax(e, l), String(l.rateBp / 100), account(e, l), e.currency]),
      ),
    ); // prettier-ignore
    notes.push(
      'Zoho Books shows a “Map Fields” step: check there that each column went to the right place.',
    );
  } else {
    // 22 fields in GnuCash's own order, without a heading row.
    const rows = (list: BookEntry[], owner: string, against: string) =>
      list.flatMap((e) =>
        e.lines.map((l) => {
          const t = l.taxCents === 0 ? '' : tax(e, l);
          return [
            number(e), dateIn(s.dates, e.date), owner, '', `${e.name} ${e.about}`.trim(), dateIn(s.dates, e.date), l.text, '',
            account(e, l), '1', plain(l.netCents), '', '', '', t === '' ? 'N' : 'Y', 'N', t,
            dateIn(s.dates, e.date), dateIn(s.dates, e.due), against, '', 'N',
          ]; // prettier-ignore
        }),
      );
    const [sales, costs] = [of('invoice'), of('expense')];
    if (sales.length > 0) {
      put('invoices.csv', null, rows(sales, need(s.customer, 'customer number'), need(s.receivable, 'account for money owed to you'))); // prettier-ignore
    }
    if (costs.length > 0) {
      put('bills.csv', null, rows(costs, need(s.supplier, 'supplier number'), need(s.payable, 'account for money you owe'))); // prettier-ignore
    }
    notes.push(
      'In GnuCash, import with “Comma separated with quotes”, invoices and bills each on their own. The files have no heading row.',
      'Choose the date order here that you set in GnuCash’s preferences.',
      'All sales go to the one customer you name, with the real name in the notes. The tax code is the name of a tax table in GnuCash.',
      'GnuCash works out the tax itself from its tax table. Compare the totals below.',
    );
  }
  const kinds: Record<AccountingKind, string> = {
    invoice: 'Invoice', credit_note: 'Credit note', payment: 'Payment', refund: 'Refund', expense: 'Expense',
  }; // prettier-ignore
  put(
    'to-type-in-by-hand.csv',
    ['What', 'Number', 'Date', 'Name', 'Total', 'Of which tax', 'Currency', 'Belongs to', 'Why'],
    byHand.map(({ entry: e, why }) => [
      kinds[e.kind], e.label, e.date, e.name, plain(e.cents), plain(e.lines.reduce((n, l) => n + l.taxCents, 0)), e.currency, e.about, why,
    ]),
  ); // prettier-ignore
  return { files, missing: [...missing], notes };
}
