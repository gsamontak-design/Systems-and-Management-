import { z } from 'zod';
import { SamError } from '../errors.js';
import { bankDay } from '../util/bankDay.js';
import { parseCsv } from '../util/csv.js';
import { all, readXml, textAt, xmlText, type XmlNode } from '../util/xml.js';

/**
 * Reads what a bank lets you download: CAMT.053, OFX or CSV. Only money that came in and is
 * booked counts; what is left out is counted, so nothing goes missing unseen.
 */
export interface BankMoney {
  /** The business's own account, as the bank writes it; '' when the file doesn't say. */
  account: string;
  bookedOn: string;
  cents: number;
  currency: string;
  payer: string;
  reference: string;
  /** The bank's own number for the line, when it gives one. */
  bankRef: string;
}
export interface LeftOut {
  /** Money that went out, and payments taken back. */
  out: number;
  /** Not booked yet. */
  pending: number;
  /** Lines SAM could not read. */
  unread: number;
}
export interface BankFileRead {
  format: 'camt' | 'ofx' | 'csv';
  lines: BankMoney[];
  left: LeftOut;
}

/** An amount in cents, below zero when it went out; null when it is not clearly an amount. */
export function bankAmount(written: string, decimal: '.' | ','): number | null {
  let t = written.replace(/[\s\u00a0\u202f'’]|[A-Z]{3}|\p{Sc}/gu, '').replace(/[−–]/g, '-');
  const minus = /^-|-$|^\(.*\)$/.test(t);
  t = t.replace(/^[-+(]|[-+)]$/g, '');
  const thousands = decimal === '.' ? ',' : '\\.';
  const cents = decimal === '.' ? '\\.' : ',';
  const m = new RegExp(
    `^(\\d{1,3}(?:${thousands}\\d{3})+|\\d{1,12})(?:${cents}(\\d{1,2})0*)?$`,
  ).exec(t);
  if (m === null) return null;
  const n = Number((m[1] ?? '').replace(/\D/g, '')) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(n) ? (minus ? -n : n) : null;
}

/** Counts a line that is left out. */
function skip(left: LeftOut, why: keyof LeftOut): BankMoney[] {
  left[why]++;
  return [];
}

const tidy = (t: string) => t.replace(/\s+/g, ' ').trim().slice(0, 500);

/** Banks still write files in the old Western European letters. */
export function bankText(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

// ---------------------------------------------------------------- CAMT.053

function readCamt(text: string): BankFileRead {
  const left: LeftOut = { out: 0, pending: 0, unread: 0 };
  const statements = all(readXml(text), 'BkToCstmrStmt/Stmt');
  if (statements.length === 0) {
    throw new SamError(
      'VALIDATION',
      'This is not a bank statement in CAMT.053. Ask your bank for that one, or for OFX or CSV.',
    );
  }
  const amount = (n: XmlNode | undefined) => (n === undefined ? null : bankAmount(n.text, '.'));
  const details = (n: XmlNode) => ({
    payer: tidy(
      textAt(n, 'RltdPties/Dbtr/Nm') ||
        textAt(n, 'RltdPties/Dbtr/Pty/Nm') ||
        textAt(n, 'RltdPties/UltmtDbtr/Nm') ||
        textAt(n, 'RltdPties/UltmtDbtr/Pty/Nm'),
    ),
    reference: tidy(
      [
        ...all(n, 'RmtInf/Ustrd').map((x) => x.text),
        ...all(n, 'RmtInf/Strd/CdtrRefInf/Ref').map((x) => x.text),
        ...all(n, 'RmtInf/Strd/RfrdDocInf/Nb').map((x) => x.text),
        textAt(n, 'Refs/EndToEndId').replace(/^NOTPROVIDED$/i, ''),
        textAt(n, 'AddtlTxInf'),
      ].join(' '),
    ),
  });
  const lines = statements.flatMap((s) => {
    const account = textAt(s, 'Acct/Id/IBAN') || textAt(s, 'Acct/Id/Othr/Id');
    return all(s, 'Ntry').flatMap((e): BankMoney[] => {
      const back = ['true', '1'].includes(textAt(e, 'RvslInd'));
      if (textAt(e, 'CdtDbtInd') !== 'CRDT' || back) return skip(left, 'out');
      if ((textAt(e, 'Sts/Cd') || textAt(e, 'Sts')) !== 'BOOK') return skip(left, 'pending');
      const [amt] = all(e, 'Amt');
      const cents = amount(amt);
      const bookedOn = bankDay(
        textAt(e, 'BookgDt/Dt') || textAt(e, 'BookgDt/DtTm') || textAt(e, 'ValDt/Dt'),
        'dmy',
      );
      const currency = amt?.attributes.Ccy ?? '';
      if (cents === null || cents <= 0 || bookedOn === null || !/^[A-Z]{3}$/.test(currency)) {
        return skip(left, 'unread');
      }
      const bankRef = textAt(e, 'AcctSvcrRef') || textAt(e, 'NtryRef');
      const base = { account, bookedOn, currency };
      const parts = all(e, 'NtryDtls/TxDtls');
      // Several payments booked as one: taken apart only when they add up to it.
      const each = parts.map((p) => {
        const a = all(p, 'Amt')[0] ?? all(p, 'AmtDtls/TxAmt/Amt')[0];
        const own = textAt(p, 'CdtDbtInd');
        return a?.attributes.Ccy === currency && own !== 'DBIT' ? amount(a) : null;
      });
      const sum = each.reduce<number>((n, c) => n + (c ?? Number.NaN), 0);
      if (parts.length > 1 && sum === cents && each.every((c) => (c ?? 0) > 0)) {
        return parts.map((p, i) => ({
          ...base,
          ...details(p),
          cents: each[i] ?? 0,
          bankRef: `${bankRef} ${textAt(p, 'Refs/AcctSvcrRef') || textAt(p, 'Refs/TxId')}`.trim(),
        }));
      }
      const all1 = parts.map(details);
      return [
        {
          ...base,
          cents,
          bankRef,
          payer: tidy([...new Set(all1.map((d) => d.payer))].join(', ')),
          reference: tidy([...all1.map((d) => d.reference), textAt(e, 'AddtlNtryInf')].join(' ')),
        },
      ];
    });
  });
  return { format: 'camt', lines, left };
}

// ---------------------------------------------------------------- OFX

/** Older OFX files don't close their tags, so a value runs to the end of its line. */
function readOfx(text: string): BankFileRead {
  if (/<!(DOCTYPE|ENTITY)/i.test(text)) readXml(text);
  const left: LeftOut = { out: 0, pending: 0, unread: 0 };
  const value = (part: string, tag: string) =>
    xmlText(new RegExp(`<${tag}>([^<\\r\\n]*)`, 'i').exec(part)?.[1] ?? '').trim();
  const lines = text
    .split(/<(?:STMTRS|CCSTMTRS)>/i)
    .slice(1)
    .flatMap((statement) => {
      const currency = value(statement, 'CURDEF').toUpperCase();
      const account = value(statement, 'ACCTID');
      return statement
        .split(/<STMTTRN>/i)
        .slice(1)
        .flatMap((rest): BankMoney[] => {
          const t = rest.split(/<\/STMTTRN>|<\/BANKTRANLIST>/i)[0] ?? '';
          const written = value(t, 'TRNAMT');
          const cents = bankAmount(written, /,\d{1,2}$/.test(written) ? ',' : '.');
          const bookedOn = bankDay(value(t, 'DTPOSTED').slice(0, 8), 'dmy');
          if (cents === null || cents === 0 || bookedOn === null || !/^[A-Z]{3}$/.test(currency)) {
            return skip(left, 'unread');
          }
          if (cents < 0) return skip(left, 'out');
          return [
            {
              account,
              bookedOn,
              cents,
              currency,
              payer: tidy(value(t, 'NAME')),
              reference: tidy([value(t, 'MEMO'), value(t, 'REFNUM')].join(' ')),
              bankRef: value(t, 'FITID'),
            },
          ];
        });
    });
  return { format: 'ofx', lines, left };
}

// ---------------------------------------------------------------- CSV

const column = z.number().int().min(0).max(199);
/** Which column is what. Columns count from 0. */
export const bankLayoutSchema = z
  .object({
    date: column,
    order: z.enum(['dmy', 'mdy']),
    amount: column,
    decimal: z.enum(['.', ',']),
    payer: column.nullable(),
    reference: column.nullable(),
    /** For banks that write no minus: the column that says in or out, and its word for in. */
    direction: column.nullable(),
    inWord: z.string().trim().max(40),
    /** A column with the currency, or else the one currency of the whole file. */
    currencyColumn: column.nullable(),
    currency: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{3}$/, 'is three letters, like EUR'),
  })
  .strict()
  .refine((l) => l.direction === null || l.inWord !== '', 'Say which word means money in');
export type BankLayout = z.output<typeof bankLayoutSchema>;

const filled = (r: string[]) => r.filter((c) => c.trim() !== '').length;

/** The rows from the one with the headings on. Banks put a few lines of their own before it. */
export function bankTable(text: string): string[][] {
  let best: string[][] = [];
  for (const delimiter of [';', ',', '\t']) {
    let rows: string[][];
    try {
      rows = parseCsv(text, delimiter);
    } catch {
      continue;
    }
    const wide = Math.max(0, ...rows.slice(0, 40).map(filled));
    if (wide >= 3 && wide > filled(best[0] ?? [])) {
      // The headings are the first row about as full as the fullest, and never hold an amount.
      const at = rows.findIndex((r) => filled(r) >= wide * 0.7);
      best = rows.slice(at);
    }
  }
  if (best.length < 2) {
    throw new SamError('VALIDATION', 'SAM can’t find a table with payments in this file');
  }
  return best;
}

export const headerOf = (table: string[][]): string =>
  JSON.stringify((table[0] ?? []).map((c) => c.trim()));

export function readBankCsv(table: string[][], layout: BankLayout): BankFileRead {
  const left: LeftOut = { out: 0, pending: 0, unread: 0 };
  const lines = table.slice(1).flatMap((r): BankMoney[] => {
    const cell = (at: number | null) => (at === null ? '' : (r[at] ?? '').trim());
    const written = cell(layout.amount);
    const word = cell(layout.direction).toLowerCase();
    // Banks with a column for money in leave it empty when money went out.
    if (written === '' && filled(r) >= 2) return skip(left, 'out');
    const cents = bankAmount(written, layout.decimal);
    const bookedOn = bankDay(cell(layout.date), layout.order);
    const currency = (cell(layout.currencyColumn) || layout.currency).toUpperCase();
    if (cents === null || cents === 0 || bookedOn === null || !/^[A-Z]{3}$/.test(currency)) {
      return skip(left, 'unread');
    }
    if (cents < 0 || (layout.direction !== null && word !== layout.inWord.toLowerCase())) {
      return skip(left, 'out');
    }
    return [
      {
        account: '',
        bookedOn,
        cents,
        currency,
        payer: tidy(cell(layout.payer)),
        reference: tidy(cell(layout.reference)),
        bankRef: '',
      },
    ];
  });
  return { format: 'csv', lines, left };
}

/** CAMT or OFX as it is; null for a table, whose columns someone has to name first. */
export function readBankFile(text: string): BankFileRead | null {
  const start = text.slice(0, 4000);
  if (/OFXHEADER|<OFX>/i.test(start)) return readOfx(text);
  if (/^\uFEFF?\s*</.test(start)) return readCamt(text);
  return null;
}
