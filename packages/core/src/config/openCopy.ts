import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TALKS, type Said } from '../ai/talks.js';
import { escapeHtml } from '../channels/templates.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { readRecordFile, safeFileName } from '../crm/files.js';
import { personName } from '../crm/personName.js';
import { isSamError, SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { creditNoteLabel } from '../revenue/creditNotes.js';
import { creditNotePdf, invoicePdf, quotePdf, type DocumentFile } from '../revenue/documentPdf.js';
import { businessDate, formatDate } from '../revenue/documents.js';
import { invoiceLabel } from '../revenue/invoices.js';
import { formatMoney } from '../revenue/money.js';
import { quoteLabel } from '../revenue/quotes.js';
import { contractLabel, writtenContractPdf } from '../service/writtenContracts.js';
import { getSettings } from '../settings/settings.js';
import { audit } from '../team/audit.js';
import { readMeta, writeMeta } from '../util/meta.js';
import { checkFolder, recordTables } from './dataExport.js';
import type { Workspace } from './workspace.js';

/**
 * A copy of the business that opens in any browser, without SAM: web pages to look through,
 * every invoice and quote as a PDF, the tables for a spreadsheet, and the files. SAM offers it
 * once a year and opens what it wrote to see that nothing is missing. It is not encrypted.
 */
const KEY = 'open_copy';
const ASKED = 'open_copy_asked';
const YEAR_MS = 365 * 86_400_000;
/** The page to start with. It sorts to the top of the folder. */
const FIRST = '1 Open this first.html';

export interface OpenCopy {
  at: string;
  into: string;
  papers: number;
  pages: number;
  files: number;
  /** What SAM found when it opened the copy; empty when all is well. */
  problems: string[];
}
export const openCopyState = (ctx: Ctx): { last: OpenCopy | null; due: boolean } => {
  const last = readMeta(ctx, KEY) as OpenCopy | null;
  return { last, due: isDue(ctx, last) };
};

/** A year after the last good one; the first one a year after the business's first record. */
function isDue(ctx: Ctx, last: OpenCopy | null): boolean {
  const from =
    last !== null && last.problems.length === 0
      ? last.at
      : (ctx.db.prepare('SELECT min(created_at) FROM contacts').pluck().get() as string | null);
  return from !== null && Date.parse(from) + YEAR_MS <= ctx.now().getTime();
}

/** Once a year the owner hears about it. Returns whether that was now. */
export function offerOpenCopy(ctx: Ctx): boolean {
  const asked = readMeta(ctx, ASKED) as string | null;
  if (!openCopyState(ctx).due) return false;
  if (asked !== null && Date.parse(asked) + YEAR_MS > ctx.now().getTime()) return false;
  writeMeta(ctx, ASKED, timestamp(ctx));
  recordEvent(ctx, {
    type: 'open_copy.due',
    anonymousId: 'sam',
    source: 'system',
    properties: {},
  });
  return true;
}

// ---------------------------------------------------------------- The pages

const STYLE =
  'body{font:17px/1.5 system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem;color:#1d1d1f}' +
  'a{color:inherit}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:.4rem;border-bottom:1px solid #ddd;vertical-align:top;overflow-wrap:anywhere}' +
  'input{font:inherit;width:100%;box-sizing:border-box;padding:.6rem;border:1px solid #888;border-radius:8px;margin:.5rem 0 1rem}' +
  '.m{color:#666;font-size:.9rem}.say{white-space:pre-wrap;border-left:3px solid #ddd;padding-left:.8rem;margin:.8rem 0}li{margin:.5rem 0}';
/** Hides the rows that don't hold what was typed. Without it, Ctrl+F still finds everything. */
const FIND =
  "<script>const f=document.querySelector('input');f.oninput=()=>{const w=f.value.toLowerCase().split(/\\s+/);for(const r of document.querySelectorAll('tbody tr'))r.hidden=!w.every(x=>r.textContent.toLowerCase().includes(x))}</script>";

const page = (title: string, inner: string, up = '') =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body>${up === '' ? '' : `<p><a href="${up}${encodeURIComponent(FIRST)}">Back to the start</a></p>`}<h1>${escapeHtml(title)}</h1>${inner}</body></html>`;
const link = (path: string, text: string) =>
  `<a href="${path.split('/').map(encodeURIComponent).join('/')}">${escapeHtml(text)}</a>`;
const table = (head: string[], rows: string[][]) =>
  `<table><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
const searched = (title: string, head: string[], rows: string[][]) =>
  page(
    title,
    `<label>Find a name, number, date or amount<input type="search" autofocus></label>${table(head, rows)}${FIND}`,
    './',
  );

interface Paper {
  kind: 'Invoice' | 'Quote' | 'Credit note' | 'Contract';
  id: string;
  label: string;
  day: string;
  contactId: string | null;
  who: string;
  amount: string;
  status: string;
}

const WHO = (t: string) =>
  `coalesce((SELECT trim(coalesce(first_name, '') || ' ' || coalesce(last_name, '')) FROM contacts WHERE id = ${t}.contact_id AND coalesce(first_name, last_name) IS NOT NULL),
    (SELECT email FROM contacts WHERE id = ${t}.contact_id), (SELECT name FROM companies WHERE id = ${t}.company_id), '')`;

/** Every paper that went out, newest first. */
function papers(ctx: Ctx): Paper[] {
  const day = (iso: string) => businessDate(ctx, new Date(iso));
  const rows = <T>(sql: string) => ctx.db.prepare(sql).all() as T[];
  interface Row { id: string; number: number; status: string; at: string; contactId: string | null; who: string; cents: number; currency: string } // prettier-ignore
  const money = (r: Row) => formatMoney(r.cents, r.currency);
  const say = (s: string) => ({ void: 'cancelled', open: 'not paid yet' })[s] ?? s;
  return [
    ...rows<Row>(
      `SELECT i.id, i.number, i.status, coalesce(i.issue_date, i.created_at) AS at, i.contact_id AS contactId, ${WHO('i')} AS who,
         i.total_cents AS cents, i.currency FROM invoices i WHERE i.status <> 'draft'`,
    ).map((r): Paper => ({ ...r, kind: 'Invoice', label: invoiceLabel(r), day: r.at.length === 10 ? r.at : day(r.at), amount: money(r), status: say(r.status) })), // prettier-ignore
    ...rows<Row>(
      `SELECT q.id, q.number, q.status, coalesce(q.sent_at, q.created_at) AS at, q.contact_id AS contactId, ${WHO('q')} AS who,
         q.total_cents AS cents, q.currency FROM quotes q WHERE q.status <> 'draft'`,
    ).map((r): Paper => ({ ...r, kind: 'Quote', label: quoteLabel(r), day: day(r.at), amount: money(r), status: r.status })), // prettier-ignore
    ...rows<Row>(
      `SELECT n.id, n.number, '' AS status, n.created_at AS at, i.contact_id AS contactId, ${WHO('i')} AS who,
         n.total_cents AS cents, i.currency FROM credit_notes n JOIN invoices i ON i.id = n.invoice_id`,
    ).map((r): Paper => ({ ...r, kind: 'Credit note', label: creditNoteLabel(r), day: day(r.at), amount: money(r), status: '' })), // prettier-ignore
    ...rows<Row & { title: string }>(
      `SELECT w.id, w.number, w.status, w.created_at AS at, w.contact_id AS contactId, ${WHO('w')} AS who, w.title
       FROM written_contracts w WHERE w.status <> 'draft'`,
    ).map((r): Paper => ({ ...r, kind: 'Contract', label: contractLabel(r), day: day(r.at), amount: r.title, status: r.status })), // prettier-ignore
  ].sort((a, b) => b.day.localeCompare(a.day) || b.label.localeCompare(a.label));
}
const MAKE: Record<Paper['kind'], (ctx: Ctx, id: string) => DocumentFile> = {
  Invoice: invoicePdf,
  Quote: quotePdf,
  'Credit note': creditNotePdf,
  Contract: writtenContractPdf,
};

interface Person {
  id: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  phone: string | null;
  company: string | null;
  place: string;
}

/** Writes the copy into a new folder inside `folder`, then opens it to check. */
export async function makeOpenCopy(
  ctx: Ctx,
  workspace: Workspace,
  folder: string,
): Promise<OpenCopy> {
  await checkFolder(folder, workspace);
  const at = timestamp(ctx);
  const into = join(folder, `Copy of our business ${at.slice(0, 16).replace('T', ' ').replace(':', '-')}`);
  const half = `${into}.partial`;
  try {
    await rm(half, { recursive: true, force: true });
    const counts = await write(ctx, workspace, half, at);
    const problems = await checkOpenCopy(half);
    await rename(half, into);
    const done: OpenCopy = { at, into, ...counts, problems: [...counts.problems, ...problems] };
    writeMeta(ctx, KEY, done);
    audit(ctx, {
      action: 'open_copy.made',
      summary: `Made a copy of the business that opens without SAM, in ${into}`,
    });
    return done;
  } catch (error) {
    await rm(half, { recursive: true, force: true }).catch(() => undefined);
    if (isSamError(error)) throw error;
    throw new SamError(
      'CONFLICT',
      'SAM could not write the copy. Is there room on the drive, and is it still plugged in?',
      { cause: error },
    );
  }
} // prettier-ignore

async function write(ctx: Ctx, workspace: Workspace, root: string, at: string) {
  const put = (name: string, data: string | Buffer) => writeFile(join(root, name), data);
  for (const d of ['papers', 'customers', 'tables', 'files']) {
    await mkdir(join(root, d), { recursive: true });
  }
  const business = getSettings(ctx)?.businessName ?? 'Our business';
  const day = (iso: string) => formatDate(businessDate(ctx, new Date(iso)));
  const problems: string[] = [];

  const all = papers(ctx);
  const paperOf = new Map<string, string>();
  for (const p of all) {
    const name = `papers/${p.label}.pdf`;
    try {
      // Each one is a file operation too, so other work gets its turn in between.
      await put(name, MAKE[p.kind](ctx, p.id).bytes);
      paperOf.set(p.id, name);
    } catch (error) {
      problems.push(`${p.label} could not be written: ${isSamError(error) ? error.message : 'something went wrong'}`);
    }
  } // prettier-ignore
  const paperLink = (p: Paper, up = '') => {
    const name = paperOf.get(p.id);
    return name === undefined
      ? escapeHtml(p.label)
      : link(name, p.label).replace('href="', `href="${up}`);
  };

  const files = ctx.db
    .prepare(
      `SELECT f.id, f.name, coalesce(f.contact_id, (SELECT contact_id FROM tickets WHERE id = f.ticket_id),
         (SELECT contact_id FROM deals WHERE id = f.deal_id)) AS contactId FROM files f ORDER BY f.created_at, f.id`,
    )
    .all() as { id: string; name: string; contactId: string | null }[];
  const fileOf = new Map<string, string>();
  for (const [i, f] of files.entries()) {
    const name = `files/${String(i + 1)} ${safeFileName(f.name)}`;
    try {
      await put(name, readRecordFile(ctx, workspace, f.id).bytes);
      fileOf.set(f.id, name);
    } catch {
      problems.push(`The file “${f.name}” is missing in SAM too`);
    }
  }

  const people = ctx.db
    .prepare(
      `SELECT c.id, c.first_name AS firstName, c.last_name AS lastName, c.email, c.phone,
         (SELECT name FROM companies WHERE id = c.company_id) AS company,
         trim(coalesce(c.postcode, '') || ' ' || coalesce(c.region, '') || ' ' || coalesce(c.country, '')) AS place
       FROM contacts c ORDER BY lower(coalesce(c.last_name, c.first_name, c.email, '')), c.id`,
    )
    .all() as Person[];
  const by = <T extends { contactId: string | null }>(list: T[]) => {
    const m = new Map<string, T[]>();
    for (const x of list) {
      if (x.contactId === null) continue;
      const had = m.get(x.contactId);
      if (had === undefined) m.set(x.contactId, [x]);
      else had.push(x);
    }
    return m;
  };
  const papersBy = by(all);
  const filesBy = by(files);
  const notes = ctx.db.prepare(
    'SELECT body AS text, created_at AS at FROM notes WHERE contact_id = ? ORDER BY created_at DESC',
  );
  const talks = TALKS.map((sql) => ctx.db.prepare(`SELECT * FROM (${sql}) WHERE contactId = ?`));
  const deals = ctx.db.prepare(
    `SELECT d.name, s.name AS stage, d.amount_cents AS cents, d.currency FROM deals d
     JOIN pipeline_stages s ON s.id = d.stage_id WHERE d.contact_id = ? ORDER BY d.created_at DESC`,
  );
  const rows: string[][] = [];
  for (const [i, c] of people.entries()) {
    const name = `customers/${String(i + 1)}.html`;
    const theirs = papersBy.get(c.id) ?? [];
    const own = filesBy.get(c.id) ?? [];
    const said = talks.flatMap((q) => q.all(c.id) as Said[]);
    const lines = [
      ...said.map((s) => ({ at: s.at, text: s.text, who: s.from === 'customer' ? personName(c) : s.from === 'ai' ? `${business} (AI)` : business })),
      ...(notes.all(c.id) as { text: string; at: string }[]).map((n) => ({ ...n, who: 'Our own note' })),
    ].sort((a, b) => b.at.localeCompare(a.at));
    const dealRows = deals.all(c.id) as { name: string; stage: string; cents: number | null; currency: string }[];
    await put(
      name,
      page(
        personName(c),
        table(['', ''], ([['Email', c.email], ['Phone', c.phone], ['Company', c.company], ['Place', c.place]] as [string, string | null][])
          .filter(([, v]) => v !== null && v !== '')
          .map(([k, v]) => [k, escapeHtml(v ?? '')])) +
          (theirs.length === 0 ? '' : `<h2>Invoices, quotes and contracts</h2>${table(['Paper', 'Date', 'Amount', 'State'], theirs.map((p) => [paperLink(p, '../'), escapeHtml(formatDate(p.day)), escapeHtml(p.amount), p.status]))}`) +
          (dealRows.length === 0 ? '' : `<h2>Deals</h2>${table(['Deal', 'Stage', 'Amount'], dealRows.map((d) => [escapeHtml(d.name), escapeHtml(d.stage), d.cents === null ? '' : escapeHtml(formatMoney(d.cents, d.currency))]))}`) +
          (own.length === 0 ? '' : `<h2>Files</h2><ul>${own.map((f) => `<li>${fileOf.has(f.id) ? link(fileOf.get(f.id) ?? '', f.name).replace('href="', 'href="../') : escapeHtml(f.name)}</li>`).join('')}</ul>`) +
          (lines.length === 0 ? '' : `<h2>Messages and notes</h2>${lines.map((l) => `<div class="say"><span class="m">${escapeHtml(l.who)}, ${escapeHtml(day(l.at))}</span>\n${escapeHtml(l.text)}</div>`).join('')}`),
        '../',
      ),
    );
    rows.push([link(name, personName(c)), escapeHtml(c.company ?? ''), escapeHtml(c.email ?? ''), escapeHtml(c.phone ?? '')]);
  } // prettier-ignore
  await put('customers.html', searched('Customers', ['Name', 'Company', 'Email', 'Phone'], rows));
  await put(
    'papers.html',
    searched(
      'Invoices, quotes and contracts',
      ['Paper', 'What', 'Date', 'Customer', 'Amount', 'State'],
      all.map((p) => [
        paperLink(p),
        p.kind,
        escapeHtml(formatDate(p.day)),
        escapeHtml(p.who),
        escapeHtml(p.amount),
        p.status,
      ]),
    ),
  );
  const tables = recordTables(ctx);
  for (const t of tables) await put(`tables/${t.file}`, `\ufeff${t.csv}`);
  await put(
    FIRST,
    page(
      business,
      `<p>This is a copy of our business records, made by SAM on ${escapeHtml(day(at))}. You don’t need SAM to read it: every page opens in a web browser.</p>` +
        `<ul><li>${link('papers.html', 'Invoices, quotes and contracts')} (${String(all.length)}). Type a name, number or date to find one, then press its number to open it.</li>` +
        `<li>${link('customers.html', 'Customers')} (${String(people.length)}), with their details, messages, notes, papers and files.</li></ul>` +
        `<h2>Tables for a spreadsheet</h2><ul>${tables.map((t) => `<li>${link(`tables/${t.file}`, t.label)}</li>`).join('')}</ul>` +
        `<p class="m">This copy is not locked: everyone who has this folder can read it, so keep it somewhere safe. It does not change any more. To put SAM itself back, use a SAM backup instead.</p>`,
    ),
  );
  return { papers: paperOf.size, pages: people.length + 3, files: fileOf.size, problems };
}

// ---------------------------------------------------------------- Does it open?

/** Follows every link of every page, and looks at how each PDF begins and ends. */
export async function checkOpenCopy(root: string): Promise<string[]> {
  const problems: string[] = [];
  const good = new Map<string, boolean>();
  const opens = async (path: string): Promise<boolean> => {
    const info = await stat(join(root, path)).catch(() => null);
    if (!info?.isFile()) return false;
    if (!path.endsWith('.pdf') || !path.startsWith('papers/')) return true;
    const f = await open(join(root, path));
    try {
      const ends = Buffer.alloc(32);
      await f.read(ends, 0, 5, 0);
      const begins = ends.toString('latin1', 0, 5) === '%PDF-';
      const { bytesRead } = await f.read(ends, 0, 32, Math.max(0, info.size - 32));
      return begins && ends.toString('latin1', 0, bytesRead).includes('%%EOF');
    } finally {
      await f.close();
    }
  };
  const pages = [
    ...[FIRST, 'papers.html', 'customers.html'],
    ...(await readdir(join(root, 'customers')).catch(() => [])).map((f) => `customers/${f}`),
  ];
  for (const p of pages) {
    const html = await readFile(join(root, p), 'utf8').catch(() => '');
    if (!html.endsWith('</html>')) {
      problems.push(`The page ${p} is not whole`);
      continue;
    }
    for (const [, href = ''] of html.matchAll(/<a href="([^"]+)"/g)) {
      const to = join(p, '..', decodeURIComponent(href));
      const ok = good.get(to) ?? (await opens(to));
      if (!ok && !good.has(to)) problems.push(`${to} does not open`);
      good.set(to, ok);
    }
  }
  return problems;
}
