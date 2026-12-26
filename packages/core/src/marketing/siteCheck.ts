import { timestamp, type Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import { publicFetch, type PublicFetchDeps } from '../security/publicFetch.js';
import { getSettings } from '../settings/settings.js';
import { readBytes } from '../workflows/webRequest.js';
import { pageFacts, type PageFacts } from './pageFacts.js';
import { robotsAllows } from './robotsAllows.js';
import { robotsRules } from './robotsRules.js';

/**
 * Looks through the business's own website the way a search engine does, and says in plain words
 * what to change. Polite on purpose: it names itself, does what robots.txt asks, opens one page
 * at a time with a pause, sends no cookies and stops when the website says it is busy.
 */
export const SITE_CHECK_AGENT = 'SAM-Site-Check';
export const MAX_SITE_PAGES = 30;
const PAUSE_MS = 1000;
const PAGE_TIMEOUT_MS = 10_000;
const MAX_TIME_MS = 3 * 60_000;
const MAX_PAGE_BYTES = 1024 * 1024;
/** What Google and others read of a robots.txt at most. */
const MAX_ROBOTS_BYTES = 500 * 1024;
const MAX_HOPS = 5;
const KEEP = 12;

/** Programs that look pages up to answer someone's question. Not the ones that only collect training text. */
const AI_READERS: [string, string][] = [
  ['OAI-SearchBot', 'ChatGPT search'],
  ['ChatGPT-User', 'ChatGPT, when someone asks it to open a page'],
  ['PerplexityBot', 'Perplexity'],
  ['Claude-SearchBot', 'Claude search'],
  ['Claude-User', 'Claude, when someone asks it to open a page'],
  ['Googlebot', 'Google, and its AI answers'],
  ['bingbot', 'Bing, and Copilot'],
];

export interface SiteFinding {
  ok: boolean;
  says: string;
  /** The pages it is about, at most ten. */
  pages: string[];
}
export interface SiteReport {
  address: string;
  /** Pages read. */
  pages: number;
  /** Why it stopped before the last page it knew of; null when it saw them all. */
  stopped: string | null;
  search: SiteFinding[];
  ai: SiteFinding[];
}
export interface SavedSiteCheck extends SiteReport {
  id: string;
  createdAt: string;
}
export interface SiteCheckDeps extends PublicFetchDeps {
  wait?: (ms: number) => Promise<void>;
}

export const bareHost = (u: URL) => u.host.replace(/^www\./, '');
const count = (n: number, one: string, many: string) => `${String(n)} ${n === 1 ? one : many}`;

export function siteAddress(typed: string): URL {
  const text = typed.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new SamError('VALIDATION', 'Type the address of your website, like example.com');
  }
  if (!/^https?:$/.test(url.protocol) || url.username !== '' || url.password !== '') {
    throw new SamError('VALIDATION', 'Type the address of your website, like example.com');
  }
  url.hash = '';
  return url;
}

export const pauseFor = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface Answer {
  status: number;
  url: URL;
  type: string;
  body: string;
  hidden: boolean;
}

/** One page, with its redirects; each new address is asked `may` first. */
export async function openPolitely(
  start: URL,
  max: number,
  deps: SiteCheckDeps,
  may: (url: URL) => boolean,
  agent = SITE_CHECK_AGENT,
): Promise<Answer | null> {
  let url = start;
  const signal = AbortSignal.timeout(PAGE_TIMEOUT_MS);
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const res = await publicFetch(
      url,
      { signal, headers: { 'User-Agent': `${agent}/1`, Accept: 'text/html,*/*;q=0.5' } },
      deps,
    );
    const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (next === null) {
      const type = res.headers.get('content-type') ?? '';
      const body = (await readBytes(res, max)).toString('utf8');
      const hidden = /\b(noindex|none)\b/i.test(res.headers.get('x-robots-tag') ?? '');
      return { status: res.status, url, type, body, hidden };
    }
    await res.body?.cancel();
    url = new URL(next, url);
    if (!may(url)) return null;
  }
  throw new SamError('CONFLICT', `${start.href} keeps sending visitors in a circle`);
}

/** What the website's robots.txt lets this program read. Throws when the website can't say. */
export async function askRobots(
  start: URL,
  deps: SiteCheckDeps,
  agent = SITE_CHECK_AGENT,
): Promise<{ robots: string | null; pause: number; allowed: (url: URL) => boolean }> {
  let robotsAt: Answer | null;
  try {
    robotsAt = await openPolitely(
      new URL('/robots.txt', start),
      MAX_ROBOTS_BYTES,
      deps,
      () => true,
      agent,
    );
  } catch (error) {
    if (error instanceof SamError) throw error;
    throw new SamError('CONFLICT', `${start.hostname} could not be reached`, { cause: error });
  }
  // A website that can't say what it allows is left alone, as search engines do.
  if (robotsAt === null || robotsAt.status >= 500 || robotsAt.status === 429) {
    throw new SamError(
      'CONFLICT',
      'The website could not say what may be read (its robots.txt had an error). Try again later.',
    );
  }
  const robots = robotsAt.status === 200 ? robotsAt.body : null;
  const { rules, delay } = robotsRules(robots ?? '', agent);
  const allowed = (url: URL) => robotsAllows(rules, `${url.pathname}${url.search}`);
  if (!allowed(start)) {
    throw new SamError(
      'CONFLICT',
      'The website’s robots.txt asks programs like this one not to read it. Whoever looks after the website can allow it.',
    );
  }
  return { robots, pause: Math.max(PAUSE_MS, (delay ?? 0) * 1000), allowed };
}

interface Seen extends PageFacts {
  url: string;
}
interface Crawl {
  home: URL;
  pages: Seen[];
  broken: { url: string; from: string }[];
  blocked: string[];
  robots: string | null;
  sitemap: boolean;
  stopped: string | null;
}

async function crawl(ctx: Ctx, start: URL, deps: SiteCheckDeps): Promise<Crawl> {
  const wait = deps.wait ?? pauseFor;
  const began = ctx.now().getTime();
  const plain = (url: URL) => `${url.origin}${url.pathname}`;

  // Where the address really leads (http to https, www or not) decides which robots.txt counts.
  const same = (url: URL) => bareHost(url) === bareHost(start);
  const { robots, pause, allowed } = await askRobots(start, deps);

  const out: Crawl = {
    home: start,
    pages: [],
    broken: [],
    blocked: [],
    robots,
    sitemap: false,
    stopped: null,
  };
  const queue: { url: URL; from: string }[] = [{ url: start, from: '' }];
  const known = new Set([plain(start)]);
  const add = (address: string, base: URL) => {
    let url: URL;
    try {
      url = new URL(address, base);
    } catch {
      return;
    }
    url.hash = '';
    // shortcut: addresses with a "?" are skipped (calendars and filters never end), read them
    // when a website turns out to have its pages only there.
    if (!/^https?:$/.test(url.protocol) || !same(url) || url.search !== '') return;
    if (/\.(?!html?$|php$|aspx?$)[a-z0-9]{2,5}$/i.test(url.pathname) || known.has(plain(url)))
      return;
    if (known.size >= 2000) return;
    known.add(plain(url));
    if (allowed(url)) queue.push({ url, from: base.href });
    else out.blocked.push(url.href);
  };

  await wait(pause);
  const listed = /^\s*sitemap\s*:\s*(\S+)/im.exec(robots ?? '')?.[1];
  let at = new URL('/sitemap.xml', start);
  try {
    at = new URL(listed ?? at, start);
  } catch {
    // Written wrongly in robots.txt: the usual place is tried.
  }
  let map: Answer | null = null;
  if (same(at) && allowed(at)) {
    map = await openPolitely(at, MAX_PAGE_BYTES, deps, (u) => same(u) && allowed(u)).catch(
      () => null,
    );
  }
  out.sitemap = map?.status === 200 && /<(urlset|sitemapindex)\b/i.test(map.body);

  while (queue.length > 0) {
    if (out.pages.length + out.broken.length >= MAX_SITE_PAGES) {
      out.stopped = `Only the first ${String(MAX_SITE_PAGES)} pages were looked at.`;
      break;
    }
    if (ctx.now().getTime() - began > MAX_TIME_MS) {
      out.stopped = 'It stopped after three minutes. The rest was not looked at.';
      break;
    }
    const next = queue.shift();
    if (next === undefined) break;
    await wait(pause);
    let page: Answer | null;
    try {
      page = await openPolitely(next.url, MAX_PAGE_BYTES, deps, (u) => same(u) && allowed(u));
    } catch (error) {
      if (next.from === '') {
        if (error instanceof SamError) throw error;
        throw new SamError('CONFLICT', `${start.hostname} could not be reached`, { cause: error });
      }
      out.broken.push({ url: next.url.href, from: next.from });
      continue;
    }
    if (page === null) {
      if (next.from !== '') continue;
      throw new SamError(
        'CONFLICT',
        'That address sends visitors to another website, or to a page programs may not read. Type the address people end up at.',
      );
    }
    if (page.status === 429 || page.status === 503) {
      out.stopped = 'The website said it was busy, so the check stopped there.';
      break;
    }
    if (page.status >= 400) {
      if (next.from === '') {
        throw new SamError(
          'CONFLICT',
          `${start.hostname} answered with an error (${String(page.status)})`,
        );
      }
      out.broken.push({ url: next.url.href, from: next.from });
      continue;
    }
    if (next.from === '') out.home = page.url;
    if (page.url.href !== next.url.href) {
      if (known.has(plain(page.url)) && next.from !== '') continue;
      known.add(plain(page.url));
    }
    if (!/html/i.test(page.type)) continue;
    const facts = pageFacts(page.body);
    out.pages.push({ ...facts, hidden: facts.hidden || page.hidden, url: page.url.href });
    for (const link of facts.links) add(link, page.url);
    // The website's own list comes after what the home page shows first.
    if (next.from === '' && out.sitemap) {
      const places = [...(map?.body ?? '').matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)];
      for (const [, place] of places.slice(0, 500)) add((place ?? '').replaceAll('&amp;', '&'), at);
    }
  }
  return out;
}

/** Turns what was seen into plain findings. */
function judge(c: Crawl, business: string): SiteReport {
  const search: SiteFinding[] = [];
  const ai: SiteFinding[] = [];
  const add = (to: SiteFinding[], bad: string[], good: string, fix: (n: number) => string) => {
    to.push({
      ok: bad.length === 0,
      says: bad.length === 0 ? good : fix(bad.length),
      pages: bad.slice(0, 10),
    });
  };
  const yes = (to: SiteFinding[], ok: boolean, good: string, fix: string) => {
    to.push({ ok, says: ok ? good : fix, pages: [] });
  };
  const which = (test: (p: Seen) => boolean) => c.pages.filter(test).map((p) => p.url);
  const twice = (of: (p: Seen) => string) => {
    const all = c.pages.map((p) => of(p).toLowerCase());
    return which((p) => {
      const mine = of(p).toLowerCase();
      return mine !== '' && all.filter((x) => x === mine).length > 1;
    });
  };
  const pages = (n: number) => count(n, 'page', 'pages');

  yes(
    search,
    c.home.protocol === 'https:',
    'The website uses a secure address (https).',
    'The website has no secure address (https). Browsers warn visitors about that. Ask whoever hosts it to turn it on.',
  );
  add(
    search,
    which((p) => p.hidden),
    'No page asks search engines to stay away.',
    (n) =>
      `${pages(n)} tell search engines to leave them out ("noindex"). Fine for a thank-you page, not for one customers should find.`,
  );
  add(
    search,
    which((p) => p.title === ''),
    'Every page has a title.',
    (n) => `${pages(n)} without a title. It is the line people click in search results.`,
  );
  add(
    search,
    which((p) => p.title.length > 60),
    'Titles are short enough to show in full.',
    (n) => `${pages(n)} with a title over 60 letters. Search results often cut it.`,
  );
  add(
    search,
    twice((p) => p.title),
    'Every page has its own title.',
    (n) => `${pages(n)} share a title with another. Say on each what is only there.`,
  );
  add(
    search,
    which((p) => p.description === ''),
    'Every page has a description.',
    (n) =>
      `${pages(n)} without a description. Write one or two sentences for people deciding where to click.`,
  );
  add(
    search,
    which((p) => p.headings.length !== 1),
    'Every page has one main heading.',
    (n) => `${pages(n)} without exactly one main heading (H1).`,
  );
  add(
    search,
    which((p) => p.imagesWithoutText > 0),
    'Pictures come with a description.',
    (n) =>
      `${pages(n)} with pictures that have no description (alt text). People who can’t see them, and search engines, miss what they show.`,
  );
  add(
    search,
    which((p) => !p.fitsPhones),
    'Pages say they fit a phone.',
    (n) => `${pages(n)} not made to fit a phone (no "viewport" line).`,
  );
  add(
    search,
    which((p) => p.words < 100 && !p.hidden),
    'Pages have enough words to tell what they are about.',
    (n) => `${pages(n)} with fewer than 100 words.`,
  );
  search.push({
    ok: c.broken.length === 0,
    says:
      c.broken.length === 0
        ? 'No broken links between the pages looked at.'
        : `${count(c.broken.length, 'link leads', 'links lead')} to a page that doesn’t work.`,
    pages: c.broken.slice(0, 10).map((b) => `${b.url} (linked from ${b.from})`),
  });
  yes(
    search,
    c.sitemap,
    'There is a list of pages for search engines (a sitemap).',
    'No list of pages for search engines (sitemap.xml) was found. Most website builders can make one.',
  );
  if (c.blocked.length > 0) {
    search.push({
      ok: true,
      says: `${pages(c.blocked.length)} were not looked at, because robots.txt asks for that.`,
      pages: c.blocked.slice(0, 10),
    });
  }

  const home = c.pages[0];
  const shut = AI_READERS.filter(
    ([agent]) => !robotsAllows(robotsRules(c.robots ?? '', agent).rules, c.home.pathname),
  ).map(([, name]) => name);
  yes(
    ai,
    shut.length === 0,
    'Your robots.txt lets AI answer services read the website.',
    `Your robots.txt keeps these out: ${shut.join('; ')}. They can’t read, or name, what they may not open.`,
  );
  yes(
    ai,
    (home?.words ?? 0) >= 100,
    'The home page has its words in the page itself.',
    'The home page has few words before scripts run. Many AI readers don’t run scripts, so they see an almost empty page.',
  );
  const everything = c.pages.map((p) => `${p.title}\n${p.text}`).join('\n');
  yes(
    ai,
    business !== '' && everything.toLowerCase().includes(business.toLowerCase()),
    'Your business name is written on the website.',
    'Your business name, as written in SAM’s settings, was not found as text. A name only in a logo can’t be read.',
  );
  yes(
    ai,
    /[\w.+-]{1,64}@[\w-]{1,63}\.\w{2,}|(?:\+|\(0|\b0|\(\d)[\d\s().-]{7,25}\d/.test(everything),
    'A phone number or email address is written on the website.',
    'No phone number or email address was found as text. Answers about local businesses often need one.',
  );
  const kinds = new Set(c.pages.flatMap((p) => p.kinds));
  yes(
    ai,
    [...kinds].some((k) => /Business|Organization|Store|Restaurant|Service|Person/.test(k)),
    'The website describes the business in a form programs read (structured data).',
    'The website has no structured data about the business (name, address, opening hours, in the "schema.org" form). Many website builders have a setting for it.',
  );
  yes(
    ai,
    c.pages.some((p) => p.questions > 0) || kinds.has('FAQPage'),
    'Some headings are questions, answered on the page.',
    'No heading is a question. Pages that ask and answer what customers ask are easy to quote.',
  );
  return { address: c.home.href, pages: c.pages.length, stopped: c.stopped, search, ai };
}

/** Checks the website and keeps the result. `own`: the person says that it is their website. */
export async function checkSite(
  ctx: Ctx,
  input: { address: string; own: boolean },
  deps: SiteCheckDeps = {},
): Promise<SavedSiteCheck> {
  if (!input.own) {
    throw new SamError('VALIDATION', 'Only check a website that is yours, or that you look after');
  }
  const seen = await crawl(ctx, siteAddress(input.address), deps);
  if (seen.pages.length === 0) {
    throw new SamError('CONFLICT', seen.stopped ?? 'That address is a file, not a web page');
  }
  const report = judge(seen, getSettings(ctx)?.businessName ?? '');
  const row = { id: ctx.newId(), createdAt: timestamp(ctx) };
  ctx.db.transaction(() => {
    ctx.db
      .prepare('INSERT INTO site_checks (id, address, report, created_at) VALUES (?, ?, ?, ?)')
      .run(row.id, report.address, JSON.stringify(report), row.createdAt);
    ctx.db
      .prepare(
        `DELETE FROM site_checks WHERE id NOT IN
           (SELECT id FROM site_checks ORDER BY created_at DESC, id DESC LIMIT ?)`,
      )
      .run(KEEP);
  })();
  return { ...row, ...report };
}

/** The newest check in full, and how many points were fine each time. */
export function listSiteChecks(ctx: Ctx): {
  last: SavedSiteCheck | null;
  history: {
    id: string;
    address: string;
    createdAt: string;
    pages: number;
    fine: number;
    of: number;
  }[];
} {
  const all = (
    ctx.db
      .prepare('SELECT id, report, created_at FROM site_checks ORDER BY created_at DESC, id DESC')
      .all() as { id: string; report: string; created_at: string }[]
  ).map((r): SavedSiteCheck => ({
    ...(JSON.parse(r.report) as SiteReport),
    id: r.id,
    createdAt: r.created_at,
  }));
  return {
    last: all[0] ?? null,
    history: all.map((c) => {
      const points = [...c.search, ...c.ai];
      return {
        id: c.id,
        address: c.address,
        createdAt: c.createdAt,
        pages: c.pages,
        fine: points.filter((p) => p.ok).length,
        of: points.length,
      };
    }),
  };
}
