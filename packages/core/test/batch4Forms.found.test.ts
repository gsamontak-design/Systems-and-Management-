import { describe, expect, it } from 'vitest';
import {
  addAiSearchQuestion,
  aiSearchView,
  checkSite,
  listSiteChecks,
  MAX_SITE_PAGES,
  recordAiSearchAnswer,
  removeAiSearchAnswer,
  removeAiSearchQuestion,
  saveSettings,
  type SiteFinding,
} from '../src/index.js';
import { pageFacts } from '../src/marketing/pageFacts.js';
import { makeCtx } from './helpers.js';

type Reply = string | { status?: number; headers?: Record<string, string>; body?: string };
const words = (n: number) => Array.from({ length: n }, (_, i) => `word${String(i)}`).join(' ');
const html = (head: string, body: string) =>
  `<html><head><meta name="viewport" content="width=device-width">${head}</head><body>${body}</body></html>`;
const good = (title: string, body = '') =>
  html(
    `<title>${title}</title><meta name="description" content="About ${title}">`,
    `<h1>${title}</h1><p>${words(120)}</p>${body}`,
  );

/** A pretend website; what was asked of it is kept. */
function site(pages: Record<string, Reply>) {
  const asked: string[] = [];
  const waits: number[] = [];
  const agents = new Set<string>();
  const fetchImpl = ((input: URL, init: { headers: Record<string, string> }) => {
    asked.push(input.href);
    agents.add(init.headers['User-Agent'] ?? '');
    const r = pages[input.href] ?? pages[input.pathname] ?? { status: 404 };
    const { status = 200, headers = {}, body = '' } = typeof r === 'string' ? { body: r } : r;
    return Promise.resolve(
      new Response(body, { status, headers: { 'content-type': 'text/html', ...headers } }),
    );
  }) as unknown as typeof fetch;
  const deps = {
    fetch: fetchImpl,
    lookup: () => Promise.resolve(['93.184.216.34']),
    wait: (ms: number) => {
      waits.push(ms);
      return Promise.resolve();
    },
  };
  return { asked, waits, agents, deps };
}
const own = (address: string) => ({ address, own: true });
const todo = (list: SiteFinding[]) => list.filter((f) => !f.ok).map((f) => f.says);

describe('checking your own website', () => {
  it('reads the pages politely and says what to change', async () => {
    const ctx = makeCtx();
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
    });
    const s = site({
      '/robots.txt': 'User-agent: *\nDisallow: /private\n\nUser-agent: PerplexityBot\nDisallow: /',
      '/': good(
        'Bloom flowers',
        `<a href="/roses">Roses</a> <a href="/gone#x">Old</a> <a href="/private/a">P</a>
         <a href="https://other.example/">Away</a> <a href="/menu.pdf">Menu</a> <a href="/list?page=2">2</a>
         <a rel="nofollow" href="/skip">S</a> <a href="mailto:hi@bloom.example">hi@bloom.example</a>`,
      ),
      '/roses': html('<title>Bloom flowers</title>', '<img src="a.jpg"><img src="b.jpg" alt="">'),
    });
    const r = await checkSite(ctx, own('bloom.example'), s.deps);
    expect(s.asked).toEqual([
      'https://bloom.example/robots.txt',
      'https://bloom.example/sitemap.xml',
      'https://bloom.example/',
      'https://bloom.example/roses',
      'https://bloom.example/gone',
    ]);
    expect(s.waits.every((ms) => ms >= 1000)).toBe(true);
    expect([...s.agents]).toEqual(['SAM-Site-Check/1']);
    expect(r.pages).toBe(2);
    const search = todo(r.search).join('\n');
    for (const part of [
      '2 pages share a title',
      '1 page without a description',
      'without exactly one main heading',
      '1 page with pictures that have no description',
      'fewer than 100 words',
      '1 link leads to a page',
      'sitemap.xml',
    ]) {
      expect(search).toContain(part);
    }
    expect(r.search.find((f) => f.says.includes('1 link'))?.pages[0]).toBe(
      'https://bloom.example/gone (linked from https://bloom.example/)',
    );
    const ai = todo(r.ai).join('\n');
    expect(ai).toContain('keeps these out: Perplexity.');
    expect(ai).toContain('structured data');
    expect(ai).not.toContain('business name');
    expect(ai).not.toContain('phone number');
    expect(listSiteChecks(ctx).last?.id).toBe(r.id);
  });

  it('uses the sitemap, structured data and questions, and passes a good website', async () => {
    const ctx = makeCtx();
    const s = site({
      '/robots.txt': 'Sitemap: https://www.bloom.example/map.xml',
      '/map.xml': '<urlset><url><loc>https://www.bloom.example/hidden-gem</loc></url></urlset>',
      '/': good(
        'Bloom',
        `<h2>Do you deliver?</h2><script type="application/ld+json">{"@graph":[{"@type":["Florist","LocalBusiness"]}]}</script>
         <script type="application/ld+json">{broken</script> 020 7946 0000`,
      ),
      '/hidden-gem': good('Roses'),
    });
    const r = await checkSite(ctx, own('https://www.bloom.example/'), s.deps);
    expect(r.pages).toBe(2);
    expect(todo(r.search)).toEqual([]);
    // Only the name is missing: this workspace has no settings yet.
    expect(todo(r.ai)).toHaveLength(1);
  });

  it('does as robots.txt says: a longer pause, and staying out', async () => {
    const ctx = makeCtx();
    const slow = site({ '/robots.txt': 'User-agent: *\nCrawl-delay: 5', '/': good('A') });
    await checkSite(ctx, own('a.example'), slow.deps);
    expect(slow.waits.every((ms) => ms === 5000)).toBe(true);
    const shut = site({ '/robots.txt': 'User-agent: *\nDisallow: /', '/': good('A') });
    await expect(checkSite(ctx, own('a.example'), shut.deps)).rejects.toThrow(/robots\.txt asks/);
    expect(shut.asked).toHaveLength(1);
    const broken = site({ '/robots.txt': { status: 503 }, '/': good('A') });
    await expect(checkSite(ctx, own('a.example'), broken.deps)).rejects.toThrow(/could not say/);
    expect(broken.asked).toHaveLength(1);
  });

  it('stops at the page limit, after three minutes, and when the website is busy', async () => {
    const ctx = makeCtx();
    const links = Array.from({ length: 60 }, (_, i) => `<a href="/p${String(i)}">x</a>`).join('');
    const many: Record<string, Reply> = { '/': good('Home', links) };
    for (let i = 0; i < 60; i++) many[`/p${String(i)}`] = good(`Page ${String(i)}`);
    const all = await checkSite(ctx, own('a.example'), site(many).deps);
    expect(all.pages).toBe(MAX_SITE_PAGES);
    expect(all.stopped).toContain('first 30 pages');
    const s = site(many);
    const late = await checkSite(ctx, own('a.example'), {
      ...s.deps,
      wait: () => {
        ctx.advance(60_000);
        return Promise.resolve();
      },
    });
    expect(late.stopped).toContain('three minutes');
    const busy = site({ ...many, '/p1': { status: 429 } });
    const some = await checkSite(ctx, own('a.example'), busy.deps);
    expect([some.pages, some.stopped]).toEqual([2, expect.stringContaining('busy')]);
  });

  it('stays on the website, whatever its redirects say, and never opens a private address', async () => {
    const ctx = makeCtx();
    const away = site({ '/': { status: 301, headers: { location: 'https://other.example/' } } });
    await expect(checkSite(ctx, own('a.example'), away.deps)).rejects.toThrow(/another website/);
    expect(away.asked.some((u) => u.includes('other'))).toBe(false);
    const round = site({ '/': { status: 302, headers: { location: '/' } } });
    await expect(checkSite(ctx, own('a.example'), round.deps)).rejects.toThrow(/circle/);
    const www = site({
      'https://a.example/': { status: 301, headers: { location: 'https://www.a.example/' } },
      'https://www.a.example/': good('A', '<a href="/">Home</a>'),
    });
    const r = await checkSite(ctx, own('a.example'), www.deps);
    expect([r.address, r.pages]).toEqual(['https://www.a.example/', 1]);
    const home = { ...away.deps, lookup: () => Promise.resolve(['192.168.1.1']) };
    await expect(checkSite(ctx, own('router.example'), home)).rejects.toThrow(/public internet/);
  });

  it('refuses what is not yours, not an address, not there or not a page', async () => {
    const ctx = makeCtx();
    const s = site({ '/': { headers: { 'content-type': 'image/png' } } });
    await expect(checkSite(ctx, { address: 'a.example', own: false }, s.deps)).rejects.toThrow(
      /yours/,
    );
    for (const bad of ['', 'ftp://a.example', 'https://me:pw@a.example']) {
      await expect(checkSite(ctx, own(bad), s.deps)).rejects.toThrow(/example\.com/);
    }
    expect(s.asked).toEqual([]);
    await expect(checkSite(ctx, own('a.example'), s.deps)).rejects.toThrow(/not a web page/);
    await expect(checkSite(ctx, own('a.example'), site({}).deps)).rejects.toThrow(/error \(404\)/);
    const off = { ...s.deps, fetch: () => Promise.reject(new Error('offline')) };
    await expect(checkSite(ctx, own('a.example'), off)).rejects.toThrow(/could not be reached/);
    expect(listSiteChecks(ctx)).toEqual({ last: null, history: [] });
  });

  it('keeps the newest twelve checks', async () => {
    const ctx = makeCtx();
    for (let i = 0; i < 14; i++) {
      ctx.advance(1000);
      await checkSite(ctx, own('a.example'), site({ '/': good('A') }).deps);
    }
    expect(listSiteChecks(ctx).history).toHaveLength(12);
  });

  it('is quick with a page made to be slow', () => {
    const at = Date.now();
    for (const piece of ['<h1>', '<script type="application/ld+json">', '<title>', '<!--', '<a ']) {
      pageFacts(piece.repeat(Math.floor((1024 * 1024) / piece.length)));
    }
    expect(Date.now() - at).toBeLessThan(10_000);
  });
});

describe('what AI services say about you', () => {
  it('keeps questions, what was answered, and the trend', () => {
    const ctx = makeCtx();
    const q = addAiSearchQuestion(ctx, ' Who is a good florist in Leeds? ');
    expect(() => addAiSearchQuestion(ctx, 'who is a good florist in leeds?')).toThrow(/already/);
    const today = ctx.now().toISOString().slice(0, 10);
    const put = (service: string, askedOn: string, named: boolean, linked = false) =>
      recordAiSearchAnswer(ctx, { questionId: q.id, service, askedOn, named, linked, others: ' ' });
    put('ChatGPT', '2020-01-05', false);
    put('ChatGPT', '2020-02-05', true);
    const last = put('Google', '2020-02-06', true, true);
    const v = aiSearchView(ctx);
    expect(v.months).toEqual([
      { month: '2020-01', asked: 1, named: 0, linked: 0 },
      { month: '2020-02', asked: 2, named: 2, linked: 1 },
    ]);
    expect(v.services).toEqual([
      { service: 'ChatGPT', asked: 2, named: 1 },
      { service: 'Google', asked: 1, named: 1 },
    ]);
    expect(v.questions[0]?.answers[0]).toMatchObject({ service: 'Google', others: null });
    put('Claude', today, false);
    expect(() => put('Claude', '2999-01-01', false)).toThrow(/not come yet/);
    expect(() => put('Claude', today, false, true)).toThrow(/counts as naming/);
    expect(() =>
      recordAiSearchAnswer(ctx, { questionId: 'x', service: 'A', askedOn: today, named: true }),
    ).toThrow(/not found/i);
    removeAiSearchAnswer(ctx, last.id);
    expect(() => {
      removeAiSearchAnswer(ctx, last.id);
    }).toThrow(/not found/i);
    removeAiSearchQuestion(ctx, q.id);
    expect(aiSearchView(ctx)).toEqual({ questions: [], months: [], services: [] });
    expect(() => {
      removeAiSearchQuestion(ctx, q.id);
    }).toThrow(/not found/i);
    for (let i = 0; i < 50; i++) addAiSearchQuestion(ctx, `Question ${String(i)}`);
    expect(() => addAiSearchQuestion(ctx, 'One more')).toThrow(/at most 50/);
  });
});
