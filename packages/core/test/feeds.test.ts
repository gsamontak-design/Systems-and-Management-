import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import { createSegment, deleteSegment } from '../src/crm/segments.js';
import { builtInActions } from '../src/workflows/actions.js';
import { drain, listEnrollments, tick } from '../src/workflows/engine.js';
import { parseFeed } from '../src/workflows/feedItems.js';
import { checkFeeds, feedStatus, hasFeeds } from '../src/workflows/feeds.js';
import { createWorkflow, setWorkflowStatus, updateWorkflow } from '../src/workflows/store.js';
import { makeCtx, type TestCtx } from './helpers.js';

const registry = builtInActions();
const URL_ = 'https://news.example/feed.xml';
const HOUR = 3_600_000;
const item = (id: string) =>
  `<item><guid>${id}</guid><title>News ${id}</title><link>/n/${id}</link></item>`;
const rss = (...ids: string[]) =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>Site</title>${ids.map(item).join('')}</channel></rss>`;

/** A web server with one answer that can be swapped. */
function web(answer: () => Response | Promise<Response>) {
  const asked: string[] = [];
  return {
    asked,
    deps: {
      lookup: (host: string) =>
        Promise.resolve([host === 'inside.example' ? '10.0.0.1' : '93.184.216.34']),
      fetch: ((url: URL) => {
        asked.push(url.href);
        return Promise.resolve(answer());
      }) as unknown as typeof fetch,
    },
  };
}

function setup(ctx: TestCtx, wait = false) {
  createContact(ctx, { firstName: 'Ann', lifecycleStage: 'customer' });
  createContact(ctx, { firstName: 'Bo', lifecycleStage: 'customer' });
  createContact(ctx, { firstName: 'Cy' });
  const list = createSegment(ctx, {
    name: 'Customers',
    filter: { field: 'lifecycleStage', op: 'eq', value: 'customer' },
  });
  const wf = createWorkflow(ctx, registry, {
    name: 'News',
    definition: {
      trigger: { type: 'feed', url: URL_, segmentId: list.id },
      entry: 'n',
      nodes: [
        {
          id: 'n',
          type: 'action',
          action: 'add_note',
          params: { text: '{{trigger.title}} {{trigger.link}}' },
          next: wait ? 'w' : null,
        },
        ...(wait ? [{ id: 'w', type: 'wait', duration: { days: 3 }, next: null }] : []),
      ],
    },
  });
  setWorkflowStatus(ctx, registry, wf.id, 'active');
  return { wf, list };
}
const notes = (ctx: TestCtx) =>
  ctx.db.prepare('SELECT body FROM notes ORDER BY rowid').pluck().all() as string[];

describe('feed trigger', () => {
  it('starts everyone in the list once for each new item, oldest first', async () => {
    const ctx = makeCtx();
    const { wf } = setup(ctx);
    let xml = rss('1');
    const { deps, asked } = web(() => new Response(xml));
    expect(feedStatus(ctx, wf.id)).toBeNull();
    await checkFeeds(ctx, deps);
    await drain(ctx, registry);
    expect(notes(ctx)).toEqual([]);
    expect(feedStatus(ctx, wf.id)).toMatchObject({ error: null, waiting: 0 });

    xml = rss('3', '2', '1');
    await checkFeeds(ctx, deps);
    expect(asked).toHaveLength(1); // Not due again yet.
    ctx.advance(HOUR);
    await checkFeeds(ctx, deps);
    expect(feedStatus(ctx, wf.id)?.waiting).toBe(2);
    await drain(ctx, registry);
    await drain(ctx, registry);
    const two = 'News 2 https://news.example/n/2';
    const three = 'News 3 https://news.example/n/3';
    expect(notes(ctx)).toEqual([two, two, three, three]);
    ctx.advance(HOUR);
    await checkFeeds(ctx, deps);
    await drain(ctx, registry);
    expect(notes(ctx)).toHaveLength(4);
  });

  it('notes a broken feed and carries on when it works again', async () => {
    const ctx = makeCtx();
    const { wf } = setup(ctx);
    let answer = () => new Response('Oops', { status: 500 });
    const { deps } = web(() => answer());
    const check = async () => {
      ctx.advance(HOUR);
      await checkFeeds(ctx, deps);
      return feedStatus(ctx, wf.id)?.error;
    };
    expect(await check()).toContain('answered 500');
    answer = () => new Response('<html><body>Hi</body></html>');
    expect(await check()).toContain('not an RSS or Atom feed');
    answer = () => new Response('x'.repeat(5 * 1024 * 1024 + 1));
    expect(await check()).toContain('larger than 5 MB');
    answer = () => new Response(null, { status: 302, headers: { location: '/again' } });
    expect(await check()).toContain('another address');
    answer = () =>
      new Response(null, { status: 302, headers: { location: 'http://inside.example/' } });
    expect(await check()).toContain('not a public internet address');
    answer = () => new Response(null, { status: 302, headers: { location: 'ftp://x.example/' } });
    expect(await check()).toContain('Only http');
    // The first check that works is the one that writes down what is there.
    answer = () => new Response(rss('1'));
    expect(await check()).toBeNull();
    await drain(ctx, registry);
    expect(notes(ctx)).toEqual([]);
    answer = () => new Response('Oops', { status: 500 });
    await check();
    answer = () => new Response(rss('2', '1'));
    await check();
    await drain(ctx, registry);
    expect(notes(ctx)).toHaveLength(2);
  });

  it('starts afresh when switched off and on, or given another feed', async () => {
    const ctx = makeCtx();
    const { wf } = setup(ctx);
    let xml = rss('1');
    const { deps } = web(() => new Response(xml));
    await checkFeeds(ctx, deps);
    setWorkflowStatus(ctx, registry, wf.id, 'paused');
    expect(hasFeeds(ctx)).toBe(true);
    await checkFeeds(ctx, deps);
    expect(hasFeeds(ctx)).toBe(false);
    xml = rss('2', '1');
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    await checkFeeds(ctx, deps);
    const def = wf.definition;
    updateWorkflow(ctx, registry, wf.id, {
      definition: { ...def, trigger: { ...def.trigger, url: 'https://news.example/other' } },
    });
    xml = rss('9');
    await checkFeeds(ctx, deps);
    await drain(ctx, registry);
    expect(notes(ctx)).toEqual([]);
  });

  it('ignores an answer that comes after the automation was switched off', async () => {
    const ctx = makeCtx();
    const { wf } = setup(ctx);
    const { deps } = web(() => {
      setWorkflowStatus(ctx, registry, wf.id, 'paused');
      return new Response(rss('1'));
    });
    await checkFeeds(ctx, deps);
    expect(feedStatus(ctx, wf.id)).toBeNull();
  });

  it('holds an item back a day at most while people are still in an earlier one', async () => {
    const ctx = makeCtx();
    const { wf, list } = setup(ctx, true);
    let xml = rss('1');
    const { deps } = web(() => new Response(xml));
    await checkFeeds(ctx, deps);
    xml = rss('3', '2', '1');
    ctx.advance(HOUR);
    await checkFeeds(ctx, deps);
    await tick(ctx, registry);
    await tick(ctx, registry);
    expect(listEnrollments(ctx, { workflowId: wf.id })).toHaveLength(2);
    expect(feedStatus(ctx, wf.id)?.waiting).toBe(1);
    ctx.advance(25 * HOUR);
    await tick(ctx, registry);
    expect(feedStatus(ctx, wf.id)?.waiting).toBe(0);
    expect(() => {
      deleteSegment(ctx, list.id);
    }).not.toThrow(TypeError);
  });

  it('needs a web address and a list', () => {
    const ctx = makeCtx();
    const make = (trigger: object) => () =>
      createWorkflow(ctx, registry, {
        name: 'X',
        definition: {
          trigger: { type: 'feed', ...trigger },
          entry: 'w',
          nodes: [{ id: 'w', type: 'wait', duration: { days: 1 }, next: null }],
        },
      });
    expect(make({ url: 'file:///etc/passwd', segmentId: 'x' })).toThrow('must be a web address');
    expect(make({ url: URL_, segmentId: 'x' })).toThrow('list it runs for no longer exists');
  });
});

describe('reading feeds', () => {
  it('reads Atom, with its own kinds of links and text', () => {
    const [a, b] = parseFeed(
      `<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title>
       <entry><id>urn:1</id><title type="html">A &amp;lt;b&amp;gt; &amp;amp; <!-- no --> more</title>
         <link rel="self" href="https://x.example/self"/><link href='/one?a=1&amp;b=2'/>
         <summary/><content type="html"><![CDATA[<p>Hello <b>you</b></p><script>bad()</script>]]></content>
         <updated>2026-12-01T10:00:00Z</updated></entry>
       <entry><id>https://x.example/two</id><title>Two</title><link href="javascript:alert(1)"/><updated>soon</updated></entry></feed>`,
      'https://x.example/feed',
    );
    expect(a?.item).toMatchObject({
      link: 'https://x.example/one?a=1&b=2',
      summary: 'Hello you',
      date: '2026-12-01T10:00:00.000Z',
    });
    expect(a?.item.title).toMatch(/^A .*& +more$/);
    expect(b?.item).toEqual({ title: 'Two', link: 'https://x.example/two', summary: '', date: '' });
  });

  it('never expands a feed’s own entities and copes with broken ones', () => {
    const bomb = `<!DOCTYPE rss [<!ENTITY a "ha"><!ENTITY b "&a;&a;&a;"><!ENTITY f SYSTEM "file:///etc/passwd">]>`;
    const [x] = parseFeed(
      `${bomb}<rss><item><title>&b; &f;</title><link>http://[bad</link></item></rss>`,
      URL_,
    );
    expect(x?.item.title).toBe('&b; &f;');
    expect(x?.item.link).toBe('');
    for (const broken of [
      '<rss><item><title>a',
      '<rss><item',
      '<rss><item/><!-- x',
      '<rss><![CDATA[',
    ]) {
      expect(parseFeed(broken, URL_)).toEqual([]);
    }
    expect(parseFeed(`<rss><item></item>${item('1').repeat(600)}</rss>`, URL_)).toHaveLength(500);
  });

  it('stays quick on text made to be slow', () => {
    const start = performance.now();
    parseFeed(`<rss>${'<item>'.repeat(400_000)}`, URL_);
    parseFeed(`<rss>${'<!--'.repeat(400_000)}`, URL_);
    parseFeed(`<rss><item>${'<title '.repeat(300_000)}</item></rss>`, URL_);
    parseFeed(`<feed><entry>${'<link '.repeat(300_000)}</entry></feed>`, URL_);
    expect(performance.now() - start).toBeLessThan(3000);
  });

  it('uses the character set the feed names', async () => {
    const ctx = makeCtx();
    const { wf } = setup(ctx);
    const text = (id: string, charset: string) =>
      Buffer.from(
        `<?xml version="1.0" encoding="${charset}"?><rss><item><guid>${id}</guid><title>Café</title></item></rss>`,
        'latin1',
      );
    let body = text('1', 'iso-8859-1');
    const { deps } = web(() => new Response(new Uint8Array(body)));
    await checkFeeds(ctx, deps);
    body = text('2', 'iso-8859-1');
    ctx.advance(HOUR);
    await checkFeeds(ctx, deps);
    await drain(ctx, registry);
    expect(notes(ctx)[0]).toContain('Café');
    body = text('3', 'made-up');
    ctx.advance(HOUR);
    await checkFeeds(ctx, deps);
    expect(feedStatus(ctx, wf.id)?.error).toBeNull();
  });
});
