import { runInNewContext } from 'node:vm';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  availableSlots,
  bookingCancelLink,
  createBookingPage,
  createForm,
  createLandingPage,
  findContactByEmail,
  formEmbedHtml,
  listBookings,
  listHeldEntries,
  publishBookingPages,
  publishFormStates,
  publishLandingPages,
  pullRelay,
  relayPublicBaseUrl,
  relaySetupRequest,
  saveRelayConnection,
  saveSettings,
  updateForm,
  websiteTracking,
} from '@sam/core';
import { FORM_LOGIC } from '../../core/src/forms/formScript.js';
import { FORM_LOGIC as RELAY_FORM_LOGIC } from '../src/formLogic.js';
import { SiteStore, VISITOR_LIMITS, type SqlLike, type SqlValue } from '../src/store.js';
import { cleanVisit, trackScript } from '../src/track.js';
import worker, { RelaySite, type Env } from '../src/worker.js';
import { makeCtx } from '../../core/test/helpers.js';

const ADMIN = 'admin-token-that-is-long-enough-1234567890';
const RELAY = 'https://relay.example';
const HOUR = 3_600_000;

function memorySql() {
  const db = new Database(':memory:');
  const sql: SqlLike = {
    exec: (query: string, ...bindings: SqlValue[]) => {
      const st = db.prepare(query);
      if (!st.reader) {
        st.run(...bindings);
        return { toArray: () => [] };
      }
      const rows = st.all(...bindings) as Record<string, SqlValue>[];
      return { toArray: () => rows };
    },
  };
  /** Everything the relay has kept, as text. */
  const dump = () =>
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
      .map((t) => JSON.stringify(db.prepare(`SELECT * FROM "${t.name}"`).all()))
      .join('\n');
  return { sql, dump };
}

afterEach(() => {
  vi.useRealTimers();
});

async function connected() {
  const ctx = makeCtx();
  // The relay reads the computer's clock; keep it with the test's.
  vi.useFakeTimers({ toFake: ['Date'], now: ctx.now() });
  const advance = (ms: number) => {
    ctx.advance(ms);
    vi.setSystemTime(ctx.now());
  };
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    timezone: 'Europe/London',
  });
  const { sql, dump } = memorySql();
  const site = new RelaySite({ storage: { sql } });
  const env: Env = {
    ADMIN_TOKEN: ADMIN,
    SITES: { idFromName: (n) => n, get: () => ({ fetch: (r) => site.fetch(r) }) },
  };
  const call = (path: string, init?: RequestInit) =>
    worker.fetch(new Request(`${RELAY}${path}`, init), env);
  const res = await call('/v1/sites', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN}` },
    body: JSON.stringify(relaySetupRequest(ctx)),
  });
  const { siteId, pullKey } = (await res.json()) as { siteId: string; pullKey: string };
  const conn = saveRelayConnection(ctx, { url: RELAY, siteId, pullKey });
  const base = relayPublicBaseUrl(conn).slice(RELAY.length);
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    timezone: 'Europe/London',
    publicBaseUrl: `${RELAY}${base}`,
  });
  const fetchImpl = ((input: string, init?: RequestInit) =>
    worker.fetch(new Request(input, init), env)) as typeof fetch;
  const post = (path: string, body: string | object, headers: Record<string, string> = {}) =>
    call(`${base}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type':
          typeof body === 'string' ? 'application/x-www-form-urlencoded' : 'application/json',
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const owner = (path: string, body: unknown) =>
    call(`/v1/sites/${siteId}${path}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${pullKey}` },
      body: JSON.stringify(body),
    });
  return { ctx, advance, call, post, owner, base, fetchImpl, dump };
}

const EMAIL = { key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' };
const at = (html: string) => /name="_at" value="([^"]+)"/.exec(html)?.[1] ?? '';

it('shows questions the same way in the app and on the relay', () => {
  expect(RELAY_FORM_LOGIC).toBe(FORM_LOGIC);
});

describe('forms online', () => {
  it('close by themselves after the last place, with the message', async () => {
    const { ctx, advance, post, owner, fetchImpl } = await connected();
    createForm(ctx, {
      id: 'ask',
      name: 'Ask',
      fields: [EMAIL],
      closeAfter: 1,
      closedMessage: 'All <full>!',
    } as never);
    expect(await publishFormStates(ctx, fetchImpl)).toEqual({ forms: 1 });
    // Two at the same moment: one gets in.
    const both = await Promise.all([
      post('/f/ask', { email: 'a@mail.example' }),
      post('/f/ask', { email: 'b@mail.example' }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 410]);
    const late = await post('/f/ask', 'email=c%40mail.example', { Accept: 'text/html' });
    expect(late.status).toBe(410);
    expect(await late.text()).toContain('All &lt;full&gt;!');
    await pullRelay(ctx, fetchImpl);
    expect(listHeldEntries(ctx)).toEqual([]);

    updateForm(ctx, 'ask', { closeAfter: null, closeOn: '2026-12-03' });
    await publishFormStates(ctx, fetchImpl);
    expect((await post('/f/ask', { email: 'd@mail.example' })).status).toBe(200);
    advance(24 * HOUR);
    expect((await post('/f/ask', { email: 'e@mail.example' })).status).toBe(410);

    const bad = { id: 'ask', left: 1, closesAt: null, message: 'x' };
    for (const f of [
      { ...bad, id: 'A B' },
      { ...bad, left: -1 },
      { ...bad, closesAt: 'soon' },
      { ...bad, message: '' },
      null,
    ]) {
      expect((await owner('/forms', { forms: [f] })).status).toBe(400);
    }
    expect((await owner('/forms', {})).status).toBe(400);
  });

  it('keep every tick of a question with several answers', async () => {
    const { ctx, post, fetchImpl } = await connected();
    const f = createForm(ctx, {
      id: 'ask',
      name: 'Ask',
      fields: [
        EMAIL,
        {
          key: 'likes',
          label: 'Likes',
          type: 'choices',
          options: ['Rose', 'Tulip'],
          newPage: true,
        },
      ],
    } as never);
    expect(formEmbedHtml(f, `${RELAY}/s/x`)).toContain('data-sam-step');
    await post('/f/ask', 'email=a%40mail.example&likes%5B%5D=Rose&likes%5B%5D=Tulip');
    await pullRelay(ctx, fetchImpl);
    const saved = ctx.db
      .prepare("SELECT properties FROM events WHERE type = 'form.submitted'")
      .get();
    expect(JSON.stringify(saved)).toMatch(/Rose.*Tulip/);
  });

  it('time how long it took themselves, and hold what a program sent', async () => {
    const { ctx, advance, call, post, base, fetchImpl } = await connected();
    createForm(ctx, {
      id: 'ask',
      name: 'Ask',
      fields: [EMAIL, { key: 'q', label: 'Q', type: 'text', newPage: true }],
    } as never);
    const p = createLandingPage(ctx, {
      title: 'Sale',
      blocks: [{ type: 'form', formId: 'ask' }],
    } as never);
    ctx.db.prepare('UPDATE landing_pages SET published = 1 WHERE id = ?').run(p.id);
    await publishLandingPages(ctx, fetchImpl);
    const page = await call(`${base}/p/${p.slug}`);
    const html = await page.text();
    expect(html).toContain('data-sam-step');
    expect(page.headers.get('content-security-policy')).toContain("script-src 'nonce-");
    const shown = at(html);
    expect(shown).not.toBe('');
    const sendAs = (email: string, extra: object) => post('/f/ask', { email, ...extra });
    await sendAs('fast@mail.example', { _at: shown, _took: '99999' });
    await sendAs('forged@mail.example', { _at: `1.${'0'.repeat(64)}` });
    await sendAs('junk@mail.example', { _at: 'junk' });
    advance(5000);
    await sendAs('person@mail.example', { _at: shown });
    await pullRelay(ctx, fetchImpl);
    expect(
      listHeldEntries(ctx)
        .map((h) => [h.email, h.reason])
        .sort(),
    ).toEqual([
      ['fast@mail.example', 'too_fast'],
      ['forged@mail.example', 'too_fast'],
      ['junk@mail.example', 'too_fast'],
    ]);
    expect(findContactByEmail(ctx, 'person@mail.example')).not.toBeNull();
  });
});

describe('limits for each visitor', () => {
  it('stop one visitor and nobody else, without keeping their address', async () => {
    const { advance, call, post, base, dump, owner } = await connected();
    const from = (ip: string, i: number) =>
      post('/f/ask', { email: `p${String(i)}@mail.example` }, { 'cf-connecting-ip': ip });
    for (let i = 0; i < VISITOR_LIMITS.form; i++) {
      expect((await from('203.0.113.77', i)).status).toBe(200);
    }
    const stopped = await from('203.0.113.77', 99);
    expect(stopped.status).toBe(429);
    expect(await stopped.text()).toContain('try again in an hour');
    expect((await from('203.0.113.78', 99)).status).toBe(200);
    expect(dump()).not.toContain('203.0.113');
    const before = dump();
    // The next hour starts from nothing, with another key.
    advance(HOUR);
    expect((await from('203.0.113.77', 100)).status).toBe(200);
    const salt = (d: string) => /visitor_salt","v":"[^ ]+ ([^"]+)/.exec(d)?.[1];
    expect(salt(before)).toBeDefined();
    expect(salt(dump())).not.toBe(salt(before));
    // Also when nobody comes by again, the hashes go.
    advance(HOUR);
    const res = await call(`${base}/status`);
    expect(res.status).toBe(404);
    expect((await owner('/forms', { forms: [] })).status).toBe(200);
  });

  it('forget the hashes once the hour is over', async () => {
    const { sql, dump } = memorySql();
    const store = new SiteStore(sql);
    const now = new Date('2026-12-03T10:30:00Z');
    store.forgetVisitors(now);
    expect(await store.allowVisitor('2001:db8:1:2:3::1', 'chat', now)).toBe(true);
    expect(await store.allowVisitor(null, 'chat', now)).toBe(true);
    store.forgetVisitors(now);
    expect(dump()).toContain('chat:');
    expect(dump()).not.toContain('2001');
    store.forgetVisitors(new Date('2026-12-03T11:00:00Z'));
    expect(dump()).not.toContain('chat:');
    expect(dump()).not.toContain('visitor_salt');
  });

  it('cover the chat, with a time check', async () => {
    const { post } = await connected();
    const say = (took: number | undefined, ip = '203.0.113.5') =>
      post(
        '/chat',
        { text: 'Hi', ...(took === undefined ? {} : { took }) },
        { 'cf-connecting-ip': ip },
      );
    expect((await say(10)).status).toBe(429);
    for (let i = 0; i < VISITOR_LIMITS.chat; i++) await say(5000);
    expect((await say(5000)).status).toBe(429);
    expect((await say(undefined, '203.0.113.6')).status).toBeLessThan(300);
  });
});

describe('bookings online', () => {
  async function yoga(extra: object = { capacity: 2 }) {
    const c = await connected();
    const page = createBookingPage(c.ctx, { title: 'Yoga', durationMinutes: 60, ...extra });
    await publishBookingPages(c.ctx, c.fetchImpl);
    const start = availableSlots(c.ctx, page.id)[0]?.start ?? '';
    const get = async () => (await c.call(`${c.base}/book/yoga`)).text();
    const book = (who: string, from = start, more: Record<string, string> = {}) =>
      c.post(
        '/book/yoga',
        new URLSearchParams({
          start: from,
          name: who,
          email: `${who}@mail.example`,
          ...more,
        }).toString(),
      );
    return { ...c, page, start, get, book };
  }

  it('fill a class to its last place, also when three press at once', async () => {
    const { ctx, get, book, start, fetchImpl } = await yoga();
    expect(await get()).toContain('(2 left)');
    const all = await Promise.all(['ann', 'bo', 'cy'].map((w) => book(w)));
    expect(all.map((r) => r.status).sort()).toEqual([200, 200, 400]);
    expect(await get()).not.toContain(start);
    await pullRelay(ctx, fetchImpl);
    expect(listBookings(ctx).map((b) => b.clash)).toEqual([false, false]);
  });

  it('close a day that has all its bookings', async () => {
    const { book, get, start } = await yoga({ dailyLimit: 1 });
    expect((await book('ann')).status).toBe(200);
    expect(await get()).not.toContain(start.slice(0, 10));
    expect(await get()).toContain('name="start"');
  });

  it('ask again after a very quick press, keeping what was typed', async () => {
    const { advance, get, book, start } = await yoga();
    const shown = at(await get());
    const quick = await book('ann', start, { _at: shown, note: 'a "note"' });
    const html = await quick.text();
    expect([quick.status, html.includes('press Book again')]).toEqual([400, true]);
    expect(html).toContain('value="ann@mail.example"');
    expect(html).toContain('a &quot;note&quot;</textarea>');
    expect(html).toContain('required checked');
    advance(3000);
    expect((await book('ann', start, { _at: at(html) })).status).toBe(200);
  });

  it('stop one visitor who books again and again', async () => {
    const { post, start } = await yoga({ capacity: 100 });
    const press = (i: number) =>
      post(
        '/book/yoga',
        new URLSearchParams({ start, name: 'x', email: `x${String(i)}@mail.example` }).toString(),
        { 'cf-connecting-ip': '203.0.113.9' },
      );
    for (let i = 0; i < VISITOR_LIMITS.booking; i++) expect((await press(i)).status).toBe(200);
    expect(await (await press(99)).text()).toContain('try again in an hour');
  });

  it('move from the customer’s link, only to a free time', async () => {
    const { ctx, call, base, book, post, page, start, fetchImpl } = await yoga({});
    await book('ann');
    await pullRelay(ctx, fetchImpl);
    await publishBookingPages(ctx, fetchImpl);
    const [b] = listBookings(ctx);
    if (b === undefined) throw new Error('no booking');
    const path = (bookingCancelLink(ctx, b) ?? '').slice(RELAY.length + base.length);
    const html = await (await call(`${base}${path}`)).text();
    expect(html).toContain('Move my booking');
    expect(html).toContain('Yes, cancel it');
    const next = availableSlots(ctx, page.id)[0]?.start ?? '';
    expect(next).not.toBe(start);
    const move = (to: string, headers = {}) =>
      post(path, new URLSearchParams({ do: 'move', start: to }).toString(), headers);
    const gone = await move(start);
    expect(gone.status).toBe(409);
    expect(await gone.text()).toContain('just taken');
    const ok = await move(next);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('We got your new time');
    expect((await move(next)).status).toBe(409);
    expect((await post('/b/forged.token', 'do=move')).status).toBe(400);
    await pullRelay(ctx, fetchImpl);
    expect(listBookings(ctx).map((x) => x.startsAt)).toEqual([next]);
    const ip = { 'cf-connecting-ip': '203.0.113.9' };
    for (let i = 0; i < VISITOR_LIMITS.booking; i++) await move(start, ip);
    expect((await move(start, ip)).status).toBe(429);
    // The cancel button still works, also once the page is gone.
    ctx.db.prepare('UPDATE booking_pages SET active = 0').run();
    await publishBookingPages(ctx, fetchImpl);
    expect(await (await call(`${base}${path}`)).text()).not.toContain('Move my booking');
    expect((await post(path, '')).status).toBe(200);
  });

  it('take only sensible places from the app', async () => {
    const { owner } = await connected();
    const slot = { start: '2026-12-04T10:00:00.000Z', day: 'Friday 4 December', time: '10:00' };
    const put = (s: object, extra: object = {}) =>
      owner('/booking', {
        timeZone: 'UTC',
        pages: [
          {
            slug: 'a',
            title: 'A',
            description: null,
            durationMinutes: 60,
            location: null,
            slots: [{ ...slot, ...s }],
            ...extra,
          },
        ],
      });
    expect((await put({ left: 3 }, { dayLeft: { 'Friday 4 December': 2 } })).status).toBe(200);
    expect((await put({ left: 0 })).status).toBe(400);
    expect((await put({}, { dayLeft: { x: -1 } })).status).toBe(400);
    expect((await put({}, { dayLeft: null })).status).toBe(400);
  });
});

describe('page visits', () => {
  const visit = {
    visitor: 'abcdef0123456789',
    url: 'https://shop.example/roses?x=1#top',
    title: 'Roses',
  };

  it('go through sealed, and never with Do Not Track', async () => {
    const { ctx, call, post, base, fetchImpl, dump } = await connected();
    const js = await call(`${base}/track.js`);
    expect(js.headers.get('content-type')).toContain('javascript');
    expect((await call(`${base}/visit`, { method: 'OPTIONS' })).status).toBe(204);
    expect((await post('/visit', visit, { DNT: '1' })).status).toBe(202);
    expect((await post('/visit', visit, { 'Sec-GPC': '1' })).status).toBe(202);
    await pullRelay(ctx, fetchImpl);
    expect(websiteTracking(ctx).visits).toBe(0);
    expect((await post('/visit', visit)).status).toBe(202);
    expect(dump()).not.toContain('shop.example');
    await pullRelay(ctx, fetchImpl);
    expect(websiteTracking(ctx)).toMatchObject({
      visits: 1,
      lastVisit: { url: 'https://shop.example/roses' },
    });
    expect((await post('/visit', { visitor: 'x' })).status).toBe(400);
    const ip = { 'cf-connecting-ip': '203.0.113.9' };
    for (let i = 0; i < VISITOR_LIMITS.visit; i++) await post('/visit', visit, ip);
    expect((await post('/visit', visit, ip)).status).toBe(429);
  });

  it('remember the ad for the form on a later page, only after a yes', () => {
    const base = 'https://relay.example/s/abc';
    const open = (kept: Map<string, string>, tab: Map<string, string>, search: string) => {
      const store = (m: Map<string, string>) => ({
        getItem: (k: string) => m.get(k) ?? null,
        setItem: (k: string, v: string) => m.set(k, v),
      });
      let submit: (e: unknown) => void = () => undefined;
      const document = {
        currentScript: { src: `${base}/track.js`, getAttribute: () => 'website' },
        addEventListener: (type: string, fn: typeof submit) => {
          if (type === 'submit') submit = fn;
        },
        createElement: () => ({}),
        title: 'Roses',
        referrer: '',
      };
      const window: { samTracking?: (yes: boolean) => void; addEventListener: () => void } = {
        addEventListener: () => undefined,
      };
      runInNewContext(trackScript(), {
        ...{ window, document, URLSearchParams, location: { search, href: 'https://a.example/' } },
        ...{ navigator: { sendBeacon: () => true }, setInterval: () => 1, clearInterval: () => 1 },
        ...{
          fetch: () => Promise.resolve(),
          localStorage: store(kept),
          sessionStorage: store(tab),
        },
        ...{ crypto: { getRandomValues: (b: Uint8Array) => b.fill(7) } },
      });
      const send = () => {
        const fields: { name?: string; value?: string }[] = [];
        submit({
          target: {
            action: `${base}/f/join`,
            querySelector: () => null,
            appendChild: (i: { name?: string }) => fields.push(i),
          },
        });
        return Object.fromEntries(
          fields.map((f): [string, string] => [f.name ?? '', f.value ?? '']),
        );
      };
      return { agree: window.samTracking, send };
    };
    const [kept, tab] = [new Map<string, string>(), new Map<string, string>()];
    const ad = '?utm_source=google&utm_campaign=spring&gclid=Cj0KCQ_a-1b2c3&other=1';
    const first = open(kept, tab, ad);
    expect(first.send()).toEqual({});
    expect(tab.size).toBe(0);
    first.agree?.(true);
    const later = open(kept, tab, '');
    expect(later.send()).toEqual({
      ...{ _utm_source: 'google', _utm_campaign: 'spring', _gclid: 'Cj0KCQ_a-1b2c3' },
      _visitor: '07'.repeat(16),
    });
  });

  it('are cleaned', () => {
    expect(cleanVisit(JSON.stringify({ ...visit, title: 5, extra: 'no' }))).toEqual({
      visitor: visit.visitor,
      url: 'https://shop.example/roses',
      title: '',
    });
    for (const bad of [null, '{', 'null', '5', JSON.stringify({ ...visit, url: 'ftp://x' })]) {
      expect(cleanVisit(bad)).toBeNull();
    }
  });
});
