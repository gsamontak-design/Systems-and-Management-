import { drawPdf, printable, PAGE, PdfWriter, wrapText } from '../revenue/pdf.js';
import type { DocumentFile } from '../revenue/documentPdf.js';
import { csvCell } from '../util/csv.js';
import type { ReportResult } from './reports.js';

/** A report as a table: what the spreadsheet, the PDF and the scheduled email all show. */
export interface ReportTable {
  title: string;
  /** "this month", or "this month, next to the period before (2026-11-01 to 2026-11-22)". */
  period: string;
  head: string[];
  /** The rows as people read them, the total last. */
  rows: string[][];
}

const change = (c: number | null | undefined) =>
  c === null || c === undefined ? '' : `${c > 0 ? '+' : ''}${String(c)}%`;
/** "closeMonth" and "lifecycle_stage" as words. */
const words = (s: string) =>
  s
    .replace(/[_.]/g, ' ')
    .replace(/([a-z])([A-Z])/g, (_, a: string, b: string) => `${a} ${b.toLowerCase()}`);
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function headOf(r: ReportResult): string[] {
  const by = r.groupBy === null ? '' : capital(r.groupLabel ?? words(r.groupBy));
  return r.before === undefined ? [by, 'Result'] : [by, 'Result', 'Before', 'Change'];
}

export function reportTable(r: ReportResult): ReportTable {
  const before = r.before;
  return {
    title: words(r.title),
    period:
      before === undefined ? r.period.label : `${r.period.label}, next to ${before.period.label}`,
    head: headOf(r),
    rows: [
      ...r.rows.map((x) => [
        words(x.key),
        x.text,
        ...(x.before === undefined ? [] : [x.before.text, change(x.before.change)]),
      ]),
      [
        'Total',
        r.totalText,
        ...(before === undefined ? [] : [before.totalText, change(before.change)]),
      ],
    ],
  };
}

const fileName = (title: string, ending: string) =>
  `${
    title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'report'
  }.${ending}`;

/** For Excel, Numbers or Google Sheets: plain numbers, so they can be added up. */
export function reportCsv(r: ReportResult): DocumentFile {
  const t = reportTable(r);
  // Not through csvCell, which would turn a number below zero into text.
  const plain = (n: number) => (r.unit === 'money' ? (n / 100).toFixed(2) : String(n));
  const unit = r.currency === null ? '' : ` (${r.currency})`;
  const head = t.head.map((h, i) => csvCell(i === 0 || h === 'Change' ? h : `${h}${unit}`));
  const line = (key: string, value: number, old?: { value: number; change: number | null }) =>
    [
      csvCell(key),
      plain(value),
      ...(old === undefined
        ? []
        : [plain(old.value), old.change === null ? '' : `${String(old.change)}%`]),
    ].join(',');
  const lines = [
    head.join(','),
    ...r.rows.map((x) => line(words(x.key), x.value, x.before)),
    line('Total', r.total, r.before && { value: r.before.total, change: r.before.change }),
  ];
  return {
    name: fileName(t.title, 'csv'),
    // The byte-order mark makes Excel read the file as UTF-8 (names with accents stay right).
    bytes: Buffer.from(`\uFEFF${lines.join('\r\n')}\r\n`),
  };
}

const LEFT = 48;
const RIGHT = PAGE.width - 48;
const BOTTOM = PAGE.height - 64;

export const reportPdf = (r: ReportResult, business: string): DocumentFile =>
  drawPdf(() => layOut(r, business));

function layOut(r: ReportResult, business: string): DocumentFile {
  const t = reportTable(r);
  const pdf = new PdfWriter();
  const show = (s: string) => printable(s, 'the report');
  const columns = t.head.length - 1;
  const width = 90;
  /** The right edge of each number column. */
  const edge = (i: number) => RIGHT - (columns - i) * width;
  let y = 0;
  const heading = () => {
    t.head.forEach((h, i) => {
      if (i === 0) pdf.text(show(h), LEFT, y, { size: 9, bold: true });
      else pdf.text(show(h), edge(i), y, { size: 9, bold: true, right: true });
    });
    pdf.line(LEFT, RIGHT, y + 6);
    y += 22;
  };
  pdf.addPage();
  y = 60;
  if (business !== '') {
    pdf.text(show(business), LEFT, y, { size: 10, gray: 0.4 });
    y += 24;
  }
  for (const l of wrapText(show(t.title), RIGHT - LEFT, 16, true)) {
    pdf.text(l, LEFT, y, { size: 16, bold: true });
    y += 20;
  }
  pdf.text(show(capital(t.period)), LEFT, y, { size: 10, gray: 0.4 });
  y += 30;
  heading();
  t.rows.forEach((row, n) => {
    const total = n === t.rows.length - 1;
    const label = wrapText(show(row[0] ?? ''), edge(1) - width - LEFT, 10, total);
    if (y + label.length * 13 > BOTTOM) {
      pdf.addPage();
      y = 60;
      heading();
    }
    if (total) pdf.line(LEFT, RIGHT, y - 13);
    row.slice(1).forEach((cell, i) => {
      pdf.text(show(cell), edge(i + 1), y, { size: 10, right: true, bold: total });
    });
    for (const l of label) {
      pdf.text(l, LEFT, y, { size: 10, bold: total });
      y += 13;
    }
    y += 5;
  });
  return { name: fileName(t.title, 'pdf'), bytes: pdf.finish(show(t.title)) };
}
