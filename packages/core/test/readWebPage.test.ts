import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import { builtInActions } from '../src/workflows/actions.js';
import { validateDefinition } from '../src/workflows/definition.js';
import { drain, enrollContact, enrollmentSteps } from '../src/workflows/engine.js';
import { htmlToText, pageTitle } from '../src/workflows/pageText.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { runValues } from '../src/workflows/values.js';
import { registerWebRequestAction } from '../src/workflows/webRequest.js';
import { makeCtx } from './helpers.js';

describe('readable text of a page', () => {
  it('drops tags, scripts and styles, and decodes entities once', () => {
    expect(
      htmlToText('<p>Hi&nbsp;<b>Ann</b></p><script>alert(1)</script><p>Bye &amp;lt;</p>'),
    ).toBe('Hi Ann\nBye &lt;');
    expect(htmlToText('a<style>x{}')).toBe('a');
    expect(htmlToText('a<!-- b --><SVG><path/></SVG>c<br/>d')).toBe('ac\nd');
    expect(htmlToText('&#x41;&#66;&bogus;&#0;&#x110000;&pound;5 &rsquo;')).toBe('AB&bogus;£5 ’');
    expect(htmlToText('<head><title>T</title></head><header>Top</header>')).toBe('Top');
    expect(pageTitle('<html><title lang="en"> A &amp;\n B </title>')).toBe('A & B');
    expect(htmlToText('<title>T</title>x')).toBe('x');
    expect(pageTitle('<p>none</p>')).toBe('');
  });
});

interface Page {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
}

async function read(url: string, pages: Record<string, Page>, website = '') {
  const ctx = makeCtx();
  const asked: { url: string; init: RequestInit }[] = [];
  const registry = registerWebRequestAction(builtInActions(), {
    fetch: ((u: URL, init: RequestInit) => {
      asked.push({ url: u.href, init });
      const p = pages[u.href] ?? { status: 404 };
      return Promise.resolve(
        new Response(p.body ?? '', {
          status: p.status ?? 200,
          headers: { 'content-type': 'text/html', ...p.headers },
        }),
      );
    }) as typeof fetch,
    lookup: (host) => Promise.resolve([host === 'inside.example' ? '10.0.0.8' : '93.184.216.34']),
  });
  const wf = createWorkflow(ctx, registry, {
    name: 'W',
    definition: {
      trigger: { type: 'manual' },
      entry: 'page',
      nodes: [{ id: 'page', type: 'action', action: 'read_web_page', params: { url }, next: null }],
    },
  });
  setWorkflowStatus(ctx, registry, wf.id, 'active');
  const contact = createContact(ctx, {
    email: 'ann@mail.example',
    source: 's',
    firstName: website,
  });
  const run = enrollContact(ctx, wf.id, contact.id);
  await drain(ctx, registry);
  const step = enrollmentSteps(ctx, run.id).find((s) => s.nodeId === 'page');
  return { asked, step, error: step?.detail.error, values: runValues(ctx, run.id, contact.id) };
}

describe('read a web page', () => {
  it('gives later steps the title and up to 20,000 characters of text', async () => {
    const body = `<title>Shop</title><body>${'word '.repeat(6000)}</body>`;
    const r = await read('https://shop.example/?q={{email}}', {
      'https://shop.example/?q=ann%40mail.example': { body },
    });
    expect(r.values['steps.page.title']).toBe('Shop');
    expect(r.values['steps.page.text']).toHaveLength(20_000);
    expect(r.asked[0]?.init.redirect).toBe('manual');
    expect(r.asked[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('takes the whole address from a tag, and plain text as it is', async () => {
    const page = {
      'https://shop.example/': { body: ' <b> ', headers: { 'content-type': 'text/plain' } },
    };
    for (const site of ['shop.example', 'https://shop.example']) {
      const r = await read('{{firstName}}', page, site);
      expect(r.step?.detail).toMatchObject({ title: '', text: '<b>' });
    }
    expect((await read('{{firstName}}', {}, 'not a site')).error).toContain('is not a web address');
    expect((await read('{{firstName}}', {}, 'ftp://shop.example')).error).toContain('Only http');
  });

  it('checks every address it is sent on to', async () => {
    const to = (location: string): Page => ({ status: 301, headers: { location } });
    const ok = await read('http://shop.example/', {
      'http://shop.example/': to('https://www.shop.example/a'),
      'https://www.shop.example/a': to('/b'),
      'https://www.shop.example/b': { body: 'Hello' },
    });
    expect(ok.step?.detail).toMatchObject({ text: 'Hello', url: 'https://www.shop.example/b' });
    for (const bad of ['http://inside.example/', 'http://127.0.0.1/', 'http://[::1]/']) {
      const r = await read('https://shop.example/', { 'https://shop.example/': to(bad) });
      expect(r.asked).toHaveLength(1);
      expect(r.error).toContain('not a public internet address');
    }
    const file = await read('https://shop.example/', {
      'https://shop.example/': to('file:///etc/passwd'),
    });
    expect(file.error).toContain('Only http');
    const round = await read('https://shop.example/', { 'https://shop.example/': to('/') });
    expect(round.asked).toHaveLength(4);
    expect(round.error).toContain('keeps sending us');
  });

  it('refuses private addresses, errors and files', async () => {
    expect((await read('http://192.168.1.1/', {})).error).toContain('not a public');
    expect((await read('https://shop.example/', {})).error).toBe('shop.example answered 404');
    const pdf = {
      'https://shop.example/': { headers: { 'content-type': 'application/pdf' } },
    };
    expect((await read('https://shop.example/', pdf)).error).toContain('sent a file');
    expect(() =>
      validateDefinition(
        makeCtx(),
        {
          trigger: { type: 'manual' },
          entry: 'p',
          nodes: [
            { id: 'p', type: 'action', action: 'read_web_page', params: { url: 'x' }, next: null },
          ],
        },
        registerWebRequestAction(builtInActions()),
      ),
    ).toThrow(/must start with https/);
  });
});
