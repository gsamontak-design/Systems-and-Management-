import { SamError } from '../errors.js';

/**
 * RFC 4180 CSV parser: quoted fields, "" escapes, commas and newlines inside quotes,
 * CRLF or LF line ends, an optional UTF-8 byte order mark, and a trailing newline.
 * Also accepts ; or tab as the delimiter (Excel in many regions writes ;).
 */
export function parseCsv(text: string, delimiter = detectDelimiter(text)): string[][] {
  const input = text.startsWith('﻿') ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false;
  let i = 0;
  while (i < input.length) {
    const ch = input.charAt(i);
    if (inQuotes) {
      if (ch === '"') {
        if (input.charAt(i + 1) === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        const next = input.charAt(i);
        if (next !== '' && next !== delimiter && next !== '\n' && next !== '\r') {
          throw new SamError(
            'VALIDATION',
            `CSV line ${rows.length + 1}: text after a closing quote`,
          );
        }
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      i++;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
      fieldStarted = false;
      i++;
    } else if (ch === '\n' || ch === '\r') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      fieldStarted = false;
      i += ch === '\r' && input.charAt(i + 1) === '\n' ? 2 : 1;
    } else {
      field += ch;
      fieldStarted = true;
      i++;
    }
  }
  if (inQuotes) {
    throw new SamError('VALIDATION', `CSV line ${rows.length + 1}: a quoted field is never closed`);
  }
  if (fieldStarted || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

/** Picks , ; or tab, whichever appears most in the first line outside quotes. */
export function detectDelimiter(text: string): string {
  const firstLine = (text.split(/\r?\n/, 1)[0] ?? '').replace(/"[^"]*"/g, '');
  const counts = [',', ';', '\t'].map((d) => [d, firstLine.split(d).length - 1] as const);
  const best = counts.reduce((a, b) => (b[1] > a[1] ? b : a));
  return best[1] > 0 ? best[0] : ',';
}

/** A cell for a program that wants the text exactly as it is, and never opens it as a sheet. */
export const csvPlainCell = (s: string): string =>
  /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;

/** One CSV cell; cells that a spreadsheet would read as a formula are made plain text. */
export function csvCell(v: string | number | boolean | null | undefined): string {
  const s = v === null || v === undefined ? '' : String(v);
  return csvPlainCell(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s);
}
