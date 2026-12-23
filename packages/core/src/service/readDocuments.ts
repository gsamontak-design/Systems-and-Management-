import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SamError } from '../errors.js';
import { columnIndex } from '../util/columnIndex.js';
import { openZip } from '../util/zip.js';

/**
 * Gets the words out of Word, Excel and PDF files, so the local AI can answer from them. The
 * files may come from anyone: nothing in them is run, no link in them is followed, and size,
 * unpacked size, pages and time all have limits.
 */
export const MAX_DOCUMENT_PAGES = 300;
const MAX_ROWS = 20_000;
const MAX_COLUMNS = 200;

const invalid = (message: string) => new SamError('VALIDATION', message);

const NAMED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const unescape = (s: string) =>
  s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(lt|gt|amp|quot|apos));/gi, (all, hex, dec, name) => {
    if (typeof name === 'string') return NAMED[name.toLowerCase()] ?? all;
    const code = typeof hex === 'string' ? parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });

interface Token {
  /** The tag's name without its prefix ("w:t" is "t"), or null for the text between tags. */
  tag: string | null;
  kind: 'open' | 'close' | 'empty' | 'text';
  /** The tag as written, or the text. */
  raw: string;
}

/** An XML file's tags and text in order. A file that defines its own entities is refused. */
function* tokens(xml: string): Generator<Token> {
  if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) throw invalid('SAM does not open files of this kind');
  let at = 0;
  while (at < xml.length) {
    const open = xml.indexOf('<', at);
    const textEnd = open === -1 ? xml.length : open;
    if (textEnd > at) yield { tag: null, kind: 'text', raw: unescape(xml.slice(at, textEnd)) };
    const close = xml.indexOf('>', textEnd);
    if (open === -1 || close === -1) return;
    at = close + 1;
    const raw = xml.slice(open, at);
    const m = /^<(\/?)(?:[\w.-]+:)?([\w.-]+)/.exec(raw);
    if (m === null) continue;
    const kind = m[1] === '/' ? 'close' : raw.endsWith('/>') ? 'empty' : 'open';
    yield { tag: m[2] ?? '', kind, raw };
  }
}

const attribute = (raw: string, name: string): string | null => {
  const m = new RegExp(`\\s(?:[\\w.-]+:)?${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(raw);
  return m === null ? null : unescape(m[1] ?? m[2] ?? '');
};

/** A Word file's paragraphs; the cells of a table row are on one line. */
export function readWord(bytes: Buffer): string[] {
  const xml = openZip(bytes).text('word/document.xml');
  if (xml === null) throw invalid('This is not a Word file (.docx)');
  const lines: string[] = [];
  let line = '';
  let cells = 0;
  let inText = false;
  for (const t of tokens(xml)) {
    if (t.tag === null) line += inText ? t.raw : '';
    else if (t.tag === 't') inText = t.kind === 'open';
    else if (t.tag === 'tab' && t.kind === 'empty') line += ' ';
    else if (t.tag === 'br') line += '\n';
    else if (t.tag === 'tc') {
      cells += t.kind === 'open' ? 1 : -1;
      if (t.kind === 'close') line = `${line.trimEnd()} | `;
    } else if ((t.tag === 'p' && t.kind !== 'open') || (t.tag === 'tr' && t.kind === 'close')) {
      // Inside a table cell a paragraph ends with a space: the row is what makes the line.
      if (cells > 0) line += ' ';
      else {
        lines.push(...line.replace(/ \| $/, '').split('\n'));
        line = '';
      }
    }
  }
  return lines;
}

/** Which of a workbook's cell styles show a number as a date. */
function dateStyles(xml: string | null): Set<number> {
  const custom = new Set<number>();
  const dates = new Set<number>();
  let inCells = false;
  let index = 0;
  for (const t of xml === null ? [] : tokens(xml)) {
    if (t.tag === 'numFmt') {
      // Without its colours and quoted words, a date format has a d, m or y left.
      const code = (attribute(t.raw, 'formatCode') ?? '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '');
      if (/[dy]/i.test(code)) custom.add(Number(attribute(t.raw, 'numFmtId')));
    } else if (t.tag === 'cellXfs') inCells = t.kind === 'open';
    else if (inCells && t.tag === 'xf' && t.kind !== 'close') {
      const id = Number(attribute(t.raw, 'numFmtId') ?? 0);
      if ((id >= 14 && id <= 17) || id === 22 || custom.has(id)) dates.add(index);
      index += 1;
    }
  }
  return dates;
}

// shortcut: old Mac workbooks count from 1904 instead; add it when someone has one.
/** Excel counts days from 30 December 1899. */
const excelDate = (n: number) =>
  new Date(Date.UTC(1899, 11, 30) + Math.floor(n) * 86_400_000).toISOString().slice(0, 10);

function sharedTexts(xml: string | null): string[] {
  const out: string[] = [];
  let now = '';
  let inText = false;
  for (const t of xml === null ? [] : tokens(xml)) {
    if (t.tag === null) now += inText ? t.raw : '';
    else if (t.tag === 't') inText = t.kind === 'open';
    else if (t.tag === 'si' && t.kind !== 'open') {
      out.push(now);
      now = '';
    }
  }
  return out;
}

/** An Excel file's sheets as rows of text. Formulas give the answer Excel last saved. */
export function readExcel(bytes: Buffer): { name: string; rows: string[][] }[] {
  const zip = openZip(bytes);
  const book = zip.text('xl/workbook.xml');
  if (book === null) throw invalid('This is not an Excel file (.xlsx)');
  const files = new Map<string, string>();
  for (const t of tokens(zip.text('xl/_rels/workbook.xml.rels') ?? '')) {
    if (t.tag !== 'Relationship') continue;
    const target = attribute(t.raw, 'Target') ?? '';
    files.set(
      attribute(t.raw, 'Id') ?? '',
      target.startsWith('/') ? target.slice(1) : `xl/${target}`,
    );
  }
  const shared = sharedTexts(zip.text('xl/sharedStrings.xml'));
  const dates = dateStyles(zip.text('xl/styles.xml'));
  const sheets: { name: string; rows: string[][] }[] = [];
  let total = 0;
  for (const s of tokens(book)) {
    if (s.tag !== 'sheet' || s.kind === 'close') continue;
    const xml = zip.text(files.get(/\s[\w.-]+:id\s*=\s*["']([^"']*)/.exec(s.raw)?.[1] ?? '') ?? '');
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = { column: 0, type: '', date: false, text: '' };
    let inValue = false;
    for (const t of xml === null ? [] : tokens(xml)) {
      if (t.tag === null) cell.text += inValue ? t.raw : '';
      else if (t.tag === 'v' || t.tag === 't') inValue = t.kind === 'open';
      else if (t.tag === 'c' && t.kind === 'open') {
        const named = columnIndex(attribute(t.raw, 'r') ?? '');
        cell = {
          column: named === -1 ? row.length : named,
          type: attribute(t.raw, 't') ?? 'n',
          date: dates.has(Number(attribute(t.raw, 's') ?? -1)),
          text: '',
        };
      } else if (t.tag === 'c' && t.kind === 'close' && cell.column < MAX_COLUMNS) {
        const n = Number(cell.text);
        while (row.length < cell.column) row.push('');
        row[cell.column] =
          cell.type === 's'
            ? (shared[n] ?? '')
            : cell.type === 'b'
              ? cell.text === '1'
                ? 'yes'
                : 'no'
              : cell.type === 'n' && cell.date && cell.text !== '' && n > 0 && n < 2_958_466
                ? excelDate(n)
                : cell.text;
      } else if (t.tag === 'row' && t.kind === 'close') {
        if (row.some((v) => v.trim() !== '')) rows.push(row);
        row = [];
        total += 1;
        if (total > MAX_ROWS) {
          throw invalid(`An Excel file can have at most ${MAX_ROWS.toLocaleString('en')} rows`);
        }
      }
    }
    sheets.push({ name: attribute(s.raw, 'name') ?? '', rows });
  }
  return sheets;
}

/** Gets the text of each page of a PDF, or says what is in the way. */
export type PdfReader = (
  bytes: Buffer,
) => Promise<{ problem: 'damaged' | 'locked' } | { pages: number; text: string[] }>;

/**
 * Runs in the Mac's own script runner, a separate program, so a trick PDF is never opened
 * inside SAM. PDFKit only reads the words: it runs no script and loads nothing.
 */
const PDF_SCRIPT = `ObjC.import('PDFKit');
function read(argv) {
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));
  if (doc.isNil()) return JSON.stringify({ problem: 'damaged' });
  if (doc.isLocked) return JSON.stringify({ problem: 'locked' });
  const pages = Number(doc.pageCount);
  const text = [];
  for (let i = 0; i < Math.min(pages, Number(argv[1])); i++) {
    const words = doc.pageAtIndex(i).string;
    text.push(words.isNil() ? '' : words.js);
  }
  return JSON.stringify({ pages, text });
}`;

export interface MacScriptOptions {
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  program?: string;
}

/** macOS may print notes of its own around the answer, on the same line too: this marks it. */
const MARKED = `
function run(argv) { return '<answer>' + read(argv) + '</answer>'; }`;

/**
 * Runs one of the scripts here (its `read` gives JSON) on a file, in the Mac's own script
 * runner. `folder` is one of SAM's own, so macOS asks nothing; the file in it is gone again
 * afterwards.
 */
export function runMacScript<T>(
  folder: string,
  bytes: Buffer,
  job: { script: string; notMac: string; failed: string },
  options: MacScriptOptions = {},
): Promise<T> {
  if ((options.platform ?? process.platform) !== 'darwin') throw invalid(job.notMac);
  const own = mkdtempSync(join(folder, 'read-'));
  const file = join(own, 'file');
  writeFileSync(file, bytes);
  return new Promise((resolve, reject) => {
    execFile(
      options.program ?? '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', job.script + MARKED, file, String(MAX_DOCUMENT_PAGES)],
      { timeout: options.timeoutMs ?? 20_000, maxBuffer: 8 * 1024 * 1024, killSignal: 'SIGKILL' },
      (error, stdout) => {
        rmSync(own, { recursive: true, force: true });
        const fail = (cause: unknown) => {
          reject(new SamError('VALIDATION', job.failed, { cause }));
        };
        if (error !== null) {
          fail(error);
          return;
        }
        try {
          resolve(JSON.parse(/<answer>(.*)<\/answer>/s.exec(stdout)?.[1] ?? '') as T);
        } catch (cause) {
          fail(cause);
        }
      },
    );
  });
}

/** Reads PDFs with the Mac's PDFKit. `folder` is one of SAM's own, so macOS asks nothing. */
export function macPdfReader(folder: string, options: MacScriptOptions = {}): PdfReader {
  return (bytes) =>
    runMacScript(
      folder,
      bytes,
      {
        script: PDF_SCRIPT,
        notMac: 'PDF files can only be read in SAM on a Mac. Save it as a Word or text file.',
        failed: 'This PDF took too long to read, or is damaged. Save it as a Word or text file.',
      },
      options,
    );
}

/** A PDF's lines. A scan (pictures of pages) has no words in it, and says so. */
export async function readPdf(bytes: Buffer, read: PdfReader): Promise<string[]> {
  if (bytes.indexOf('%PDF-') === -1) throw invalid('This is not a PDF file');
  const got = await read(bytes);
  if ('problem' in got) {
    throw invalid(
      got.problem === 'locked'
        ? 'This PDF is locked with a password. Save it without one.'
        : 'This PDF is damaged and can’t be read',
    );
  }
  if (got.pages > MAX_DOCUMENT_PAGES) {
    throw invalid(`A PDF can have at most ${String(MAX_DOCUMENT_PAGES)} pages. Split it up first.`);
  }
  if (got.text.every((t) => t.trim() === '')) {
    throw invalid(
      'This PDF is a scan: pictures of pages, with no words SAM can read. Use the original document, or a copy with the text in it.',
    );
  }
  return got.text.flatMap((t) => t.split(/\r?\n/));
}
