import { accountsIn } from '../ai/private.js';
import { z } from 'zod';
import { documentFacts } from '../ai/documentFacts.js';
import type { ChatModel } from '../ai/model.js';
import type { Workspace } from '../config/workspace.js';
import { timestamp, type Ctx } from '../crm/context.js';
import {
  fileData,
  readStoredFile,
  removeStoredFile,
  safeFileName,
  storeFile,
} from '../crm/files.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { sha256 } from '../security/secrets.js';
import { getSettings } from '../settings/settings.js';
import { isHeic, readAnyDocument, type Readers } from '../service/readPictures.js';
import { amountCents } from '../util/amountCents.js';
import { fileKind } from '../util/fileKind.js';
import { addDays, businessToday, formatDate } from './documents.js';
import {
  createExpense,
  deleteExpense,
  getExpense,
  type CreateExpenseInput,
  type Expense,
} from './expenses.js';
import { defaultCurrency, formatMoney, moneyInput, toCents } from './money.js';
import { listSuppliers } from './suppliers.js';

/**
 * An expense from a photo or PDF of its receipt. This Mac reads the words; rules pick out the
 * shop, date, total, tax and currency, and the local AI looks for what the rules missed. A
 * value that does not stand in the text is left empty, and nothing is saved until a person
 * has looked at it.
 */

/** A value with the words on the receipt it came from. */
interface Seen<T> {
  value: T;
  written: string;
}
export interface ReceiptFacts {
  shop: Seen<string> | null;
  date: Seen<string> | null;
  totalCents: Seen<number> | null;
  taxCents: Seen<number> | null;
  currency: Seen<string> | null;
}

const MONEY = /(?<![\d.,/:-])\d(?:[\d.,]*\d)?(?:(?<= \d{3}|\d) \d{3}(?:[.,]\d{2})?)?(?![\d/:-])/g;
/** Amounts of money on a line: not percentages. */
const amounts = (line: string, decimals: boolean): Seen<number>[] =>
  [...line.replace(/\d+(?:[.,]\d+)?\s*%/g, ' ').matchAll(MONEY)].flatMap(([written]) => {
    const value = amountCents(written);
    return value === null || (decimals && !/[.,]\d{2}$/.test(written)) ? [] : [{ value, written }];
  });

const TOTAL =
  /\b(?:grand total|total|totaal|totale|gesamt|summe|amount due|balance due|to pay|amount paid)\b/i;
const NOT_TOTAL =
  /sub\s*-?\s*total|\btotal\s+(?:tax|vat|gst|hst|items?|qty|savings?|discount|saved|points)\b|\b(?:before|excl|excluding|net)\b/i;
const TAX = /\b(?:vat|tax|gst|hst|pst|tva|iva|mwst|btw)\b/i;
const NOT_TAX =
  /\b(?:invoice|receipt|no\.?|number|reg|registration|id|excl\w*|incl\w*|before|net)\b/i;

/** The highest amount on a line that says "total", or on the line under it. */
function findTotal(lines: string[]): Seen<number> | null {
  const found = lines.flatMap((line, i) => {
    if (!TOTAL.test(line) || NOT_TOTAL.test(line)) return [];
    const here = amounts(line, false).at(-1);
    if (here !== undefined) return [here];
    const next = lines[i + 1] ?? '';
    return /\p{L}{4,}/u.test(next) ? [] : amounts(next, true).slice(-1);
  });
  return found.sort((a, b) => b.value - a.value)[0] ?? null;
}

/** The tax, when the receipt names just one amount for it. */
function findTax(lines: string[], total: number | undefined): Seen<number> | null {
  const found = lines.flatMap((line) =>
    TAX.test(line) && !NOT_TAX.test(line) ? amounts(line, true).slice(-1) : [],
  );
  const [first] = found;
  return first === undefined ||
    found.some((f) => f.value !== first.value) ||
    first.value >= (total ?? Infinity)
    ? null
    : first;
}

const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
const DATES = new RegExp(
  [
    String.raw`\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b`,
    String.raw`\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})\b`,
    String.raw`\b(\d{1,2})(?:st|nd|rd|th)?[ -]?(${MONTHS.join('|')})[a-z]*\.?,?[ -]?(\d{4}|\d{2})\b`,
    String.raw`\b(${MONTHS.join('|')})[a-z]*\.? ?(\d{1,2})(?:st|nd|rd|th)?,? (\d{4})\b`,
  ].join('|'),
  'gi',
);

/** The first real date in a text that is not in the future. `monthFirst`: 12/03 is 3 December. */
export function findDate(text: string, today: string, monthFirst: boolean): Seen<string> | null {
  const month = (name = '') => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
  for (const m of text.matchAll(DATES)) {
    const n = (i: number) => Number(m[i]);
    let [y, mo, d] = [n(1), n(2), n(3)];
    if (m[4] !== undefined) {
      [d, mo, y] = [n(4), n(5), n(6)];
      if (mo > 12 || (monthFirst && d <= 12)) [d, mo] = [mo, d];
    } else if (m[7] !== undefined) [d, mo, y] = [n(7), month(m[8]), n(9)];
    else if (m[10] !== undefined) [mo, d, y] = [month(m[10]), n(11), n(12)];
    if (y < 100) y += 2000;
    const value = `${String(y)}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    // A day ahead is fine: the shop may be in another time zone.
    if (z.iso.date().safeParse(value).success && value <= addDays(today, 1) && y > 1999) {
      return { value, written: m[0] };
    }
  }
  return null;
}

const HEADING =
  /^\W*(?:tax invoice|invoice|(?:sales |customer )?receipt|welcome|thank you|copy)\b/i;
function findShop(lines: string[]): Seen<string> | null {
  const line = lines
    .slice(0, 6)
    .find(
      (l) =>
        /\p{L}{2}/u.test(l) && !HEADING.test(l) && !/\d{3}|\d[.,]\d{2}\b/.test(l) && l.length <= 80,
    );
  return line === undefined ? null : { value: line, written: line };
}

const DOLLARS = ['USD', 'AUD', 'CAD', 'NZD', 'SGD', 'HKD'];
/** By its code, or by a sign that means one currency; "$" only says which one at home. */
function findCurrency(text: string, own: string): Seen<string> | null {
  const code =
    /\b(?:USD|GBP|EUR|AUD|CAD|NZD|INR|JPY|CHF|SEK|NOK|DKK|PLN|CZK|SGD|HKD|ZAR|AED)\b/.exec(
      text,
    )?.[0];
  if (code !== undefined) return { value: code, written: code };
  const signs: Record<string, string> = { '£': 'GBP', '€': 'EUR', '₹': 'INR', '¥': 'JPY' };
  const sign = /[£€₹¥$]/.exec(text)?.[0];
  if (sign === undefined) return null;
  const value = signs[sign] ?? (DOLLARS.includes(own) ? own : null);
  return value === null ? null : { value, written: sign };
}

/** What the rules can tell from a receipt's lines. */
export function receiptFacts(
  lines: string[],
  o: { today: string; currency: string; monthFirst: boolean },
): ReceiptFacts {
  const clean = lines.map((l) => l.replace(/\s+/g, ' ').trim()).filter((l) => l !== '');
  const text = clean.join('\n');
  const totalCents = findTotal(clean);
  return {
    shop: findShop(clean),
    date: findDate(text, o.today, o.monthFirst),
    totalCents: totalCents?.value === 0 ? null : totalCents,
    taxCents: findTax(clean, totalCents?.value),
    currency: findCurrency(text, o.currency),
  };
}

const ASKED = {
  shop: 'the name of the shop or business that was paid',
  date: 'the date of the purchase',
  total: 'the total amount paid',
  tax: 'the amount of tax or VAT, not the percentage',
};

/** Lets the AI look for what the rules missed; only what stands in the text counts. */
async function fillGaps(
  facts: ReceiptFacts,
  text: string,
  model: ChatModel,
  day: (written: string) => Seen<string> | null,
): Promise<ReceiptFacts> {
  const missing = [
    ...(facts.shop === null ? (['shop'] as const) : []),
    ...(facts.date === null ? (['date'] as const) : []),
    ...(facts.totalCents === null ? (['total'] as const) : []),
    ...(facts.taxCents === null && TAX.test(text) ? (['tax'] as const) : []),
  ];
  if (missing.length === 0) return facts;
  let got: Record<string, string | null>;
  try {
    got = await documentFacts(
      model,
      text,
      missing.map((name) => ({ name, description: ASKED[name] })),
    );
  } catch {
    return facts; // Without the AI's help the person types what is missing.
  }
  const money = (written: string | null | undefined): Seen<number> | null => {
    const value = written == null ? null : amountCents(written);
    return value === null || value === 0 || written == null ? null : { value, written };
  };
  const totalCents = facts.totalCents ?? money(got.total);
  const tax = facts.taxCents ?? money(got.tax);
  return {
    ...facts,
    shop: facts.shop ?? (got.shop == null ? null : { value: got.shop, written: got.shop }),
    date: facts.date ?? (got.date == null ? null : day(got.date)),
    totalCents,
    taxCents: tax !== null && tax.value < (totalCents?.value ?? Infinity) ? tax : null,
  };
}

const fileInput = z.object({ name: z.string().max(1000), data: fileData }).strict();

function receiptFile(input: z.input<typeof fileInput>): { name: string; bytes: Buffer } {
  const v = parseInput(fileInput, input, 'receipt');
  const bytes = Buffer.from(v.data, 'base64');
  const kind = isHeic(bytes) ? 'heic' : fileKind(bytes);
  if (kind === null) {
    throw new SamError('VALIDATION', 'Choose a photo (JPG, PNG, HEIC, WebP or GIF) or a PDF');
  }
  return { name: `${safeFileName(v.name).replace(/\.[^.]*$/, '') || 'receipt'}.${kind}`, bytes };
}

export interface ReadReceipt extends ReceiptFacts {
  /** False when there were no words to read at all. */
  readable: boolean;
  /** A supplier with the shop's name. */
  supplierId: string | null;
  /** The bank account on it, for a bill. */
  account: string | null;
}

/** Reads a receipt. Nothing is saved. */
export async function readReceipt(
  ctx: Ctx,
  input: z.input<typeof fileInput>,
  readers: Readers,
  model: ChatModel | null,
): Promise<ReadReceipt> {
  const { name, bytes } = receiptFile(input);
  const lines = await readAnyDocument(name, bytes, readers);
  const today = businessToday(ctx);
  // Only the Americas (and mostly the US) write the month first.
  const monthFirst =
    defaultCurrency(ctx) === 'USD' &&
    /^(America|US|Pacific\/Honolulu)/.test(getSettings(ctx)?.timezone ?? 'America');
  let facts = receiptFacts(lines, { today, currency: defaultCurrency(ctx), monthFirst });
  const readable = lines.some((l) => l.trim() !== '');
  if (model !== null && readable) {
    facts = await fillGaps(facts, lines.join('\n'), model, (d) => findDate(d, today, monthFirst));
  }
  const shop = facts.shop?.value.toLowerCase();
  return {
    ...facts,
    readable,
    supplierId: listSuppliers(ctx).find((s) => s.name.toLowerCase() === shop)?.id ?? null,
    account: accountsIn(lines.join('\n'))[0] ?? null,
  };
}

const saveInput = z
  .object({
    file: z.unknown(),
    expense: z.unknown(),
    shop: z.string().trim().max(200).nullish(),
    tax: moneyInput.nullish(),
    /** The person has seen the warning about one like it. */
    sure: z.boolean().optional(),
  })
  .strict();

/** Expenses that look like this one: the same receipt, or the same amount on the same day. */
function likeIt(ctx: Ctx, sha: string, e: Pick<Expense, 'amountCents' | 'currency' | 'spentOn'>) {
  return ctx.db
    .prepare(
      `SELECT e.id FROM expenses e LEFT JOIN expense_receipts r ON r.expense_id = e.id
       WHERE r.sha256 = ? OR (e.amount_cents = ? AND e.currency = ? AND e.spent_on = ?)
       ORDER BY e.created_at DESC, e.id DESC LIMIT 3`,
    )
    .pluck()
    .all(sha, e.amountCents, e.currency, e.spentOn) as string[];
}

const DUPLICATE = Symbol('duplicate');

/**
 * Saves the expense with its receipt. When there is already one like it, nothing is saved
 * and the ones found come back in words, until the person says they are sure.
 */
export function saveReceipt(
  ctx: Ctx,
  workspace: Workspace,
  input: z.input<typeof saveInput>,
): { saved: Expense } | { duplicates: string[] } {
  const v = parseInput(saveInput, input, 'expense');
  const { name, bytes } = receiptFile(v.file as z.input<typeof fileInput>);
  const sha = sha256(bytes);
  let duplicates: string[] = [];
  const storedAs = storeFile(workspace, bytes);
  try {
    const saved = ctx.db.transaction(() => {
      const e = createExpense(ctx, v.expense as CreateExpenseInput);
      if (v.sure !== true) {
        duplicates = likeIt(ctx, sha, e)
          .filter((id) => id !== e.id)
          .map((id) => {
            const old = getExpense(ctx, id);
            return `${old.category}, ${formatMoney(old.amountCents, old.currency)}, ${formatDate(old.spentOn)}`;
          });
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- takes the expense back
        if (duplicates.length > 0) throw DUPLICATE;
      }
      const taxCents = v.tax == null ? null : toCents(v.tax);
      if (taxCents !== null && taxCents >= e.amountCents) {
        throw new SamError('VALIDATION', 'The tax must be less than the amount');
      }
      ctx.db
        .prepare(
          `INSERT INTO expense_receipts (expense_id, name, stored_as, size_bytes, sha256, shop,
             tax_cents, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(e.id, name, storedAs, bytes.length, sha, v.shop ?? null, taxCents, timestamp(ctx));
      return getExpense(ctx, e.id);
    })();
    return { saved };
  } catch (error) {
    removeStoredFile(workspace, { stored_as: storedAs });
    if (error === DUPLICATE) return { duplicates };
    throw error;
  }
}

const receiptRow = (ctx: Ctx, expenseId: string) =>
  ctx.db
    .prepare('SELECT name, stored_as FROM expense_receipts WHERE expense_id = ?')
    .get(expenseId) as { name: string; stored_as: string } | undefined;

/** A receipt's name and bytes, for downloading. */
export function openReceipt(
  ctx: Ctx,
  workspace: Workspace,
  expenseId: string,
): { name: string; bytes: Buffer } {
  const row = receiptRow(ctx, expenseId);
  if (row === undefined) throw notFound('Receipt', expenseId);
  return { name: row.name, bytes: readStoredFile(workspace, row) };
}

/** Deletes an expense and its receipt. */
export function deleteExpenseAndReceipt(
  ctx: Ctx,
  workspace: Workspace | undefined,
  id: string,
): void {
  const row = receiptRow(ctx, id);
  if (row !== undefined && workspace === undefined) {
    throw new SamError('CONFLICT', 'This expense has a receipt. Delete it in the SAM app.');
  }
  deleteExpense(ctx, id);
  if (row !== undefined && workspace !== undefined) removeStoredFile(workspace, row);
}
