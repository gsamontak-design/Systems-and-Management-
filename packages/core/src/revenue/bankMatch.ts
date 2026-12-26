import { SamError } from '../errors.js';
import { createTask } from '../crm/activities.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { sha256 } from '../security/secrets.js';
import { invoiceNumbersIn } from '../util/invoiceNumbersIn.js';
import {
  bankLayoutSchema,
  bankTable,
  bankText,
  headerOf,
  readBankCsv,
  readBankFile,
  type BankFileRead,
  type BankLayout,
  type BankMoney,
  type LeftOut,
} from './bankFile.js';
import { addDays, formatDate } from './documents.js';
import { eventProps, getInvoice, invoiceLabel, listInvoices, recordPayment, type Invoice } from './invoices.js'; // prettier-ignore
import { formatMoney } from './money.js';
import { settleRewards } from './rewards.js';

/**
 * Money that came into the bank, matched to open invoices. SAM only proposes; a person records.
 * A line is counted once however often its file is read, and what was recorded can be undone.
 */
const MAX_BYTES = 10 * 1024 * 1024;

export type BankFileResult =
  | { needsLayout: { header: string; columns: string[]; rows: string[][]; layout: BankLayout | null } }
  | { fileId: string | null; added: number; known: number; left: LeftOut }; // prettier-ignore

function layoutFor(ctx: Ctx, header: string): BankLayout | null {
  const saved = ctx.db
    .prepare('SELECT layout FROM bank_layouts WHERE header = ?')
    .pluck()
    .get(header);
  return typeof saved === 'string' ? (JSON.parse(saved) as BankLayout) : null;
}

/**
 * The same line in a later file gets the same key. Two payments that look exactly alike in one
 * file are two payments: the second is number 2.
 */
function keyed(format: string, lines: BankMoney[]): (BankMoney & { key: string })[] {
  const seen = new Map<string, number>();
  return lines.map((l) => {
    const what = JSON.stringify([
      format, l.account, l.bookedOn, l.cents, l.currency, l.payer, l.reference, l.bankRef,
    ]); // prettier-ignore
    const n = (seen.get(what) ?? 0) + 1;
    seen.set(what, n);
    return { ...l, key: sha256(`${what} ${String(n)}`) };
  });
}

/** Reads a bank's file. A table SAM hasn't seen before first needs to know its columns. */
export function addBankFile(
  ctx: Ctx,
  userId: string | null,
  file: { name: string; data: string; layout?: unknown; askAgain?: boolean },
): BankFileResult {
  const bytes = Buffer.from(file.data, 'base64');
  if (bytes.length === 0) throw new SamError('VALIDATION', 'This file is empty');
  if (bytes.length > MAX_BYTES) {
    throw new SamError('VALIDATION', 'This file is too big (10 MB at most). Download fewer days.');
  }
  const text = bankText(bytes);
  let read: BankFileRead | null = readBankFile(text);
  let save: { header: string; layout: BankLayout } | null = null;
  if (read === null) {
    const table = bankTable(text);
    const header = headerOf(table);
    const known = layoutFor(ctx, header);
    if (file.layout === undefined && (known === null || file.askAgain === true)) {
      const columns = (table[0] ?? []).map((c, i) => c.trim() || `Column ${String(i + 1)}`);
      return { needsLayout: { header, columns, rows: table.slice(1, 6), layout: known } };
    }
    const given = file.layout === undefined ? null : bankLayoutSchema.safeParse(file.layout);
    if (given?.success === false) {
      throw new SamError(
        'VALIDATION',
        `Please check the columns: ${given.error.issues[0]?.message ?? 'something is missing'}`,
      );
    }
    const layout = given?.data ?? known;
    if (layout === null) throw new SamError('VALIDATION', 'Choose the columns first');
    save = { header, layout };
    read = readBankCsv(table, layout);
    if (read.lines.length === 0 && read.left.unread > 0) {
      throw new SamError(
        'VALIDATION',
        'With these columns SAM can’t read a single line. Check the date, the amount and how they are written.',
      );
    }
  }
  const { format, lines, left } = read;
  return ctx.db.transaction(() => {
    const at = timestamp(ctx);
    if (save !== null) {
      ctx.db
        .prepare(
          `INSERT INTO bank_layouts (header, layout, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(header) DO UPDATE SET layout = excluded.layout, updated_at = excluded.updated_at`,
        )
        .run(save.header, JSON.stringify(save.layout), at);
    }
    const fresh = keyed(format, lines).filter(
      (l) => ctx.db.prepare('SELECT 1 FROM bank_lines WHERE line_key = ?').get(l.key) === undefined,
    );
    const known = lines.length - fresh.length;
    if (fresh.length === 0) return { fileId: null, added: 0, known, left };
    const fileId = ctx.newId();
    ctx.db
      .prepare(
        'INSERT INTO bank_files (id, name, format, added_by, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(fileId, file.name.slice(0, 200), format, userId, at);
    const add = ctx.db.prepare(
      `INSERT INTO bank_lines (id, file_id, line_key, booked_on, amount_cents, currency, payer, reference, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const l of fresh) {
      add.run(
        ctx.newId(),
        fileId,
        l.key,
        l.bookedOn,
        l.cents,
        l.currency,
        l.payer,
        l.reference,
        at,
      );
    }
    return { fileId, added: fresh.length, known, left };
  })();
}

// ---------------------------------------------------------------- Matching

export interface BankPart {
  invoiceId: string;
  label: string;
  cents: number;
}
export interface BankLine {
  id: string;
  fileId: string;
  bookedOn: string;
  cents: number;
  currency: string;
  payer: string;
  reference: string;
  status: 'new' | 'recorded' | 'aside';
}
export interface BankProposal extends BankLine {
  /** Proposed ready ticked: number, amount and currency all fit, or amount and name do. */
  sure: boolean;
  parts: BankPart[];
  /** What is left of the money after the parts. */
  over: number;
  why: string;
}

const COLUMNS = `l.id, l.file_id AS fileId, l.booked_on AS bookedOn, l.amount_cents AS cents,
  l.currency, l.payer, l.reference, l.status`;

const plain = (t: string) =>
  ` ${t
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()} `;

/** The ways a customer may be written on a bank statement. */
function namesFor(ctx: Ctx, i: Invoice): string[][] {
  const row = ctx.db
    .prepare(
      `SELECT c.first_name AS first, c.last_name AS last, coalesce(o.name, p.name) AS company
       FROM invoices i LEFT JOIN contacts c ON c.id = i.contact_id
       LEFT JOIN companies o ON o.id = i.company_id LEFT JOIN companies p ON p.id = c.company_id
       WHERE i.id = ?`,
    )
    .get(i.id) as { first: string | null; last: string | null; company: string | null };
  const words = (t: string | null) =>
    plain(t ?? '')
      .trim()
      .split(' ')
      .filter(Boolean);
  const person = [...words(row.first), ...words(row.last)];
  // The legal form is left out by many banks.
  const company = words(row.company).filter((w) => !/^(ltd|limited|gmbh|bv|nv|ag|inc|llc|sarl|sa|ug|kg|co|plc)$/.test(w)); // prettier-ignore
  return [
    ...(row.first !== null && row.last !== null && person.length > 1 ? [person] : []),
    ...(company.join('').length >= 4 ? [company] : []),
  ];
}
const named = (names: string[][], payer: string) =>
  names.some((words) => words.every((w) => payer.includes(` ${w} `)));

/** A payment someone already put in by hand, or that another file told of. */
function recordedBefore(ctx: Ctx, line: BankLine, invoiceIds: string[]): string | null {
  const row = ctx.db
    .prepare(
      `SELECT i.number FROM payments p JOIN invoices i ON i.id = p.invoice_id
       WHERE p.amount_cents = ? AND i.currency = ? AND substr(p.paid_at, 1, 10) BETWEEN ? AND ?
         AND i.id IN (SELECT value FROM json_each(?)) LIMIT 1`,
    )
    .get(
      line.cents,
      line.currency,
      addDays(line.bookedOn, -10),
      addDays(line.bookedOn, 10),
      JSON.stringify(invoiceIds),
    ) as { number: number } | undefined;
  return row === undefined ? null : `INV-${String(row.number)}`;
}

/** What waits, each with the best guess. What one line would pay is gone for the next. */
export function bankProposals(ctx: Ctx): BankProposal[] {
  const lines = ctx.db
    .prepare(
      `SELECT ${COLUMNS} FROM bank_lines l WHERE l.status = 'new' ORDER BY l.booked_on, l.rowid`,
    )
    .all() as BankLine[];
  if (lines.length === 0) return [];
  const every = listInvoices(ctx, {}).filter((i) => i.status !== 'draft');
  const byNumber = new Map(every.map((i) => [i.number, i]));
  const names = new Map(every.map((i) => [i.id, namesFor(ctx, i)]));
  const left = new Map(every.map((i) => [i.id, i.status === 'open' ? i.balanceCents : 0]));
  const owed = (i: Invoice) => left.get(i.id) ?? 0;

  const propose = (line: BankLine): Omit<BankProposal, keyof BankLine> => {
    const same = every.filter((i) => i.currency === line.currency);
    const payer = plain(line.payer);
    const theirs = same.filter((i) => named(names.get(i.id) ?? [], payer));
    const said = invoiceNumbersIn(`${line.reference} ${line.payer}`).flatMap(
      (n) => byNumber.get(n) ?? [],
    );
    /** Pays them oldest first, as far as the money goes. */
    const spread = (list: Invoice[], sure: boolean, why: string) => {
      let rest = line.cents;
      const parts = [...list]
        .sort((a, b) => a.number - b.number)
        .flatMap((i): BankPart[] => {
          const cents = Math.min(rest, owed(i));
          rest -= cents;
          return cents === 0 ? [] : [{ invoiceId: i.id, label: invoiceLabel(i), cents }];
        });
      return { sure, parts, over: rest, why };
    };
    const none = (why: string) => ({ sure: false, parts: [], over: line.cents, why });
    const money = (c: number) => formatMoney(c, line.currency);

    if (/\bstripe\b/i.test(line.payer) && said.length === 0) {
      return none(
        'This looks like card money from Stripe, which SAM already counted. Set it aside.',
      );
    }
    const about = said.length > 0 ? said : theirs;
    const before = recordedBefore(ctx, line, about.map((i) => i.id)); // prettier-ignore
    const foreign = said.find((i) => i.currency !== line.currency);
    if (foreign !== undefined) {
      return none(`It names ${invoiceLabel(foreign)}, which is in ${foreign.currency}, not ${line.currency}.`); // prettier-ignore
    }
    const open = said.filter((i) => owed(i) > 0);
    if (said.length > 0) {
      const total = open.reduce((n, i) => n + owed(i), 0);
      if (before !== null) {
        return { ...spread(open, false, ''), why: `The same amount is already recorded on ${before}. If this is that payment, set it aside.` }; // prettier-ignore
      }
      if (open.length === 0) {
        return none(`It names ${said.map(invoiceLabel).join(', ')}, where nothing is left to pay.`);
      }
      if (open.length < said.length) {
        return spread(open, false, 'Some of the invoices it names have nothing left to pay.');
      }
      if (total === line.cents) {
        return spread(open, true, 'The invoice number and the amount fit.');
      }
      return spread(
        open,
        false,
        line.cents < total
          ? `A part payment: ${money(total - line.cents)} would still be open.`
          : `${money(line.cents - total)} more than what is owed.`,
      );
    }
    if (before !== null) {
      return none(`The same amount from this customer is already recorded on ${before}. If this is that payment, set it aside.`); // prettier-ignore
    }
    const due = theirs.filter((i) => owed(i) > 0);
    const exact = due.filter((i) => owed(i) === line.cents).sort((a, b) => a.number - b.number);
    const [one] = exact;
    if (one !== undefined && exact.length === 1) {
      return spread([one], true, 'The name and the amount fit.');
    }
    if (one !== undefined) {
      return spread(
        [one],
        false,
        'This customer has several invoices of this amount. Is it the oldest?',
      );
    }
    // One customer's open invoices together; two people with one name are never mixed.
    const who = new Set(due.map((i) => i.contactId ?? i.companyId));
    if (due.length > 1 && who.size === 1 && due.reduce((n, i) => n + owed(i), 0) === line.cents) {
      return spread(due, false, 'It pays everything this customer owes. Is that right?');
    }
    const amount = same.filter((i) => owed(i) === line.cents && line.cents > 0);
    if (amount.length === 1) {
      return spread(amount, false, 'Only the amount fits, not the name. Is it this one?');
    }
    return none(
      due.length > 0
        ? 'The name fits a customer, but the amount fits none of their invoices.'
        : 'SAM found no invoice for this.',
    );
  };

  // The sure ones first, so a guess never takes the invoice a clear payment is for.
  const found = new Map<string, BankProposal>();
  for (const wantSure of [true, false]) {
    for (const line of lines) {
      if (found.has(line.id)) continue;
      const p = propose(line);
      if (wantSure && !p.sure) continue;
      for (const part of p.parts) {
        left.set(part.invoiceId, (left.get(part.invoiceId) ?? 0) - part.cents);
      }
      found.set(line.id, { ...line, ...p, sure: wantSure });
    }
  }
  return lines.flatMap((l) => found.get(l.id) ?? []);
}

// ---------------------------------------------------------------- Recording and undoing

export function getBankLine(ctx: Ctx, id: string): BankLine {
  const row = ctx.db.prepare(`SELECT ${COLUMNS} FROM bank_lines l WHERE l.id = ?`).get(id) as
    BankLine | undefined;
  if (row === undefined) throw notFound('Bank line', id);
  return row;
}

const setStatus = (ctx: Ctx, id: string, status: BankLine['status']) =>
  ctx.db.prepare('UPDATE bank_lines SET status = ? WHERE id = ?').run(status, id);

/** Records one line on the invoices a person chose. All of it, or nothing. */
export function recordBankLine(
  ctx: Ctx,
  lineId: string,
  parts: { invoiceId: string; cents: number }[],
): { payments: number; over: number } {
  return ctx.db.transaction(() => {
    const line = getBankLine(ctx, lineId);
    if (line.status !== 'new') {
      throw new SamError('CONFLICT', 'This payment was already dealt with');
    }
    const sum = parts.reduce((n, p) => n + p.cents, 0);
    if (parts.length === 0 || parts.some((p) => !Number.isSafeInteger(p.cents) || p.cents <= 0)) {
      throw new SamError('VALIDATION', 'Choose an invoice and an amount above zero');
    }
    if (new Set(parts.map((p) => p.invoiceId)).size !== parts.length) {
      throw new SamError('VALIDATION', 'Choose each invoice once');
    }
    if (sum > line.cents) {
      throw new SamError(
        'VALIDATION',
        `Only ${formatMoney(line.cents, line.currency)} came in, less than what you divided`,
      );
    }
    const noon = `${line.bookedOn}T12:00:00.000Z`;
    const now = timestamp(ctx);
    for (const p of parts) {
      const inv = getInvoice(ctx, p.invoiceId);
      if (inv.currency !== line.currency) {
        throw new SamError(
          'VALIDATION',
          `${invoiceLabel(inv)} is in ${inv.currency}, but the money came in ${line.currency}`,
        );
      }
      recordPayment(ctx, inv.id, {
        amount: p.cents / 100,
        method: 'bank_transfer',
        paidAt: noon > now ? now : noon,
      });
      ctx.db
        .prepare(
          `INSERT INTO bank_line_payments (payment_id, line_id)
           SELECT id, ? FROM payments WHERE invoice_id = ? ORDER BY rowid DESC LIMIT 1`,
        )
        .run(line.id, inv.id);
    }
    setStatus(ctx, line.id, 'recorded');
    const over = line.cents - sum;
    if (over > 0) {
      const first = getInvoice(ctx, parts[0]?.invoiceId ?? '');
      createTask(ctx, {
        title: `${formatMoney(over, line.currency)} too much was paid with ${invoiceLabel(first)}`,
        details: `${line.payer || 'The customer'} paid ${formatMoney(line.cents, line.currency)} on ${formatDate(line.bookedOn)}. Decide what happens with the rest: send it back, or keep it for their next invoice. SAM has not counted it anywhere.`,
        ...(first.contactId === null ? {} : { contactId: first.contactId }),
      });
    }
    return { payments: parts.length, over };
  })();
}

/** Records many at once. One that can't be recorded doesn't hold up the others. */
export function recordBankLines(
  ctx: Ctx,
  lines: { lineId: string; parts: { invoiceId: string; cents: number }[] }[],
): { recorded: number; over: number; problems: string[] } {
  const out = { recorded: 0, over: 0, problems: [] as string[] };
  for (const l of lines) {
    try {
      if (recordBankLine(ctx, l.lineId, l.parts).over > 0) out.over++;
      out.recorded++;
    } catch (error) {
      if (!(error instanceof SamError)) throw error;
      out.problems.push(error.message);
    }
  }
  return out;
}

/** Takes the payments of a line back off their invoices, as if it was never recorded. */
export function undoBankLine(ctx: Ctx, lineId: string): void {
  ctx.db.transaction(() => {
    const line = getBankLine(ctx, lineId);
    if (line.status === 'aside') {
      setStatus(ctx, line.id, 'new');
      return;
    }
    if (line.status !== 'recorded') throw new SamError('CONFLICT', 'There is nothing to undo here');
    const payments = ctx.db
      .prepare(
        `SELECT p.id, p.invoice_id AS invoiceId, p.amount_cents AS cents FROM payments p
         JOIN bank_line_payments b ON b.payment_id = p.id WHERE b.line_id = ?`,
      )
      .all(line.id) as { id: string; invoiceId: string; cents: number }[];
    for (const p of payments) {
      ctx.db.prepare('DELETE FROM payments WHERE id = ?').run(p.id);
      ctx.db
        .prepare(
          `UPDATE invoices SET paid_cents = paid_cents - ?, updated_at = ?,
             status = CASE WHEN total_cents - (paid_cents - ?) - credited_cents > 0 THEN 'open' ELSE status END,
             paid_at = CASE WHEN total_cents - (paid_cents - ?) - credited_cents > 0 THEN NULL ELSE paid_at END
           WHERE id = ?`,
        )
        .run(p.cents, timestamp(ctx), p.cents, p.cents, p.invoiceId);
      settleRewards(ctx, p.invoiceId);
      const inv = getInvoice(ctx, p.invoiceId);
      if (inv.contactId !== null) {
        recordEvent(ctx, {
          type: 'payment.undone',
          contactId: inv.contactId,
          source: 'system',
          properties: { ...eventProps(inv), amount: p.cents / 100 },
        });
      }
    }
    setStatus(ctx, line.id, 'new');
  })();
}

/** Money that has nothing to do with an invoice, or was counted another way. */
export function setBankLineAside(ctx: Ctx, lineId: string): void {
  if (getBankLine(ctx, lineId).status !== 'new') {
    throw new SamError('CONFLICT', 'This payment was already dealt with');
  }
  setStatus(ctx, lineId, 'aside');
}

export interface BankFileEntry {
  id: string;
  name: string;
  addedAt: string;
  lines: number;
  recorded: number;
}

/** The files read, and the lines already dealt with, newest first. */
export function bankHistory(ctx: Ctx): {
  files: BankFileEntry[];
  done: (BankLine & { parts: BankPart[] })[];
} {
  const files = ctx.db
    .prepare(
      `SELECT f.id, f.name, f.created_at AS addedAt, count(l.id) AS lines,
              coalesce(sum(l.status = 'recorded'), 0) AS recorded
       FROM bank_files f LEFT JOIN bank_lines l ON l.file_id = f.id
       GROUP BY f.id ORDER BY f.created_at DESC, f.rowid DESC LIMIT 100`,
    )
    .all() as BankFileEntry[];
  // shortcut: the newest 200; a search when someone needs an older one.
  const done = ctx.db
    .prepare(
      `SELECT ${COLUMNS} FROM bank_lines l WHERE l.status <> 'new' ORDER BY l.booked_on DESC, l.rowid DESC LIMIT 200`,
    )
    .all() as BankLine[];
  const parts = ctx.db.prepare(
    `SELECT i.id AS invoiceId, 'INV-' || i.number AS label, p.amount_cents AS cents
     FROM bank_line_payments b JOIN payments p ON p.id = b.payment_id
     JOIN invoices i ON i.id = p.invoice_id WHERE b.line_id = ? ORDER BY i.number`,
  );
  return { files, done: done.map((l) => ({ ...l, parts: parts.all(l.id) as BankPart[] })) };
}

/** Forgets a file, such as one read with the wrong columns. Its payments must be undone first. */
export function removeBankFile(ctx: Ctx, id: string): void {
  const file = bankHistory(ctx).files.find((f) => f.id === id);
  if (file === undefined) throw notFound('Bank file', id);
  if (file.recorded > 0) {
    throw new SamError('CONFLICT', 'Payments from this file are recorded. Undo those first.');
  }
  ctx.db.prepare('DELETE FROM bank_files WHERE id = ?').run(id);
}
