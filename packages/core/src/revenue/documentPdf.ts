import { getCompany } from '../crm/companies.js';
import { getContact } from '../crm/contacts.js';
import type { Ctx } from '../crm/context.js';
import { creditNoteLabel, getCreditNote } from './creditNotes.js';
import { businessDate, formatDate, needSettings } from './documents.js';
import { getInvoice, invoiceLabel, type Invoice } from './invoices.js';
import { EXTRAS, extraName, type NewLine, type Totals } from './lines.js';
import { checkOf } from './documentCodes.js';
import { formatMoney } from './money.js';
import { payWays, type PayWay } from './payDetails.js';
import { drawPdf, PAGE, PdfWriter, printable, textWidth, wrapText } from './pdf.js';
import { productPicture } from './products.js';
import { readJpeg } from '../util/picture.js';
import { qr } from '../util/qr.js';
import { getQuote, quoteLabel, type Quote } from './quotes.js';
import { stagesInWords } from './stages.js';

/** Quotes, invoices and credit notes as PDF files, with the same numbers as on the screen. */
export interface DocumentFile {
  name: string;
  bytes: Buffer;
}

export interface Doc extends Totals {
  /** "Invoice", "Quote" or "Credit note". */
  kind: string;
  label: string;
  title?: string;
  currency: string;
  contactId: string | null;
  companyId: string | null;
  facts: [string, string][];
  lines: NewLine[];
  /** Pictures of the products on the lines, by product. */
  pictures?: Map<string, string>;
  /** Rows under the total, e.g. what was paid; the last one is bold. */
  after: [string, number][];
  notes: string[];
  /** How an open invoice can be paid. */
  pay?: PayWay[];
  /** Where the customer can check that this is real. */
  check?: { code: string; url: string; page: string } | null;
}

export const LEFT = 48;
export const RIGHT = PAGE.width - 48;
export const BOTTOM = PAGE.height - 64;
/** A code of the size banks ask for: big enough for a phone, on paper too. */
const QR_SIZE = 100;
/** The longest side of a product's picture. */
const PICTURE = 110;
const percent = (bp: number) => (bp === 0 ? '' : `${String(bp / 100)}%`);

/** The top of a document: who it is from, what it is, and who it is for. Returns where it ends. */
export function letterhead(
  ctx: Ctx,
  pdf: PdfWriter,
  doc: Pick<Doc, 'kind' | 'label' | 'facts' | 'contactId' | 'companyId'>,
): number {
  const settings = needSettings(ctx);
  let y = 64;

  // Who it is from, and what it is.
  const business = printable(settings.businessName, 'your business name');
  for (const l of wrapText(business, 300, 16, true)) {
    pdf.text(l, LEFT, y, { size: 16, bold: true });
    y += 20;
  }
  const address = printable(settings.postalAddress, 'your postal address');
  for (const l of wrapText(address, 280, 9)) {
    pdf.text(l, LEFT, y, { size: 9, gray: 0.35 });
    y += 12;
  }
  let ry = 64;
  pdf.text(doc.kind, RIGHT, ry, { size: 16, bold: true, right: true });
  ry += 18;
  pdf.text(doc.label, RIGHT, ry, { size: 11, right: true });
  for (const [k, v] of doc.facts) {
    ry += 14;
    pdf.text(`${k}: ${v}`, RIGHT, ry, { size: 9, gray: 0.35, right: true });
  }
  y = Math.max(y, ry) + 26;

  // Who it is for.
  const person = doc.contactId === null ? null : getContact(ctx, doc.contactId);
  const companyId = doc.companyId ?? person?.companyId ?? null;
  const company = companyId === null ? null : getCompany(ctx, companyId);
  const own = (person?.country ?? person?.region ?? person?.postcode ?? null) !== null;
  const place = own ? person : company;
  const customer = [
    company?.name,
    [person?.firstName, person?.lastName].filter((p) => (p ?? '') !== '').join(' '),
    person?.email,
    [place?.region, place?.postcode, place?.country].filter((p) => (p ?? '') !== '').join(', '),
  ].filter((x): x is string => typeof x === 'string' && x !== '');
  if (customer.length > 0) {
    pdf.text('For', LEFT, y, { size: 9, gray: 0.35 });
    y += 14;
    for (const row of customer) {
      for (const l of wrapText(printable(row, "the customer's details"), 300, 10)) {
        pdf.text(l, LEFT, y, { size: 10 });
        y += 13;
      }
    }
    y += 12;
  }
  return y;
}

/** "INV-1001 · page 1 of 2" at the foot of every page. */
export function pageNumbers(pdf: PdfWriter, label: string): void {
  const pages = pdf.pageCount;
  for (let p = 0; p < pages; p += 1) {
    const foot = `${label}${pages === 1 ? '' : ` · page ${String(p + 1)} of ${String(pages)}`}`;
    pdf.text(foot, RIGHT, PAGE.height - 32, { size: 8, gray: 0.45, right: true, page: p });
  }
}

const build = (ctx: Ctx, doc: Doc): DocumentFile => drawPdf(() => layOut(ctx, doc));

function layOut(ctx: Ctx, doc: Doc): DocumentFile {
  const money = (cents: number) => printable(formatMoney(cents, doc.currency), 'an amount');
  const pdf = new PdfWriter();
  pdf.addPage();
  let y = letterhead(ctx, pdf, doc);
  if (doc.title !== undefined) {
    for (const l of wrapText(printable(doc.title, 'the title'), RIGHT - LEFT, 12, true)) {
      pdf.text(l, LEFT, y, { size: 12, bold: true, within: RIGHT - LEFT });
      y += 16;
    }
    y += 6;
  }

  const rows = doc.lines.map((l, i) => {
    const where = `line ${String(i + 1)}`;
    const url = l.productId === null ? undefined : doc.pictures?.get(l.productId);
    const picture = url === undefined ? null : readJpeg(url);
    const scale =
      picture === null ? 0 : Math.min(PICTURE / picture.width, PICTURE / picture.height, 1);
    return {
      picture:
        picture === null
          ? null
          : { jpeg: picture, width: picture.width * scale, height: picture.height * scale },
      name: printable(l.name, where),
      about: l.description === null ? '' : printable(l.description, where),
      cells: [
        String(l.quantity),
        money(l.unitPriceCents),
        percent(l.discountBp),
        percent(l.taxRateBp),
        money(l.netCents),
      ],
    };
  });
  const heads = ['Qty', 'Price each', 'Discount', 'Tax', 'Amount'];
  // Each number column is as wide as its widest number; the item gets the rest.
  const used = heads.map((_, k) => k !== 2 || doc.lines.some((l) => l.discountBp > 0));
  const widths = heads.map((h, k) =>
    used[k] === true
      ? Math.max(textWidth(h, 9, true), ...rows.map((r) => textWidth(r.cells[k] ?? '', 9))) + 14
      : 0,
  );
  const edges = heads.map((_, k) => RIGHT - widths.slice(k + 1).reduce((a, b) => a + b, 0));
  const itemWidth = Math.max(90, RIGHT - LEFT - widths.reduce((a, b) => a + b, 0));
  const header = () => {
    pdf.text('Item', LEFT, y, { size: 9, bold: true });
    heads.forEach((h, k) => {
      if (used[k] === true) pdf.text(h, edges[k] ?? RIGHT, y, { size: 9, bold: true, right: true });
    });
    pdf.line(LEFT, RIGHT, y + 5, 0.4);
    y += 18;
  };
  /** Starts a new page when `height` doesn't fit; the table's head is repeated inside it. */
  const room = (height: number, inTable = false) => {
    if (y + height <= BOTTOM) return;
    pdf.addPage();
    y = 64;
    if (inTable) header();
  };

  room(50);
  header();
  for (const r of rows) {
    const text = [
      ...wrapText(r.name, itemWidth, 9).map((t) => ({ t, gray: 0 })),
      ...(r.about === '' ? [] : wrapText(r.about, itemWidth, 8).map((t) => ({ t, gray: 0.35 }))),
    ];
    // A row stays together unless it is very long.
    const high = r.picture === null ? 0 : r.picture.height + 10;
    room(Math.min(text.length, 12) * 12 + high, true);
    r.cells.forEach((c, k) => {
      if (used[k] === true) pdf.text(c, edges[k] ?? RIGHT, y, { size: 9, right: true });
    });
    for (const { t, gray } of text) {
      room(12, true);
      pdf.text(t, LEFT, y, { size: gray === 0 ? 9 : 8, gray, within: itemWidth });
      y += 12;
    }
    if (r.picture !== null) {
      room(high, true);
      pdf.picture(r.picture.jpeg, LEFT, y - 6, r.picture.width, r.picture.height);
      y += high;
    }
    pdf.line(LEFT, RIGHT, y - 5, 0.88);
    y += 7;
  }

  const sums: [string, number, boolean][] = [
    ['Subtotal', doc.subtotalCents, false],
    ...(doc.discountCents > 0
      ? [['Discount', -doc.discountCents, false] satisfies [string, number, boolean]]
      : []),
    ['Tax', doc.taxCents, false],
    ['Total', doc.totalCents, true],
    ...doc.after.map(([k, c], i): [string, number, boolean] => [k, c, i === doc.after.length - 1]),
  ];
  room(sums.length * 16 + 10);
  y += 6;
  for (const [k, cents, bold] of sums) {
    pdf.text(k, RIGHT - 130, y, { size: 10, bold, right: true });
    pdf.text(money(cents), RIGHT, y, { size: 10, bold, right: true });
    y += 16;
  }

  y += 14;
  for (const note of doc.notes) {
    for (const l of wrapText(printable(note, 'the notes'), RIGHT - LEFT, 9)) {
      room(12);
      pdf.text(l, LEFT, y, { size: 9, within: RIGHT - LEFT });
      y += 12;
    }
    y += 8;
  }

  for (const way of doc.pay ?? []) {
    const grid = way.code === null ? null : qr(way.code);
    const rows = [
      ...way.facts.map(([k, v]) => `${k}: ${v}`),
      ...(way.url === null ? [] : [way.url]),
      way.note,
    ].flatMap((t) => wrapText(printable(t, 'the ways to pay'), RIGHT - LEFT - QR_SIZE - 20, 9));
    room(Math.max(rows.length * 13 + 16, grid === null ? 0 : QR_SIZE + 24));
    const top = y;
    pdf.text(way.title, LEFT, y, { size: 10, bold: true });
    y += 15;
    for (const l of rows) {
      pdf.text(l, LEFT, y, { size: 9 });
      y += 13;
    }
    if (grid !== null) {
      pdf.squares(grid, RIGHT - QR_SIZE, top - 8, QR_SIZE);
      pdf.text(way.codeHint ?? '', RIGHT, top + QR_SIZE + 4, { size: 8, gray: 0.35, right: true });
      y = Math.max(y, top + QR_SIZE + 16);
    }
    y += 10;
  }
  if (doc.check != null) {
    room(26);
    pdf.text('Is this really from us?', LEFT, y, { size: 9, bold: true });
    pdf.text(`Go to ${doc.check.page} and type ${doc.check.code}`, LEFT, y + 12, { size: 8 });
  }

  pageNumbers(pdf, doc.label);
  return { name: `${doc.label}.pdf`, bytes: pdf.finish(`${doc.kind} ${doc.label}`) };
}

/** `toSign`: a draft doesn't say so, because this is the file the customer signs. */
export const quotePdf = (ctx: Ctx, id: string, toSign = false): DocumentFile =>
  build(ctx, {
    ...quoteDoc(ctx, getQuote(ctx, id), toSign),
    pictures: new Map(
      getQuote(ctx, id).lines.flatMap((l) => {
        const picture = productPicture(ctx, l.productId);
        return l.productId === null || picture === null ? [] : [[l.productId, picture]];
      }),
    ),
    check: toSign ? null : checkOf(ctx, 'quote', id),
  });

/** What a quote says, for its PDF and for the customer's portal. */
export function quoteDoc(ctx: Ctx, q: Quote, toSign = false): Doc {
  const extras = q.lines.filter((l) => l.picked === false);
  const stages = stagesInWords(ctx, q.id);
  return {
    ...q,
    lines: q.lines.filter((l) => l.picked !== false),
    kind: 'Quote',
    label: quoteLabel(q),
    facts: [
      ['Date', formatDate(businessDate(ctx, new Date(q.sentAt ?? q.createdAt)))],
      ...(q.validUntil === null
        ? []
        : [['Valid until', formatDate(q.validUntil)] satisfies [string, string]]),
      ...(q.status === 'draft' && !toSign ? [['Status', 'draft'] satisfies [string, string]] : []),
    ],
    after: [],
    notes: [
      ...(extras.length === 0 || q.status === 'accepted'
        ? []
        : [
            [
              EXTRAS,
              ...extras.map(
                (l) => `- ${extraName(l)}: ${formatMoney(l.netCents + l.taxCents, q.currency)}`,
              ),
            ].join('\n'),
          ]),
      ...(stages === null ? [] : [stages]),
      ...(q.notes === null ? [] : [q.notes]),
    ],
  };
}

export function invoicePdf(ctx: Ctx, id: string): DocumentFile {
  const inv = getInvoice(ctx, id);
  return build(ctx, {
    ...invoiceDoc(inv),
    pay: payWays(ctx, inv),
    check: checkOf(ctx, 'invoice', id),
  });
}

/** What an invoice says, for its PDF and for the customer's portal. */
export function invoiceDoc(inv: Invoice): Doc {
  const facts: [string, string][] = [];
  if (inv.issueDate !== null) facts.push(['Date', formatDate(inv.issueDate)]);
  if (inv.dueDate !== null) facts.push(['Due', formatDate(inv.dueDate)]);
  // A draft or cancelled invoice must not pass for one to pay.
  if (inv.status === 'draft' || inv.status === 'void') facts.push(['Status', inv.status]);
  const after: [string, number][] = [];
  if (inv.paidCents > 0) after.push(['Paid', -inv.paidCents]);
  if (inv.creditedCents > 0) after.push(['Credit notes', -inv.creditedCents]);
  if (inv.status !== 'draft') after.push(['Still to pay', inv.balanceCents]);
  return {
    ...inv,
    kind: 'Invoice',
    label: invoiceLabel(inv),
    facts,
    after,
    notes: inv.notes === null ? [] : [inv.notes],
  };
}

export function creditNotePdf(ctx: Ctx, id: string): DocumentFile {
  const c = getCreditNote(ctx, id);
  const inv = getInvoice(ctx, c.invoiceId);
  return build(ctx, {
    ...c,
    contactId: inv.contactId,
    companyId: inv.companyId,
    kind: 'Credit note',
    label: creditNoteLabel(c),
    facts: [
      ['Date', formatDate(c.issueDate)],
      ['For invoice', c.invoice],
    ],
    after: [],
    notes: c.reason === null ? [] : [`Reason: ${c.reason}`],
  });
}
