import { Script } from 'node:vm';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  createForm,
  createLandingPage,
  listPageTests,
  popupSnippet,
  publishLandingPages,
  publishPopups,
  pullRelay,
  relayPublicBaseUrl,
  relaySetupRequest,
  saveRelayConnection,
  saveSettings,
  setLandingPagePublished,
  startPageTest,
  updateForm,
} from '@sam/core';
import type { SqlLike, SqlValue } from '../src/store.js';
import worker, { RelaySite, type Env } from '../src/worker.js';
import { makeCtx } from '../../core/test/helpers.js';

const ADMIN = 'admin-token-that-is-long-enough-1234567890';
const RELAY = 'https://relay.example';

// The same stand-ins as in relay.test.ts, for one site.
function memorySql(): SqlLike {
  const db = new Database(':memory:');
  return {
    exec: (query: string, ...bindings: SqlValue[]) => {
      const st = db.prepare(query);
      if (!st.reader) st.run(...bindings);
      const rows = st.reader ? (st.all(...bindings) as Record<string, SqlValue>[]) : [];
      return { toArray: () => rows };
    },
  };
}

async function setup() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
  const sites = new Map<string, RelaySite>();
  const env: Env = {
    ADMIN_TOKEN: ADMIN,
    SITES: {
      idFromName: (name: string) => name,
      get: (id: never) => {
        const site = sites.get(id) ?? new RelaySite({ storage: { sql: memorySql() } });
        sites.set(id, site);
        return { fetch: (r: Request) => site.fetch(r) };
      },
    },
  };
  const get = (url: string, init?: RequestInit) => worker.fetch(new Request(url, init), env);
  const res = await get(`${RELAY}/v1/sites`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN}` },
    body: JSON.stringify(relaySetupRequest(ctx)),
  });
  const { siteId, pullKey } = (await res.json()) as { siteId: string; pullKey: string };
  const base = relayPublicBaseUrl(saveRelayConnection(ctx, { url: RELAY, siteId, pullKey }));
  const owner = (path: string, body: string) =>
    get(`${RELAY}/v1/sites/${siteId}/${path}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${pullKey}` },
      body,
    });
  createForm(ctx, {
    id: 'join',
    name: 'Join',
    fields: [
      { key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' },
      { key: 'topic', label: 'Topic', type: 'select', options: ['Yes', 'No'] },
      { key: 'why', label: 'Why?', type: 'text', showIf: { field: 'topic', is: 'No' } },
    ],
  });
  return { ctx, get, owner, base, fetchImpl: get as unknown as typeof fetch };
}

const popup = {
  title: '</script><b>Wait</b>',
  when: 'seconds',
  amount: 5,
  againAfterDays: 30,
} as const;

describe('website pop-ups on the relay', () => {
  it('serves a script while the pop-up is on, and an empty one after', async () => {
    const { ctx, get, base, fetchImpl } = await setup();
    const src = /src="([^"]+)"/.exec(popupSnippet(ctx, 'join') ?? '')?.[1] ?? '';
    expect(src).toBe(`${base}/popup/join.js`);
    expect(await (await get(src)).text()).toBe('/* This pop-up is off. */');
    updateForm(ctx, 'join', { popup });
    expect(await publishPopups(ctx, fetchImpl)).toEqual({ popups: 1 });
    const res = await get(src);
    expect(res.headers.get('content-type')).toContain('text/javascript');
    const js = await res.text();
    expect(js).toContain('"why"');
    expect(js).not.toMatch(/<\/script|__POPUP__|__LOGIC__|saveTo/);
    expect(() => new Script(js)).not.toThrow();
    updateForm(ctx, 'join', { popup: null });
    await publishPopups(ctx, fetchImpl);
    expect(await (await get(src)).text()).toBe('/* This pop-up is off. */');
  });

  it('refuses pop-ups that are not right', async () => {
    const { owner } = await setup();
    const good = {
      ...popup,
      formId: 'join',
      fields: [{ key: 'a', label: 'A', type: 'select', options: ['x'] }],
      consentLabel: null,
      submitLabel: 'Send',
      thankYou: 'Thanks',
    };
    expect((await owner('popups', JSON.stringify({ popups: [good] }))).status).toBe(200);
    for (const bad of [
      null,
      'x',
      { ...good, formId: '../x' },
      { ...good, when: 'never' },
      { ...good, amount: 0.5 },
      { ...good, fields: [null] },
      { ...good, fields: [{ key: 'A b', label: 'A', type: 'text' }] },
      { ...good, fields: [{ key: 'a', label: 'A', type: 'text', required: 'yes' }] },
      { ...good, fields: [{ key: 'a', label: 'A', type: 'text', showIf: { field: '"' } }] },
      { ...good, consentLabel: 5 },
    ]) {
      expect((await owner('popups', JSON.stringify({ popups: [bad] }))).status).toBe(400);
    }
    expect((await owner('popups', '{bad')).status).toBe(400);
    expect((await owner('popups', 'x'.repeat(3_200_000))).status).toBe(413);
  });
});

describe('landing pages: conditional questions and page tests', () => {
  it('runs only its own script, and only when a form needs it', async () => {
    const { ctx, get, base, fetchImpl } = await setup();
    const page = createLandingPage(ctx, { title: 'P', blocks: [{ type: 'form', formId: 'join' }] });
    setLandingPagePublished(ctx, page.id, true);
    await publishLandingPages(ctx, fetchImpl);
    const res = await get(`${base}/p/${page.slug}`);
    const csp = res.headers.get('content-security-policy') ?? '';
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1] ?? '';
    expect(csp).toContain('allow-scripts');
    const html = await res.text();
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html).toContain(`<script nonce="${nonce}">function samForm`);
    expect((await get(`${base}/p/${page.slug}`)).headers.get('content-security-policy')).not.toBe(
      csp,
    );
  });

  it('shows each visitor one version, and counts both', async () => {
    const { ctx, get, owner, base, fetchImpl } = await setup();
    const heading = (text: string) => ({ type: 'heading' as const, text });
    const page = createLandingPage(ctx, { title: 'A', blocks: [heading('First')] });
    setLandingPagePublished(ctx, page.id, true);
    startPageTest(ctx, page.id, {
      title: 'B',
      blocks: [heading('Second'), { type: 'form', formId: 'join' }],
    });
    await publishLandingPages(ctx, fetchImpl);
    const url = `${base}/p/${page.slug}`;
    const seen = { a: 0, b: 0 };
    let cookieB = '';
    for (let i = 0; i < 40; i++) {
      const res = await get(url);
      const cookie = res.headers.get('set-cookie') ?? '';
      const v = /\.([ab]);/.exec(cookie)?.[1] as 'a' | 'b';
      seen[v] += 1;
      expect(await res.text()).toContain(v === 'a' ? '<h1>First' : '<h1>Second');
      if (v === 'b') cookieB = cookie.split(';')[0] ?? '';
    }
    expect(Math.min(seen.a, seen.b)).toBeGreaterThan(0);
    const again = await get(url, { headers: { cookie: `x=1; ${cookieB}` } });
    expect(again.headers.get('set-cookie')).toBeNull();
    const html = await again.text();
    expect(html).toContain('<title>B</title>');
    const variant = /name="_variant" value="([^"]+)"/.exec(html)?.[1] ?? '';
    await get(`${base}/f/join`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        email: 'tia@mail.example',
        _page: page.slug,
        _variant: variant,
        _hp: '',
      }).toString(),
    });
    await pullRelay(ctx, fetchImpl);
    expect(listPageTests(ctx, page.id)[0]).toMatchObject({
      a: { views: seen.a, signUps: 0 },
      b: { views: seen.b + 1, signUps: 1 },
    });
    const bad = { slug: 'x', title: 'X', description: null, accent: '#000000', html: '' };
    const body = JSON.stringify({ businessName: '', pages: [{ ...bad, test: { id: 'no' } }] });
    expect((await owner('pages', body)).status).toBe(400);
  });
});
