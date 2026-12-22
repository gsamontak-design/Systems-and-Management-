import { SamError } from '../errors.js';
import { getCompany } from '../crm/companies.js';
import { getContact } from '../crm/contacts.js';
import type { Ctx } from '../crm/context.js';
import type { EmailTransport, Message } from '../channels/email.js';
import { escapeHtml } from '../channels/templates.js';
import type { PeriodInput } from '../insights/period.js';
import {
  businessDate,
  businessToday,
  formatDate,
  needSettings,
  sendDocumentEmail,
} from './documents.js';
import { BOTTOM, LEFT, letterhead, pageNumbers, RIGHT, type DocumentFile } from './documentPdf.js';
import { formatMoney } from './money.js';
import { drawPdf, PdfWriter, printable, wrapText } from './pdf.js';
import { businessPeriod } from './taxReport.js';

/**
 * A customer's statement: every invoice, credit note, payment and refund in a period, with what
 * was owed before it and what is owed after, on its own page for each currency.
 */
export type StatementOwner = { contactId: string } | { companyId: string };

export interface StatementRow {
  date: string;
  what: string;
  /** Set for invoices, to open them. */
  invoiceId: string | null;
  /** Adds to what is owed (above zero) or takes off it (below zero). */
  cents: number;
  balanceCents: number;
}

export interface StatementSection {
  currency: string;
  openingCents: number;
  rows: StatementRow[];
  /** Owed at the end of the period; below zero, the business owes the customer. */
  closingCents: number;
  /** Past its due date today, on open invoices. */
  overdueCents: number;
}

export interface Statement {
  customer: string;
  from: string;
  to: string;
  sections: StatementSection[];
}

const METHODS: Record<string, string> = {
  stripe: 'card',
  card: 'card',
  bank_transfer: 'bank transfer',
  cash: 'cash',
  other: 'other',
};

interface Entry {
  currency: string;
  date: string;
  order: number;
  what: string;
  invoiceId: string | null;
  cents: number;
}

function entriesFor(ctx: Ctx, owner: StatementOwner): Entry[] {
  const [mine, id] =
    'contactId' in owner
      ? ['i.contact_id = @id', owner.contactId]
      : [
          `(i.company_id = @id OR (i.company_id IS NULL
             AND i.contact_id IN (SELECT id FROM contacts WHERE company_id = @id)))`,
          owner.companyId,
        ];
  const all = <T>(sql: string) =>
    ctx.db.prepare(`${sql} AND i.status IN ('open', 'paid') AND ${mine}`).all({ id }) as (T & {
      currency: string;
      number: number;
      cents: number;
      at: string;
    })[];
  return [
    ...all<{ id: string }>(
      'SELECT i.id, i.currency, i.number, i.total_cents AS cents, i.issue_date AS at FROM invoices i WHERE 1 = 1',
    ).map((i) => ({
      currency: i.currency,
      date: i.at,
      order: 0,
      what: `Invoice INV-${String(i.number)}`,
      invoiceId: i.id,
      cents: i.cents,
    })),
    ...all<{ note: number }>(
      `SELECT i.currency, i.number, n.number AS note, n.total_cents AS cents, n.issue_date AS at
       FROM credit_notes n JOIN invoices i ON i.id = n.invoice_id WHERE 1 = 1`,
    ).map((n) => ({
      currency: n.currency,
      date: n.at,
      order: 1,
      what: `Credit note CN-${String(n.note)} for INV-${String(n.number)}`,
      invoiceId: null,
      cents: -n.cents,
    })),
    ...all<{ method: string }>(
      `SELECT i.currency, i.number, p.method, p.amount_cents AS cents, p.paid_at AS at
       FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE 1 = 1`,
    ).map((p) => ({
      currency: p.currency,
      date: businessDate(ctx, new Date(p.at)),
      order: 2,
      what: `Payment for INV-${String(p.number)} (${METHODS[p.method] ?? 'other'})`,
      invoiceId: null,
      cents: -p.cents,
    })),
    ...all(
      `SELECT i.currency, i.number, r.amount_cents AS cents, r.finished_at AS at FROM refunds r
       JOIN payments p ON p.id = r.payment_id JOIN invoices i ON i.id = p.invoice_id
       WHERE r.status = 'done'`,
    ).map((r) => ({
      currency: r.currency,
      date: businessDate(ctx, new Date(r.at)),
      order: 3,
      what: `Refund for INV-${String(r.number)}`,
      invoiceId: null,
      cents: r.cents,
    })),
  ].sort(
    (a, b) => a.date.localeCompare(b.date) || a.order - b.order || a.what.localeCompare(b.what),
  );
}

export function customerStatement(
  ctx: Ctx,
  owner: StatementOwner,
  period: PeriodInput = {},
): Statement {
  const { from, to } = businessPeriod(ctx, period);
  let customer: string;
  if ('contactId' in owner) {
    const c = getContact(ctx, owner.contactId);
    const name = [c.firstName, c.lastName].filter((x) => (x ?? '') !== '').join(' ');
    customer = name === '' ? (c.email ?? 'Customer') : name;
  } else customer = getCompany(ctx, owner.companyId).name;
  const sections = new Map<string, StatementSection>();
  for (const e of entriesFor(ctx, owner)) {
    if (e.date > to) continue;
    const s = sections.get(e.currency) ?? {
      currency: e.currency,
      openingCents: 0,
      rows: [],
      closingCents: 0,
      overdueCents: 0,
    };
    s.closingCents += e.cents;
    if (e.date < from) s.openingCents += e.cents;
    else {
      s.rows.push({
        date: e.date,
        what: e.what,
        invoiceId: e.invoiceId,
        cents: e.cents,
        balanceCents: s.closingCents,
      });
    }
    sections.set(e.currency, s);
  }
  const mine =
    'contactId' in owner
      ? 'contact_id = @id'
      : `(company_id = @id OR (company_id IS NULL
           AND contact_id IN (SELECT id FROM contacts WHERE company_id = @id)))`;
  const overdue = ctx.db
    .prepare(
      `SELECT currency, sum(total_cents - paid_cents - credited_cents) AS cents FROM invoices
       WHERE status = 'open' AND due_date < @today AND ${mine} GROUP BY currency`,
    )
    .all({
      id: 'contactId' in owner ? owner.contactId : owner.companyId,
      today: businessToday(ctx),
    }) as { currency: string; cents: number }[];
  for (const o of overdue) {
    const s = sections.get(o.currency);
    if (s !== undefined) s.overdueCents = Math.max(0, o.cents);
  }
  return {
    customer,
    from,
    to,
    // A currency with nothing owed and nothing in the period has nothing to say.
    sections: [...sections.values()]
      .filter((s) => s.rows.length > 0 || s.openingCents !== 0)
      .sort((a, b) => a.currency.localeCompare(b.currency)),
  };
}

export const statementPdf = (
  ctx: Ctx,
  owner: StatementOwner,
  period: PeriodInput = {},
): DocumentFile => drawPdf(() => layOut(ctx, owner, period));

function layOut(ctx: Ctx, owner: StatementOwner, period: PeriodInput): DocumentFile {
  const s = customerStatement(ctx, owner, period);
  const pdf = new PdfWriter();
  const label = `${formatDate(s.from)} to ${formatDate(s.to)}`;
  const top = () => {
    pdf.addPage();
    return letterhead(ctx, pdf, {
      kind: 'Statement',
      label,
      facts: [['Date', formatDate(businessToday(ctx))]],
      contactId: 'contactId' in owner ? owner.contactId : null,
      companyId: 'companyId' in owner ? owner.companyId : null,
    });
  };
  const columns = { what: LEFT + 78, amount: RIGHT - 100, balance: RIGHT };
  if (s.sections.length === 0) {
    pdf.text('Nothing was invoiced or paid in this period, and nothing is owed.', LEFT, top(), {
      size: 10,
    });
  }
  for (const section of s.sections) {
    const money = (c: number) => printable(formatMoney(c, section.currency), 'an amount');
    let y = top();
    const head = () => {
      const o = { size: 9, bold: true };
      pdf.text('Date', LEFT, y, o);
      pdf.text('What', columns.what, y, o);
      pdf.text('Amount', columns.amount, y, { ...o, right: true });
      pdf.text('Owed', columns.balance, y, { ...o, right: true });
      pdf.line(LEFT, RIGHT, y + 5, 0.4);
      y += 18;
    };
    const row = (date: string, what: string, amount: string, balance: string, bold = false) => {
      const lines = wrapText(printable(what, 'the statement'), 250, 9, bold);
      if (y + lines.length * 12 > BOTTOM) {
        pdf.addPage();
        y = 64;
        head();
      }
      pdf.text(date, LEFT, y, { size: 9 });
      pdf.text(amount, columns.amount, y, { size: 9, right: true });
      pdf.text(balance, columns.balance, y, { size: 9, bold, right: true });
      for (const l of lines) {
        pdf.text(l, columns.what, y, { size: 9, bold });
        y += 12;
      }
      pdf.line(LEFT, RIGHT, y - 5, 0.88);
      y += 7;
    };
    head();
    row(formatDate(s.from), 'Owed before this', '', money(section.openingCents));
    for (const r of section.rows) {
      row(formatDate(r.date), r.what, money(r.cents), money(r.balanceCents));
    }
    row(formatDate(s.to), closingWords(section), '', money(Math.abs(section.closingCents)), true);
    if (section.overdueCents > 0) {
      row('', 'Of which past its due date today', '', money(section.overdueCents));
    }
  }
  pageNumbers(pdf, 'Statement');
  return {
    name: `Statement ${s.from} to ${s.to}.pdf`,
    bytes: pdf.finish(`Statement ${label}`),
  };
}

const closingWords = (s: StatementSection) =>
  s.closingCents < 0 ? 'Due back to you' : 'Still to pay';

/** Emails the statement as a PDF, to the person or to someone at the company. */
export async function sendStatement(
  ctx: Ctx,
  transport: EmailTransport,
  owner: StatementOwner,
  input: { contactId: string; period?: PeriodInput },
): Promise<Message> {
  const settings = needSettings(ctx);
  const contact = getContact(ctx, input.contactId);
  if (
    'contactId' in owner ? owner.contactId !== contact.id : contact.companyId !== owner.companyId
  ) {
    throw new SamError('VALIDATION', 'A statement only goes to the customer it is about');
  }
  const s = customerStatement(ctx, owner, input.period);
  const file = statementPdf(ctx, owner, input.period);
  const lines =
    s.sections.length === 0
      ? ['Nothing is owed.']
      : s.sections.map(
          (x) => `${closingWords(x)}: ${formatMoney(Math.abs(x.closingCents), x.currency)}`,
        );
  return sendDocumentEmail(ctx, transport, {
    contactId: contact.id,
    subject: `Statement from ${settings.businessName}`,
    intro: [
      `Hi ${contact.firstName ?? 'there'},`,
      `Here is your statement from ${settings.businessName}, for ${formatDate(s.from)} to ${formatDate(s.to)}. The details are in the attached file.`,
    ],
    table: {
      text: lines.join('\n'),
      html: lines.map((l) => `<p><strong>${escapeHtml(l)}</strong></p>`).join(''),
    },
    outro: ['If something does not look right, just reply to this email.'],
    attachments: [{ filename: file.name, content: file.bytes }],
  });
}
