import { z } from 'zod';
import { getCompany, type Company } from '../crm/companies.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { isSamError, SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import {
  askRobots,
  bareHost,
  openPolitely,
  siteAddress,
  type SiteCheckDeps,
} from '../marketing/siteCheck.js';
import { formatDate } from '../revenue/documents.js';
import { htmlToText } from '../workflows/pageText.js';
import { registerId, saveRegistered } from './facts.js';
import { COMPANY_AGENT, withoutPeople } from './ownSite.js';
import { hasHouseKey, latestFilings, REGISTER_NAMES, registeredAs } from './registers.js';

/**
 * Reasons to get in touch, for companies a person chose to watch: something changed in the open
 * register or on a page they named, or people SAM knows from there looked at the business's own
 * website. Looked at once a day at most, one company after the other. Each is an event
 * (`company.signal`), so it shows on the company, tells the team and can start automations.
 */
const DAY_MS = 86_400_000;
const MOST_FAILURES = 5;
const PER_RUN = 5;
const MOST_LINES = 1500;
const MOST_SHOWN = 5;

export interface CompanyWatch {
  register: boolean;
  pageUrl: string | null;
  visits: boolean;
  checkedAt: string | null;
  /** What went wrong the last time, or why SAM stopped. */
  problem: string | null;
  stoppedAt: string | null;
}
export interface CompanySignal {
  id: string;
  kind: 'register' | 'page' | 'visit';
  says: string;
  /** Sentences that are new on the page. */
  lines: string[];
  source: string;
  url: string | null;
  at: string;
}

interface Row {
  company_id: string;
  register: number;
  page_url: string | null;
  visits: number;
  register_seen: string | null;
  page_seen: string | null;
  visits_since: string;
  checked_at: string | null;
  next_at: string;
  failures: number;
  problem: string | null;
  stopped_at: string | null;
}
const rowOf = (ctx: Ctx, companyId: string) =>
  ctx.db.prepare('SELECT * FROM company_watches WHERE company_id = ?').get(companyId) as
    Row | undefined;

/** How a company is watched (null when it is not), and what was noticed, newest first. */
export function companyWatch(
  ctx: Ctx,
  companyId: string,
): { watch: CompanyWatch | null; signals: CompanySignal[]; inRegister: boolean } {
  getCompany(ctx, companyId);
  const r = rowOf(ctx, companyId);
  const events = ctx.db
    .prepare(
      `SELECT id, occurred_at, properties FROM events WHERE type = 'company.signal' AND company_id = ?
         AND json_extract(properties, '$.says') IS NOT NULL
       ORDER BY occurred_at DESC, id DESC LIMIT 30`,
    )
    .all(companyId) as { id: string; occurred_at: string; properties: string }[];
  return {
    watch:
      r === undefined
        ? null
        : {
            register: r.register === 1,
            pageUrl: r.page_url,
            visits: r.visits === 1,
            checkedAt: r.checked_at,
            problem: r.problem,
            stoppedAt: r.stopped_at,
          },
    signals: events.map((e) => ({
      id: e.id,
      at: e.occurred_at,
      ...(JSON.parse(e.properties) as Omit<CompanySignal, 'id' | 'at'>),
    })),
    inRegister: watchedRegister(ctx, companyId) !== null,
  };
}

/** Where a company is looked up again: Companies House says more, GLEIF needs no key. */
function watchedRegister(ctx: Ctx, companyId: string) {
  for (const source of ['companies_house', 'gleif'] as const) {
    if (source === 'companies_house' && !hasHouseKey(ctx)) continue;
    const id = registerId(ctx, companyId, source);
    if (id !== null) return { source, id };
  }
  return null;
}

const watchSchema = z
  .object({
    id: z.string().min(1),
    register: z.boolean(),
    page: z.string().trim().max(500).default(''),
    visits: z.boolean(),
  })
  .strict();

/** Starts watching a company, changes what is watched, starts again after a stop, or ends it. */
export function watchCompany(ctx: Ctx, input: unknown) {
  const v = parseInput(watchSchema, input, 'watch');
  const company = getCompany(ctx, v.id);
  const page = v.page === '' ? null : siteAddress(v.page).href;
  if (!v.register && !v.visits && page === null) {
    ctx.db.prepare('DELETE FROM company_watches WHERE company_id = ?').run(company.id);
    return companyWatch(ctx, company.id);
  }
  if (v.register && watchedRegister(ctx, company.id) === null) {
    throw new SamError(
      'VALIDATION',
      'Look the company up in a register first, so SAM knows which entry to watch',
    );
  }
  const before = rowOf(ctx, company.id);
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO company_watches (company_id, register, page_url, visits, visits_since, next_at)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (company_id) DO UPDATE SET
         register = excluded.register, page_url = excluded.page_url, visits = excluded.visits,
         page_seen = CASE WHEN page_url IS excluded.page_url THEN page_seen END,
         visits_since = CASE WHEN visits = 1 THEN visits_since ELSE excluded.visits_since END,
         next_at = CASE WHEN checked_at IS NULL THEN excluded.next_at
           ELSE max(excluded.next_at, ?) END,
         failures = 0, problem = NULL, stopped_at = NULL`,
    )
    .run(
      company.id,
      Number(v.register),
      page,
      Number(v.visits),
      at,
      at,
      // Changing the choice is no way around "once a day".
      before?.checked_at == null ? at : dayAfter(before.checked_at),
    );
  return companyWatch(ctx, company.id);
}
const dayAfter = (iso: string) => new Date(Date.parse(iso) + DAY_MS).toISOString();

type Signal = Omit<CompanySignal, 'id' | 'at' | 'lines'> & { lines?: string[] };

/** The person an automation runs with: whoever is named, or whoever was last heard from there. */
function personThere(ctx: Ctx, companyId: string): string | null {
  return (
    (ctx.db
      .prepare(
        `SELECT c.id FROM contacts c WHERE c.company_id = ? AND c.archived_at IS NULL
         ORDER BY (SELECT max(e.occurred_at) FROM events e WHERE e.contact_id = c.id) DESC, c.id LIMIT 1`,
      )
      .pluck()
      .get(companyId) as string | undefined) ?? null
  );
}

function tell(ctx: Ctx, company: Company, s: Signal, contactId: string | null): void {
  recordEvent(ctx, {
    type: 'company.signal',
    companyId: company.id,
    ...(contactId === null ? {} : { contactId }),
    source: 'system',
    properties: { company: company.name, ...s, lines: s.lines ?? [] },
  });
}

interface Seen {
  source: string;
  name: string;
  address: string | null;
  status: string;
  filings: string[];
}

async function registerSignals(ctx: Ctx, company: Company, r: Row, deps: SiteCheckDeps) {
  const at = watchedRegister(ctx, company.id);
  if (at === null) {
    throw new SamError('CONFLICT', 'SAM no longer knows which entry in the register to watch');
  }
  const now = await registeredAs(ctx, at.source, at.id, deps);
  if (now === null) throw new SamError('CONFLICT', 'The register has no entry for it any more');
  const filed = at.source === 'companies_house' ? await latestFilings(ctx, at.id, deps) : [];
  const seen: Seen = {
    source: at.source,
    name: now.name,
    address: [now.address, now.postcode].filter((x) => x !== null).join(', ') || null,
    status: now.status,
    filings: filed.map((f) => f.id),
  };
  const before = r.register_seen === null ? null : (JSON.parse(r.register_seen) as Seen);
  const found: Signal[] = [];
  // The first look, and the first in another register, only writes down how things are.
  if (before?.source === at.source) {
    const base = { kind: 'register' as const, source: REGISTER_NAMES[at.source], url: now.url };
    if (before.name !== now.name) {
      found.push({ ...base, says: `Its name is now “${now.name}”. It was “${before.name}”.` });
    }
    if (before.address !== seen.address) {
      found.push({
        ...base,
        says: `Its address is now ${seen.address ?? 'not given'}. It was ${before.address ?? 'not given'}.`,
      });
    }
    if (before.status !== now.status) {
      found.push({
        ...base,
        says: `The register now says “${now.status}”. It said “${before.status}”.`,
      });
    }
    // Newest first, so everything above the first one known is new.
    const known = filed.findIndex((f) => before.filings.includes(f.id));
    for (const f of known < 0 ? filed : filed.slice(0, known)) {
      found.push({
        ...base,
        url: f.url,
        says: `It sent in ${f.what}${f.on === null ? '' : ` (${formatDate(f.on)})`}.`,
      });
    }
  }
  return {
    found,
    save: () => {
      saveRegistered(ctx, company.id, now);
      ctx.db
        .prepare('UPDATE company_watches SET register_seen = ? WHERE company_id = ?')
        .run(JSON.stringify(seen), company.id);
    },
  };
}

/** The sentences of a page worth comparing: a word or two is a button or a date. */
export function pageLines(html: string): string[] {
  const lines = withoutPeople(htmlToText(html))
    .split(/\n|(?<=[.!?])\s+/)
    .map((l) => l.replace(/\s+/g, ' ').trim().slice(0, 300))
    .filter((l) => l.split(' ').length >= 3);
  return [...new Set(lines)].slice(0, MOST_LINES);
}

async function pageSignals(ctx: Ctx, company: Company, r: Row, deps: SiteCheckDeps) {
  const start = new URL(r.page_url ?? '');
  const { allowed } = await askRobots(start, deps, COMPANY_AGENT);
  const same = (u: URL) => bareHost(u) === bareHost(start);
  const page = await openPolitely(
    start,
    1024 * 1024,
    deps,
    (u) => same(u) && allowed(u),
    COMPANY_AGENT,
  );
  if (page?.status !== 200 || !/html/i.test(page.type)) {
    throw new SamError('CONFLICT', `${start.hostname} did not show the page`);
  }
  const lines = pageLines(page.body);
  const before = r.page_seen === null ? null : (JSON.parse(r.page_seen) as string[]);
  const fresh = before === null ? [] : lines.filter((l) => !before.includes(l));
  const gone = before === null ? [] : before.filter((l) => !lines.includes(l));
  const found: Signal[] = [];
  if (fresh.length + gone.length > 0) {
    const more = fresh.length - MOST_SHOWN;
    found.push({
      kind: 'page',
      says:
        fresh.length === 0
          ? 'Something was taken off the page you named.'
          : `The page you named has something new${more > 0 ? `, and ${String(more)} more sentences` : ''}.`,
      lines: fresh.slice(0, MOST_SHOWN),
      source: start.hostname,
      url: start.href,
    });
  }
  return {
    found,
    save: () => {
      ctx.db
        .prepare('UPDATE company_watches SET page_seen = ? WHERE company_id = ?')
        .run(JSON.stringify(lines), company.id);
    },
  };
}

/** People from there who agreed to be counted on the business's own website, and are known. */
function visitSignal(ctx: Ctx, company: Company, since: string): void {
  const rows = ctx.db
    .prepare(
      `SELECT e.contact_id AS id FROM events e JOIN contacts c ON c.id = e.contact_id
       WHERE e.type = 'page.viewed' AND e.source = 'tracking' AND c.company_id = ? AND e.recorded_at > ?
       ORDER BY e.occurred_at DESC`,
    )
    .pluck()
    .all(company.id, since) as string[];
  const [latest] = rows;
  if (latest === undefined) return;
  const people = new Set(rows).size;
  tell(
    ctx,
    company,
    {
      kind: 'visit',
      says: `${people === 1 ? 'Someone you know' : `${String(people)} people you know`} from there looked at ${
        rows.length === 1 ? 'a page' : `${String(rows.length)} pages`
      } of your website.`,
      source: 'Your own website',
      url: null,
    },
    latest,
  );
}

async function checkOne(ctx: Ctx, r: Row, deps: SiteCheckDeps): Promise<void> {
  const company = getCompany(ctx, r.company_id);
  const at = timestamp(ctx);
  // Counted before anything is asked, so a crash can't make it ask again and again.
  ctx.db
    .prepare(
      'UPDATE company_watches SET checked_at = ?, next_at = ?, visits_since = ? WHERE company_id = ?',
    )
    .run(at, dayAfter(at), at, r.company_id);
  if (r.visits === 1) visitSignal(ctx, company, r.visits_since);
  const problems: string[] = [];
  for (const [on, look] of [
    [r.register === 1, registerSignals],
    [r.page_url !== null, pageSignals],
  ] as const) {
    if (!on) continue;
    try {
      const { found, save } = await look(ctx, company, r, deps);
      // Changed or switched off while SAM was looking: what it saw no longer counts.
      const now = rowOf(ctx, r.company_id);
      if (now?.checked_at !== at || (look === pageSignals && now.page_url !== r.page_url)) return;
      ctx.db.transaction(() => {
        for (const s of found) tell(ctx, company, s, personThere(ctx, company.id));
        save();
      })();
    } catch (error) {
      problems.push(isSamError(error) ? error.message : 'It could not be reached');
    }
  }
  const failures = problems.length === 0 ? 0 : r.failures + 1;
  const stop = failures >= MOST_FAILURES;
  ctx.db
    .prepare(
      'UPDATE company_watches SET failures = ?, problem = ?, stopped_at = ? WHERE company_id = ?',
    )
    .run(failures, problems.join('. ') || null, stop ? at : null, r.company_id);
  if (stop) {
    recordEvent(ctx, {
      type: 'company.watch_stopped',
      companyId: company.id,
      source: 'system',
      properties: { company: company.name, reason: problems.join('. ') },
    });
  }
}

/** Whether any watched company is due for its daily look. */
export const hasWatchDue = (ctx: Ctx): boolean => dueWatches(ctx, 1).length > 0;

const dueWatches = (ctx: Ctx, most: number) =>
  ctx.db
    .prepare(
      `SELECT w.* FROM company_watches w JOIN companies c ON c.id = w.company_id
       WHERE w.stopped_at IS NULL AND c.archived_at IS NULL AND w.next_at <= ?
       ORDER BY w.next_at LIMIT ?`,
    )
    .all(timestamp(ctx), most) as Row[];

/** Looks at a few of the companies that are due, one after the other. */
export async function checkWatchedCompanies(ctx: Ctx, deps: SiteCheckDeps = {}): Promise<number> {
  const due = dueWatches(ctx, PER_RUN);
  for (const r of due) await checkOne(ctx, r, deps);
  return due.length;
}
