import { describe, expect, it, vi } from 'vitest';
import {
  builtInActions,
  createProduct,
  createWorkflow,
  setHookReplies,
  setWorkflowStatus,
  getSettings,
  relayPublicBaseUrl,
  getRelayConnection,
  saveRelayConnection,
  saveSettings,
  type Dns,
} from '@sam/core';
import { NOT_IN_PRACTICE } from '../src/practice.js';
import { createHookReplies } from '../src/hookReplies.js';
import type { AppOptions } from '../src/api.js';
import { owner, teammate } from './kit.js';

const KEY = 'k'.repeat(24);
const SITE = 's'.repeat(20);
const RELAY = 'https://relay.example';
const CLOSED = {
  on: false,
  facts: false,
  booking: false,
  quote: false,
  lookup: false,
  support: false,
  perDay: 10,
  about: '',
  phone: '',
  email: '',
  website: '',
  address: false,
  hours: false,
  prices: false,
  productIds: [],
};
const address = (url: Parameters<typeof fetch>[0]) =>
  url instanceof Request ? url.url : String(url);
const connect = (ctx: Parameters<typeof saveRelayConnection>[0]) =>
  saveRelayConnection(ctx, { url: RELAY, siteId: SITE, pullKey: KEY });
const answers = (status: number, body = '{"items":[],"visits":[]}') =>
  vi.fn<typeof fetch>(() => Promise.resolve(new Response(body, { status })));

describe('the front door for AI assistants', () => {
  it('is the owner’s to open, and only with a relay and a mailbox where needed', async () => {
    const reach = answers(200);
    const { ctx, ok, call, base } = await owner({ fetch: reach });
    createProduct(ctx, { name: 'Roses', unitPrice: 20, currency: 'GBP' });
    const state = await ok<{ door: { on: boolean }; relay: boolean; products: unknown[] }>(
      'aiDoor',
    );
    expect(state).toMatchObject({ door: { on: false }, relay: false });
    expect(state.products.length).toBeGreaterThan(0);
    const open = { ...CLOSED, on: true, facts: true };
    expect((await call('saveAiDoor', { door: open })).body.error?.message).toContain('relay');
    connect(ctx);
    expect(
      (await call('saveAiDoor', { door: { ...open, lookup: true } })).body.error?.message,
    ).toContain('email');
    expect(await ok('saveAiDoor', { door: open })).toMatchObject({ problem: null });
    expect(reach).toHaveBeenCalledOnce();
    expect(await ok('assistantAsks')).toEqual([]);
    expect(await ok('aiVisitReport', { days: 7 })).toMatchObject({ days: 7, requests: [] });
    expect(
      (await call('decideAssistantAsk', { id: 'none', approve: true })).status,
    ).toBeGreaterThanOrEqual(400);

    const admin = await teammate(ctx, base, 'admin');
    expect(await admin('saveAiDoor', { door: CLOSED })).toBe(403);
    expect(await admin('setHookReplies', { on: true })).toBe(403);
    expect(await admin('setOwnAddress', { address: 'go.example.com' })).toBe(403);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('closeAiDoor')).toBe(403);
    expect(await viewer('decideAssistantAsk', { id: 'x', approve: true })).toBe(403);
  });

  it('closes here even when the relay can’t be told, and says so', async () => {
    const app: AppOptions = { fetch: answers(200) };
    const { ctx, ok } = await owner(app);
    connect(ctx);
    await ok('saveAiDoor', { door: { ...CLOSED, on: true, facts: true } });
    app.fetch = () => Promise.reject(new TypeError('offline'));
    expect(await ok('closeAiDoor')).toMatchObject({
      door: { on: false },
      problem: 'The online relay could not be reached.',
    });
    expect(await ok('aiDoor')).toMatchObject({ door: { on: false } });
  });

  it('stays out of practice copies', () => {
    for (const op of ['saveAiDoor', 'setHookReplies', 'checkOwnAddress', 'setOwnAddress']) {
      expect(NOT_IN_PRACTICE.has(op), op).toBe(true);
    }
  });
});

describe('one’s own web address', () => {
  const dns = (v4: () => Promise<string[]>): Dns => ({
    resolveTxt: () => Promise.resolve([]),
    resolveMx: () => Promise.resolve([]),
    resolve4: v4,
    resolve6: () => Promise.reject(Object.assign(new Error('none'), { code: 'ENODATA' })),
  });
  const there = dns(() => Promise.resolve(['93.184.216.34']));

  it('is used in links only after it works, and can be taken back', async () => {
    const asked: { url: string; auth: string | null }[] = [];
    const reach: typeof fetch = (url, init) => {
      asked.push({
        url: address(url),
        auth: new Headers(init?.headers).get('authorization'),
      });
      return Promise.resolve(new Response('the chat script'));
    };
    const { ctx, ok } = await owner({ fetch: reach, dns: there });
    connect(ctx);
    saveSettings(ctx, { publicBaseUrl: `${RELAY}/s/${SITE}` });
    expect(await ok('checkOwnAddress', { address: 'https://Go.Bloom.example/' })).toMatchObject({
      ok: true,
      host: 'go.bloom.example',
    });
    expect(await ok('relay')).toMatchObject({ address: `${RELAY}/s/${SITE}` });
    expect(await ok('setOwnAddress', { address: 'go.bloom.example' })).toMatchObject({ ok: true });
    // The new name may belong to anybody: it never sees a key.
    expect(asked.filter((a) => a.url.includes('go.bloom'))).toHaveLength(2);
    expect(asked.every((a) => a.auth === null)).toBe(true);
    const own = `https://go.bloom.example/s/${SITE}`;
    expect(await ok('relay')).toMatchObject({ address: own, own: 'https://go.bloom.example' });
    expect(getSettings(ctx)?.publicBaseUrl).toBe(own);

    // Another relay would not answer at this name.
    saveRelayConnection(ctx, { url: 'https://other.example', siteId: SITE, pullKey: KEY });
    const other = getRelayConnection(ctx);
    expect(other === null ? null : relayPublicBaseUrl(other)).toBe(
      `https://other.example/s/${SITE}`,
    );
    connect(ctx);

    await ok('clearOwnAddress');
    expect(await ok('relay')).toMatchObject({ address: `${RELAY}/s/${SITE}` });
    expect(getSettings(ctx)?.publicBaseUrl).toBe(`${RELAY}/s/${SITE}`);
  });

  it('says what is not right yet', async () => {
    const app: AppOptions = { fetch: answers(200, 'x'), dns: there };
    const { ctx, ok, call } = await owner(app);
    const look = async () => {
      const r = await ok<{ ok: boolean; steps: { says: string }[] }>('setOwnAddress', {
        address: 'go.bloom.example',
      });
      expect(r.ok).toBe(false);
      return r.steps.at(-1)?.says;
    };
    expect((await call('checkOwnAddress', { address: 'go.bloom.example' })).status).toBe(409);
    connect(ctx);
    expect((await call('checkOwnAddress', { address: 'not a name' })).status).toBe(400);
    expect((await call('checkOwnAddress', { address: 'relay.example' })).status).toBe(400);
    app.dns = dns(() => Promise.reject(Object.assign(new Error('none'), { code: 'ENOTFOUND' })));
    expect(await look()).toContain('not in the internet’s address book yet');
    app.dns = {
      ...there,
      resolve4: () => Promise.reject(new Error('timeout')),
      resolve6: () => Promise.reject(new Error('timeout')),
    };
    expect(await look()).toContain('did not answer');
    app.dns = there;
    app.fetch = answers(500);
    expect(await look()).toContain('Your online relay did not answer');
    const only =
      (own: () => Promise<Response>): typeof fetch =>
      (url) =>
        address(url).startsWith(RELAY) ? Promise.resolve(new Response('ours')) : own();
    app.fetch = only(() => Promise.reject(new TypeError('no certificate')));
    expect(await look()).toContain('Nothing answers safely');
    app.fetch = only(() => Promise.resolve(new Response('somebody else')));
    expect(await look()).toContain('is not your online relay');
    // A name that leads into the office network is never opened.
    app.dns = dns(() => Promise.resolve(['192.168.1.1']));
    app.fetch = only(() => Promise.resolve(new Response('ours')));
    expect(await look()).toContain('Nothing answers safely');
    expect(await ok('relay')).not.toHaveProperty('own');
  });
});

describe('replies to webhooks through the relay', () => {
  it('is switched on by the owner and shown', async () => {
    const { ctx, ok } = await owner({ fetch: answers(200) });
    connect(ctx);
    expect(await ok('inboundWebhooks')).toMatchObject({ relayReplies: false });
    await ok('setHookReplies', { on: true });
    expect(await ok('inboundWebhooks')).toMatchObject({ relayReplies: true });
  });

  it('asks nothing while it is off or stopped', async () => {
    const { ctx } = await owner();
    const reach = answers(200);
    const it = createHookReplies({
      ctx,
      registry: { list: () => [] } as never,
      fetch: reach,
      onError: () => undefined,
    });
    it.sync();
    it.stop();
    it.sync();
    await Promise.resolve();
    expect(reach).not.toHaveBeenCalled();
  });

  it('answers each webhook the relay hands over, and reports what goes wrong here', async () => {
    const { ctx } = await owner();
    connect(ctx);
    await setHookReplies(ctx, true, answers(200));
    const registry = builtInActions();
    const wf = createWorkflow(ctx, registry, {
      name: 'Answer',
      definition: {
        trigger: { type: 'event', eventType: 'shop.order_placed' },
        entry: 'r',
        nodes: [
          {
            id: 'r',
            type: 'action',
            action: 'reply_to_webhook',
            params: { type: 'text', body: 'ok' },
            next: null,
          },
        ],
      },
    });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    const told: string[] = [];
    let rounds = 0;
    const reach: typeof fetch = (url, init) => {
      if (address(url).endsWith('/answer')) {
        told.push(init?.body as string);
        // The second time even the answer can't be handed in.
        return told.length === 2
          ? Promise.reject(new TypeError('offline'))
          : Promise.resolve(new Response('{}'));
      }
      rounds += 1;
      const item = { id: rounds, kind: 'hook', at: '2026-12-03T09:00:00Z', data: '{}' };
      return rounds > 2
        ? Promise.reject(new TypeError('offline'))
        : Promise.resolve(new Response(JSON.stringify({ items: [item] })));
    };
    const errors: unknown[] = [];
    const loop = createHookReplies({
      ctx,
      registry,
      fetch: reach,
      onError: (e) => errors.push(e),
    });
    loop.sync();
    loop.sync();
    await vi.waitFor(() => {
      expect(errors).toHaveLength(1);
    });
    // Neither was sealed for this business, so both senders get the usual answer.
    expect(told.map((t) => JSON.parse(t) as unknown)).toEqual([
      { id: 1, reply: null },
      { id: 2, reply: null },
    ]);
    expect(rounds).toBe(3);
    loop.stop();
  });
});
