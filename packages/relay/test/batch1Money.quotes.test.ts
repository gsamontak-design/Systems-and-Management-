import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as core from '@sam/core';
import {
  createContact,
  createQuote,
  getQuote,
  publishQuotePages,
  pullRelay,
  quoteLink,
  relayPublicBaseUrl,
  relaySetupRequest,
  saveRelayConnection,
  saveSettings,
  sendQuote,
  type QuotePage,
} from '@sam/core';
import * as twin from '../src/quoteChoices.js';
import { MAX_TRACKING_ITEMS, type SqlLike, type SqlValue } from '../src/store.js';
import worker, { RelaySite, type Env } from '../src/worker.js';
import { makeCtx } from '../../core/test/helpers.js';

// The records here are from December 2026: on the real clock their dates would run out.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2027-01-02T00:00:00Z') });
});

const ADMIN = 'admin-token-that-is-long-enough-1234567890';
const RELAY = 'https://relay.example';

function memorySql(): SqlLike {
  const db = new Database(':memory:');
  return {
    exec: (query: string, ...bindings: SqlValue[]) => {
      const st = db.prepare(query);
      if (st.reader) {
        const rows = st.all(...bindings) as Record<string, SqlValue>[];
        return { toArray: () => rows };
      }
      st.run(...bindings);
      return { toArray: () => [] };
    },
  };
}

async function connected() {
  const ctx = makeCtx();
  const sql = memorySql();
  const site = new RelaySite({ storage: { sql } });
  const env: Env = {
    ADMIN_TOKEN: ADMIN,
    SITES: { idFromName: (n) => n, get: () => ({ fetch: (r) => site.fetch(r) }) },
  };
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High Street',
    defaultCurrency: 'GBP',
  });
  const res = await worker.fetch(
    new Request(`${RELAY}/v1/sites`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify(relaySetupRequest(ctx)),
    }),
    env,
  );
  const { siteId, pullKey } = (await res.json()) as { siteId: string; pullKey: string };
  const conn = saveRelayConnection(ctx, { url: RELAY, siteId, pullKey });
  saveSettings(ctx, { publicBaseUrl: relayPublicBaseUrl(conn) });
  const fetchImpl = ((input: string, init?: RequestInit) =>
    worker.fetch(new Request(input, init), env)) as typeof fetch;
  const ann = createContact(ctx, { email: 'ann@mail.example' });
  const make = async (lines: core.QuoteInput['lines']) => {
    const q = createQuote(ctx, { title: 'Garden <1>', contactId: ann.id, lines });
    await sendQuote(ctx, { send: () => Promise.resolve({ providerMessageId: 'p' }) }, q.id);
    return { q, link: quoteLink(ctx, q) ?? '' };
  };
  const get = (url: string) => fetchImpl(url);
  const post = (url: string, fields: [string, string][]) =>
    fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    });
  return { ctx, sql, siteId, pullKey, fetchImpl, make, get, post };
}

const LINES: core.QuoteInput['lines'] = [
  { name: 'Design', quantity: 1, unitPrice: 1000, taxPercent: 20 },
  { name: 'Lights & bulbs', description: 'Warm', quantity: 2, unitPrice: 30, optional: true },
  { name: 'Silver', quantity: 1, unitPrice: 200, choice: 'Package' },
  { name: 'Gold', quantity: 1, unitPrice: 300, choice: 'Package' },
];

describe('a quote the customer picks from, through the relay', () => {
  it('shows the choices, updates the total, and SAM checks what comes back', async () => {
    const s = await connected();
    const { q, link } = await s.make(LINES);
    const [, lights = '', , gold = ''] = q.lines.map((l) => l.id);
    // Nothing published yet: the plain page still works.
    expect(await (await s.get(link)).text()).not.toContain('Update total');
    expect(await publishQuotePages(s.ctx, s.fetchImpl)).toEqual({ quotes: 1 });
    // The relay can't read what it keeps.
    const kept = JSON.stringify(s.sql.exec('SELECT * FROM quotes').toArray());
    expect(kept).not.toContain('Garden');
    expect(kept).not.toContain('Lights');

    const first = await (await s.get(link)).text();
    expect(first).toContain('Lights &amp; bulbs: £60.00');
    expect(first).toContain('Total: £1,400.00');
    const picks: [string, string][] = [
      ['g0', gold],
      ['pick[]', lights],
    ];
    const updated = await (
      await s.post(link, [...picks, ['name', 'Ann'], ['decision', 'update']])
    ).text();
    expect(updated).toContain('Total: £1,560.00');
    expect(updated).toContain('value="Ann"');
    // Accepting a total that was not on screen asks again instead.
    const again = await s.post(link, [
      ...picks,
      ['name', 'Ann'],
      ['shown', '140000'],
      ['decision', 'accept'],
    ]);
    expect(await again.text()).toContain('total has changed');
    expect((await pullRelay(s.ctx, s.fetchImpl)).saved).toBe(0);
    const done = await s.post(link, [
      ...picks,
      ['name', 'Ann'],
      ['shown', '156000'],
      ['decision', 'accept'],
    ]);
    expect(await done.text()).toContain('Thank you, Ann');
    expect(await pullRelay(s.ctx, s.fetchImpl)).toEqual({ saved: 1, rejected: [] });
    const saved = getQuote(s.ctx, q.id);
    expect(saved).toMatchObject({ status: 'accepted', totalCents: 156000 });
    expect(saved.lines.map((l) => l.picked)).toEqual([undefined, true, false, true]);
    // Once answered, its page is taken away.
    expect(await publishQuotePages(s.ctx, s.fetchImpl)).toEqual({ quotes: 0 });
    expect(s.sql.exec('SELECT * FROM quotes').toArray()).toEqual([]);
  });

  it('refuses an old page whose prices have changed since', async () => {
    const s = await connected();
    const { q, link } = await s.make(LINES);
    await publishQuotePages(s.ctx, s.fetchImpl);
    s.ctx.db.prepare("UPDATE line_items SET net_cents = 99999 WHERE name = 'Design'").run();
    await s.post(link, [
      ['name', 'Ann'],
      ['shown', '140000'],
      ['decision', 'accept'],
    ]);
    const pulled = await pullRelay(s.ctx, s.fetchImpl);
    expect(pulled.saved).toBe(0);
    expect(pulled.rejected[0]?.kind).toBe('quote');
    expect(getQuote(s.ctx, q.id).status).toBe('sent');
  });

  it('counts the customer opening it, but not a preview or a page fetch', async () => {
    const s = await connected();
    const { q, link } = await s.make([{ name: 'A', quantity: 1, unitPrice: 5 }]);
    const preview = await (await s.get(`${link}?preview=1`)).text();
    expect(preview).toContain('This is a preview');
    expect(preview).not.toContain('/seen');
    expect(preview).not.toContain('value="accept"');
    const res = await s.get(link);
    expect(res.headers.get('content-security-policy')).toContain("img-src 'self'");
    expect(await res.text()).toContain('/seen"');
    expect((await pullRelay(s.ctx, s.fetchImpl)).saved).toBe(0);
    const seen = await s.get(`${link}/seen`);
    expect(seen.headers.get('content-type')).toBe('image/gif');
    await s.get(`${link}/seen`);
    await s.get(`${link}x/seen`);
    expect((await pullRelay(s.ctx, s.fetchImpl)).saved).toBe(2);
    expect(getQuote(s.ctx, q.id).openedAt).not.toBeNull();
    expect(
      s.ctx.db.prepare("SELECT count(*) AS n FROM events WHERE type = 'quote.opened'").get(),
    ).toEqual({ n: 1 });
    expect(MAX_TRACKING_ITEMS).toBeGreaterThan(0);
  });

  it('takes pages only from the app, in the right form', async () => {
    const s = await connected();
    const put = (body: string, key = s.pullKey) =>
      s.fetchImpl(`${RELAY}/v1/sites/${s.siteId}/quotes`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${key}` },
        body,
      });
    expect((await put('{"entries":[]}', 'wrong')).status).toBe(401);
    expect((await put('{"entries":[{"id":"x"}]}')).status).toBe(400);
    expect(await publishQuotePages(s.ctx, s.fetchImpl)).toEqual({ quotes: 0 });
    await s.make(LINES);
    const answer = (status: number) =>
      (() => Promise.resolve(new Response('{}', { status }))) as unknown as typeof fetch;
    await expect(publishQuotePages(s.ctx, answer(404))).rejects.toThrow('too old');
    await expect(publishQuotePages(s.ctx, answer(500))).rejects.toThrow('500');
    await expect(publishQuotePages(makeCtx(), s.fetchImpl)).rejects.toThrow('not connected');
  });
});

it('the relay’s copy makes the same page as core', () => {
  const line = { description: null, quantity: 1, optional: false, picked: true, choice: null };
  const page: QuotePage = {
    label: 'Q-1: "T"',
    currency: 'GBP',
    lines: [
      { ...line, id: 'a', name: 'A <b>', cents: 123456 },
      { ...line, id: 'b', name: 'B', cents: 5, optional: true, picked: false, quantity: 2.5 },
      {
        ...line,
        id: 'c',
        name: 'C',
        description: 'x & y',
        cents: 100,
        optional: true,
        choice: 'P',
      },
      { ...line, id: 'd', name: 'D', cents: 200, optional: true, picked: false, choice: 'P' },
    ],
  };
  for (const fields of [null, {}, { g0: 'd', 'pick[]': 'b\nnope' }, { g0: 'nope' }]) {
    const picks = twin.pickedIds(page, fields);
    expect(core.pickedIds(page, fields)).toEqual(picks);
    expect(core.pickedCents(page, picks)).toBe(twin.pickedCents(page, picks));
    expect(core.choicesHtml(page, picks)).toBe(twin.choicesHtml(page, picks));
  }
  for (const currency of ['GBP', 'USD', 'EUR', 'AUD', 'CAD', 'NZD', 'INR', 'JPY', 'CHF']) {
    expect(twin.formatMoney(123456789, currency)).toBe(core.formatMoney(123456789, currency));
  }
  const only = { ...page, lines: page.lines.slice(2) };
  expect(core.choicesHtml(only, ['c'])).toBe(twin.choicesHtml(only, ['c']));
});
