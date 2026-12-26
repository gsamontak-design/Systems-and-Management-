import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import { isIban } from '../util/isIban.js';
import { qr } from '../util/qr.js';
import { upiLink } from '../util/upiLink.js';
import { cardNote } from './cardNote.js';
import { formatMoney } from './money.js';

/**
 * How customers can pay the business straight into its own account: bank transfer with a code
 * to scan, UPI and PayPal.me. SAM only shows the details. Nothing a customer does with them
 * marks an invoice as paid: a person or the bank's own file says that the money came.
 */

/** Countries of the euro payment area (SEPA), with how long their account numbers are. */
const SEPA: Record<string, number> = {
  AD: 24, AL: 28, AT: 20, BE: 16, BG: 22, CH: 21, CY: 28, CZ: 24, DE: 22, DK: 18, EE: 20, ES: 24,
  FI: 18, FR: 27, GB: 22, GI: 23, GR: 27, HR: 21, HU: 28, IE: 22, IS: 26, IT: 27, LI: 21, LT: 20,
  LU: 20, LV: 21, MC: 27, MD: 24, ME: 22, MK: 19, MT: 31, NL: 18, NO: 15, PL: 28, PT: 25, RO: 24,
  RS: 22, SE: 24, SI: 19, SK: 24, SM: 27, VA: 22,
}; // prettier-ignore
/** Outside the European Economic Area the code needs the bank's BIC as well. */
const NEEDS_BIC = new Set(['AD', 'AL', 'CH', 'GB', 'GI', 'MC', 'MD', 'ME', 'MK', 'RS', 'SM', 'VA']);
/** What PayPal takes. It has no part amounts for the last three. */
const PAYPAL = new Set(
  'AUD BRL CAD CHF CZK DKK EUR GBP HKD ILS MXN MYR NOK NZD PHP PLN SEK SGD THB USD HUF JPY TWD'.split(
    ' ',
  ),
);
const WHOLE_ONLY = new Set(['HUF', 'JPY', 'TWD']);

const text = (max: number) =>
  z
    .string()
    .trim()
    // eslint-disable-next-line no-control-regex -- a line break would add a line to the code
    .refine((t) => !/[\u0000-\u001f\u007f]/.test(t), 'must be on one line')
    .pipe(z.string().max(max));
const orNull = <T extends z.ZodType<string, string>>(s: T) =>
  s
    .transform((t) => (t === '' ? null : t))
    .nullable()
    .optional()
    .transform((t) => t ?? null);
const squeezed = (max: number) =>
  z
    .string()
    .transform((t) => t.replace(/\s/g, '').toUpperCase())
    .pipe(z.string().max(max));

const bankSchema = z
  .object({
    currency: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{3}$/, 'is three letters, like EUR'),
    holder: text(70).pipe(z.string().min(1, 'is needed')),
    iban: orNull(
      squeezed(34).refine(
        (t) => t === '' || (isIban(t) && (SEPA[t.slice(0, 2)] ?? t.length) === t.length),
        'is not a right account number (IBAN)',
      ),
    ),
    bic: orNull(
      squeezed(11).refine(
        (t) => t === '' || /^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(t),
        'is 8 or 11 letters and numbers',
      ),
    ),
    accountNumber: orNull(text(40)),
    branchCode: orNull(text(40)),
    bankName: orNull(text(80)),
  })
  .strict()
  .refine((b) => b.iban !== null || b.accountNumber !== null, {
    path: ['account'],
    error: 'needs an IBAN or an account number',
  });

const schema = z
  .object({
    banks: z
      .array(bankSchema)
      .max(10)
      .refine(
        (all) => new Set(all.map((b) => b.currency)).size === all.length,
        'can have one account for each currency',
      ),
    upi: z
      .object({
        id: z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9._-]{2,100}@[A-Za-z0-9]{2,60}$/, 'looks like name@bank'),
        name: text(80).pipe(z.string().min(1, 'is needed')),
      })
      .strict()
      .nullable(),
    paypal: z
      .string()
      .trim()
      .transform((t) => t.replace(/^(https?:\/\/)?(www\.)?paypal\.(me|com\/paypalme)\//i, ''))
      .pipe(z.string().regex(/^[A-Za-z0-9]{1,20}$/, 'is only the name after paypal.me/'))
      .nullable(),
  })
  .strict();

export type PayDetails = z.output<typeof schema>;
export type PayDetailsInput = z.input<typeof schema>;
export type BankAccount = PayDetails['banks'][number];

const PARTS: Record<string, string> = {
  currency: 'The currency',
  holder: 'The name on the account',
  iban: 'The IBAN',
  bic: 'The BIC',
  accountNumber: 'The account number',
  branchCode: 'The bank code',
  bankName: 'The bank’s name',
  account: 'Each account',
  banks: 'You',
  id: 'The UPI ID',
  name: 'The name for UPI',
  paypal: 'The PayPal.me name',
};
const NONE: PayDetails = { banks: [], upi: null, paypal: null };

/** The details in force, or those that were in force at `at`. */
export function getPayDetails(ctx: Ctx, at?: string): PayDetails {
  const saved = ctx.db
    .prepare(
      `SELECT details FROM pay_details WHERE ? IS NULL OR created_at <= ?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .pluck()
    .get(at ?? null, at ?? null);
  return typeof saved === 'string' ? (JSON.parse(saved) as PayDetails) : NONE;
}

/** Saves them as a new entry. Returns false when nothing was changed. */
export function storePayDetails(ctx: Ctx, userId: string | null, input: PayDetailsInput): boolean {
  const read = schema.safeParse(input);
  if (!read.success) {
    // Said in the words of the form, not with the names of its fields.
    const issue = read.error.issues[0];
    const what = PARTS[String(issue?.path.at(-1))] ?? 'What you filled in';
    throw new SamError('VALIDATION', `${what} ${issue?.message ?? 'is not right'}`);
  }
  const details = JSON.stringify(read.data);
  if (details === JSON.stringify(getPayDetails(ctx))) return false;
  ctx.db
    .prepare('INSERT INTO pay_details (id, details, changed_by, created_at) VALUES (?, ?, ?, ?)')
    .run(ctx.newId(), details, userId, timestamp(ctx));
  return true;
}

/** The account customers are asked to pay an amount in this currency to. */
export const accountFor = (d: PayDetails, currency: string): BankAccount | null =>
  d.banks.find((b) => b.currency === currency) ?? null;

/** The end of the account number, enough to compare and too little to use. */
export const lastFour = (b: BankAccount): string => (b.iban ?? b.accountNumber ?? '').slice(-4);

/** One way to pay. The PDF, the online pages and SAM's own screen all show the same list. */
export interface PayWay {
  kind: 'bank' | 'upi' | 'paypal';
  title: string;
  facts: [string, string][];
  note: string;
  /** What a phone reads from the code to scan. */
  code: string | null;
  codeHint: string | null;
  url: string | null;
}

const inFours = (iban: string) => iban.replace(/(.{4})(?=.)/g, '$1 ');

/** The European standard for a bank transfer in a QR code (EPC069-12, version 002). */
export function sepaCode(b: BankAccount, cents: number, reference: string): string | null {
  if (b.currency !== 'EUR' || b.iban === null || cents < 1 || cents > 99_999_999_999) return null;
  const country = b.iban.slice(0, 2);
  if (!Object.hasOwn(SEPA, country) || (NEEDS_BIC.has(country) && b.bic === null)) return null;
  const amount = `EUR${(cents / 100).toFixed(2)}`;
  // After the amount: a purpose and a structured reference, both left empty.
  return ['BCD', '002', '1', 'SCT', b.bic ?? '', b.holder, b.iban, amount, '', '', reference].join(
    '\n',
  );
}

/** What an open invoice can be paid with; empty when its saved card pays it, or nothing fits. */
export function payWays(
  ctx: Ctx,
  inv: { id: string; number: number; status: string; balanceCents: number; currency: string },
): PayWay[] {
  if (inv.status !== 'open' || inv.balanceCents <= 0 || cardNote(ctx, inv) !== null) return [];
  const d = getPayDetails(ctx);
  const reference = `INV-${String(inv.number)}`;
  const amount = formatMoney(inv.balanceCents, inv.currency);
  const ways: PayWay[] = [];
  const bank = accountFor(d, inv.currency);
  if (bank !== null) {
    const code = sepaCode(bank, inv.balanceCents, reference);
    const facts: [string, string | null][] = [
      ['Name', bank.holder],
      ['IBAN', bank.iban === null ? null : inFours(bank.iban)],
      ['BIC', bank.bic],
      ['Account number', bank.accountNumber],
      ['Bank code', bank.branchCode],
      ['Bank', bank.bankName],
      ['Amount', amount],
      ['Reference', reference],
    ];
    ways.push({
      kind: 'bank',
      title: 'Bank transfer',
      facts: facts.filter((f): f is [string, string] => f[1] !== null),
      note: 'No card fee. Your bank may have its own charges.',
      code,
      codeHint: code === null ? null : 'Scan this with your banking app',
      url: null,
    });
  }
  if (d.upi !== null && inv.currency === 'INR') {
    ways.push({
      kind: 'upi',
      title: 'UPI',
      facts: [
        ['Name', d.upi.name],
        ['UPI ID', d.upi.id],
        ['Amount', amount],
        ['Reference', reference],
      ],
      note: 'No card fee. Your bank or app may have its own charges.',
      code: upiLink({ ...d.upi, cents: inv.balanceCents, label: reference }),
      codeHint: 'Scan this with your UPI app',
      url: null,
    });
  }
  const whole = inv.balanceCents % 100 === 0;
  if (d.paypal !== null && PAYPAL.has(inv.currency) && (whole || !WHOLE_ONLY.has(inv.currency))) {
    const sum = whole ? String(inv.balanceCents / 100) : (inv.balanceCents / 100).toFixed(2);
    ways.push({
      kind: 'paypal',
      title: 'PayPal',
      facts: [
        ['Amount', amount],
        ['Reference', reference],
      ],
      note: 'Please write the reference in the message. PayPal may charge a fee.',
      code: null,
      codeHint: null,
      url: `https://paypal.me/${d.paypal}/${sum}${inv.currency}`,
    });
  }
  return ways;
}

/** A way to pay for the online pages, which draw the code from its rows of "1" and "0". */
export type ShownPayWay = Omit<PayWay, 'code'> & { squares: string[] | null };

export const shownPayWays = (ctx: Ctx, inv: Parameters<typeof payWays>[1]): ShownPayWay[] =>
  payWays(ctx, inv).map(({ code, ...way }) => ({
    ...way,
    squares:
      (code === null ? null : qr(code))?.map((r) => r.map((on) => (on ? '1' : '0')).join('')) ??
      null,
  }));

/** "Bank transfer: Name Bloom, IBAN DE89..." for an email. */
export const wayInWords = (w: PayWay): string =>
  `${w.title}: ${w.facts.map(([k, v]) => `${k} ${v}`).join(', ')}. ${w.note}`;
