import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  contactTimeline,
  createContact,
  createInboundWebhook,
  getRelayConnection,
  getSubscription,
  isSamError,
  pullRelay,
  relayPublicBaseUrl,
  relaySetupRequest,
  saveRelayConnection,
  saveSettings,
  signTrackingToken,
  signWebhookBody,
  saveSmsAccount,
  listChats,
  chatMessages,
  replyToChat,
  pushChatReplies,
  chatWidgetSnippet,
  sendSurvey,
  createArticle,
  setArticlePublished,
  publishHelpCentre,
  getArticle,
  surveyResults,
  twilioSignature,
  subscribe,
  findContactByEmail,
  openSealed,
  createBookingPage,
  listQuotes,
  listWaits,
  publishFormStates,
  publishReviews,
  saveReview,
  showReview,
  publishBookingPages,
  saveBookingMore,
  listBookings,
  sendBookingEmails,
  bookingCancelLink,
  type OutgoingEmail,
  createQuote,
  sendQuote,
  getQuote,
  createForm,
  createUser,
  setWorkWeek,
  setFormArchived,
  createLandingPage,
  setLandingPagePublished,
  publishLandingPages,
  landingPageStats,
  landingPageUrl,
  createTicket,
  replyToTicket,
  ticketMessages,
  findTicketByNumber,
  createPortalLink,
  revokePortalLink,
  publishPortal,
  sendPortalLink,
  sendOptInEmails,
} from '@sam/core';
import { fromBase64Url, hmacSha256Hex, seal, toBase64Url } from '../src/crypto.js';
import { handleSite, verifyToken } from '../src/site.js';
import {
  CHAT_DAYS,
  MAX_CHATS,
  MAX_CHAT_MESSAGES,
  MAX_TRACKING_ITEMS,
  SiteStore,
  type SqlLike,
  type SqlValue,
} from '../src/store.js';
import worker, { RelaySite, type Env } from '../src/worker.js';
import { makeCtx, type TestCtx } from '../../core/test/helpers.js';

const ADMIN = 'admin-token-that-is-long-enough-1234567890';
const RELAY = 'https://relay.example';

/** Cloudflare's SQL storage, played by an in-memory SQLite database. */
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

/** A fake Durable Object namespace: one RelaySite per name, like Cloudflare. */
function fakeEnv(adminToken: string | null = ADMIN): Env & { sites: Map<string, RelaySite> } {
  const sites = new Map<string, RelaySite>();
  return {
    sites,
    ...(adminToken === null ? {} : { ADMIN_TOKEN: adminToken }),
    SITES: {
      idFromName: (name: string) => name,
      get: (id: never) => {
        const name = id as string;
        let site = sites.get(name);
        if (site === undefined) {
          site = new RelaySite({ storage: { sql: memorySql() } });
          sites.set(name, site);
        }
        return { fetch: (r: Request) => site.fetch(r) };
      },
    },
  };
}

const call = (env: Env, path: string, init?: RequestInit) =>
  worker.fetch(new Request(`${RELAY}${path}`, init), env);

/** Sets up a SAM workspace and connects it to a relay, like the app's setup will. */
async function connected() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom <Florist>',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St, Springfield',
  });
  const env = fakeEnv();
  const res = await call(env, '/v1/sites', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN}` },
    body: JSON.stringify(relaySetupRequest(ctx)),
  });
  expect(res.status).toBe(201);
  const { siteId, pullKey } = (await res.json()) as { siteId: string; pullKey: string };
  const conn = saveRelayConnection(ctx, { url: `${RELAY}/`, siteId, pullKey });
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) =>
    worker.fetch(new Request(input, init), env)) as typeof fetch;
  return { ctx, env, siteId, pullKey, base: relayPublicBaseUrl(conn), fetchImpl };
}

function contactWithConsent(ctx: TestCtx) {
  const c = createContact(ctx, { email: 'ann@mail.example' });
  subscribe(ctx, c.id, { channel: 'email', basis: 'consent', source: 'form' });
  return c;
}

const types = (ctx: TestCtx, contactId: string) =>
  contactTimeline(ctx, contactId).items.map((e) => e.type);

describe('relay crypto', () => {
  it('round-trips base64url and rejects junk', () => {
    const bytes = new Uint8Array([0, 1, 250, 255, 62, 63]);
    expect(fromBase64Url(toBase64Url(bytes))).toEqual(bytes);
    expect(fromBase64Url('not base64!')).toBeNull();
    expect(fromBase64Url('a')).toBeNull();
  });

  it('checks tokens exactly like SAM signs them', async () => {
    const ctx = makeCtx();
    const key = relaySetupRequest(
      (saveSettings(ctx, {
        businessName: 'B',
        fromName: 'B',
        fromEmail: 'b@b.example',
        postalAddress: '1 Main St',
      }),
      ctx),
    ).trackingKey;
    const click = {
      kind: 'click' as const,
      contactId: 'c',
      messageId: 'm',
      url: 'https://x.example/',
    };
    const token = signTrackingToken(ctx, click);
    expect(await verifyToken(key, token)).toEqual(click);
    expect(await verifyToken('other-key', token)).toBeNull();
    expect(await verifyToken(key, 'nodot')).toBeNull();
    expect(await verifyToken(key, `${token}x`)).toBeNull();
    // Correctly signed but not a valid payload.
    const signed = async (body: string) => `${body}.${await hmacSha256Hex(key, body)}`;
    const b64 = (o: unknown) => toBase64Url(new TextEncoder().encode(JSON.stringify(o)));
    expect(await verifyToken(key, await signed('!!'))).toBeNull();
    expect(
      await verifyToken(key, await signed(toBase64Url(new TextEncoder().encode('{bad')))),
    ).toBeNull();
    expect(await verifyToken(key, await signed(b64('text')))).toBeNull();
    expect(await verifyToken(key, await signed(b64({ kind: 'open', contactId: 'c' })))).toBeNull();
    expect(
      await verifyToken(key, await signed(b64({ ...click, url: 'javascript:alert(1)' }))),
    ).toBeNull();
    expect(await verifyToken(key, await signed(b64({ ...click, url: 'not a url' })))).toBeNull();
    expect(await verifyToken(key, await signed(b64({ ...click, kind: 'other' })))).toBeNull();
  });

  it('seals so only the app can open it, and detects tampering', async () => {
    const ctx = makeCtx();
    saveSettings(ctx, {
      businessName: 'B',
      fromName: 'B',
      fromEmail: 'b@b.example',
      postalAddress: '1 Main St',
    });
    const { publicKey } = relaySetupRequest(ctx);
    const sealed = await seal(publicKey, 'hello');
    expect(openSealed(ctx, sealed)).toBe('hello');
    const flipped = fromBase64Url(sealed.ct) ?? new Uint8Array();
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    const err = (() => {
      try {
        openSealed(ctx, { ...sealed, ct: toBase64Url(flipped) });
      } catch (e) {
        return e;
      }
      return null;
    })();
    expect(isSamError(err, 'VALIDATION')).toBe(true);
    expect(() => openSealed(ctx, { v: 2 })).toThrow('Not a sealed relay item');
    expect(() => openSealed(makeCtx(), sealed)).toThrow('could not be opened');
  });
});

describe('setting a site up', () => {
  it('needs the admin token and valid details', async () => {
    const env = fakeEnv();
    const post = (auth: string | undefined, body: unknown) =>
      call(env, '/v1/sites', {
        method: 'POST',
        headers: auth === undefined ? {} : { Authorization: `Bearer ${auth}` },
        body: JSON.stringify(body),
      });
    expect((await post(undefined, {})).status).toBe(401);
    expect((await post('wrong', {})).status).toBe(401);
    expect((await post(ADMIN, { businessName: 'x' })).status).toBe(400);
    expect((await post(ADMIN, null)).status).toBe(400);
    expect(
      (
        await post(ADMIN, {
          businessName: 'x',
          trackingKey: 'k'.repeat(40),
          publicKey: { x: 'short', y: 'short' },
        })
      ).status,
    ).toBe(400);
    // No admin token configured, or one that's too short: nobody can add sites.
    for (const e of [fakeEnv(null), fakeEnv('short')]) {
      const r = await call(e, '/v1/sites', {
        method: 'POST',
        headers: { Authorization: 'Bearer short' },
        body: '{}',
      });
      expect(r.status).toBe(401);
    }
  });

  it('refuses to overwrite a site, and the app needs a business before connecting', async () => {
    const store = new SiteStore(memorySql());
    const setup = (body: unknown) =>
      handleSite({
        request: new Request('https://site/setup/abcdefghijklmnop', {
          method: 'PUT',
          body: JSON.stringify(body),
        }),
        scope: 'admin',
        path: '/setup/abcdefghijklmnop',
        store,
        now: () => new Date(),
      });
    const key = { x: 'a'.repeat(43), y: 'b'.repeat(43) };
    expect(
      (await setup({ businessName: 'B', trackingKey: 'k'.repeat(40), publicKey: key })).status,
    ).toBe(201);
    expect(
      (await setup({ businessName: 'B', trackingKey: 'k'.repeat(40), publicKey: key })).status,
    ).toBe(409);
    const wrong = await handleSite({
      request: new Request('https://site/setup/x', { method: 'GET' }),
      scope: 'admin',
      path: '/setup/x',
      store,
      now: () => new Date(),
    });
    expect(wrong.status).toBe(404);
    expect(() => relaySetupRequest(makeCtx())).toThrow('business details');
  });

  it('answers health, unknown paths, and requests that skip the Worker', async () => {
    const env = fakeEnv();
    expect((await call(env, '/health')).status).toBe(200);
    expect((await call(env, '/nope')).status).toBe(404);
    expect((await call(env, '/s/abcdefghijklmnop/t/o/x')).status).toBe(404); // no such site
    const site = new RelaySite({ storage: { sql: memorySql() } });
    expect((await site.fetch(new Request('https://site/inbox'))).status).toBe(400);
    const tooBig = await call(env, '/s/abcdefghijklmnop/f/contact', {
      method: 'POST',
      headers: { 'content-length': String(10 * 1024 * 1024) },
    });
    expect(tooBig.status).toBe(413);
  });
});

describe('opens, clicks and unsubscribes through the relay', () => {
  it('queues genuine ones, and the app saves them on its timeline', async () => {
    const { ctx, env, base, fetchImpl } = await connected();
    const c = contactWithConsent(ctx);
    const open = signTrackingToken(ctx, { kind: 'open', contactId: c.id, messageId: 'm1' });
    const click = signTrackingToken(ctx, {
      kind: 'click',
      contactId: c.id,
      messageId: 'm1',
      url: 'https://bloom.example/shop',
    });
    const unsub = signTrackingToken(ctx, { kind: 'unsubscribe', contactId: c.id, messageId: 'm1' });
    const path = (u: string) => u.slice(RELAY.length);

    const pixel = await call(env, path(`${base}/t/o/${open}`));
    expect(pixel.status).toBe(200);
    expect(pixel.headers.get('content-type')).toBe('image/gif');
    expect((await call(env, path(`${base}/t/o/forged.token`))).status).toBe(200);

    const redirect = await call(env, path(`${base}/t/c/${click}`));
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('location')).toBe('https://bloom.example/shop');
    expect((await call(env, path(`${base}/t/c/${open}`))).status).toBe(400);

    const ask = await call(env, path(`${base}/u/${unsub}`));
    expect(ask.status).toBe(200);
    expect(ask.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await ask.text()).toContain('Bloom &lt;Florist&gt;');
    expect((await call(env, path(`${base}/u/${open}`))).status).toBe(400);
    expect((await call(env, path(`${base}/u/${open}`), { method: 'POST' })).status).toBe(400);
    expect((await call(env, path(`${base}/u/${unsub}`), { method: 'DELETE' })).status).toBe(405);
    const done = await call(env, path(`${base}/u/${unsub}`), {
      method: 'POST',
      body: 'List-Unsubscribe=One-Click',
    });
    expect(done.status).toBe(200);

    // Nothing reaches SAM until the app collects it.
    expect(types(ctx, c.id)).not.toContain('email.opened');
    const result = await pullRelay(ctx, fetchImpl);
    expect(result).toEqual({ saved: 3, rejected: [] });
    expect(types(ctx, c.id)).toEqual(
      expect.arrayContaining(['email.opened', 'email.clicked', 'email.unsubscribed']),
    );
    expect(getSubscription(ctx, c.id, 'email')?.status).toBe('unsubscribed');
    // The relay forgot them, so a second pull saves nothing.
    expect(await pullRelay(ctx, fetchImpl)).toEqual({ saved: 0, rejected: [] });
  });

  it('stops queueing opens when the app hasn’t collected for a long time', () => {
    const store = new SiteStore(memorySql());
    for (let i = 0; i < MAX_TRACKING_ITEMS; i++) store.push('open', 't', 'at');
    expect(store.push('open', 't', 'at')).toBe(false);
    expect(store.push('unsubscribe', 't', 'at')).toBe(true);
  });
});

describe('double opt-in through the relay', () => {
  it('queues only a genuine, unexpired confirm click, and the app subscribes them', async () => {
    const { ctx, env, fetchImpl, base } = await connected();
    // Match the relay's real clock, so the week-long link is still fresh.
    ctx.advance(Date.now() - ctx.now().getTime());
    saveSettings(ctx, {
      businessName: 'Bloom <Florist>',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St, Springfield',
      publicBaseUrl: base,
    });
    createForm(ctx, {
      id: 'news',
      name: 'News',
      fields: [{ key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' }],
      consentLabel: 'Yes, send me emails',
      doubleOptIn: true,
    });
    const path = base.slice(RELAY.length);
    const entry = await call(env, `${path}/f/news`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=ann%40mail.example&_consent=yes',
    });
    expect(entry.status).toBe(200);
    expect((await pullRelay(ctx, fetchImpl)).saved).toBe(1);
    const ann = findContactByEmail(ctx, 'ann@mail.example');
    expect(getSubscription(ctx, ann?.id ?? '', 'email')).toBeNull();

    const sent: OutgoingEmail[] = [];
    await sendOptInEmails(ctx, {
      send: (e) => {
        sent.push(e);
        return Promise.resolve({ providerMessageId: 'p' });
      },
    });
    const link = /https:\/\/\S+\/c\/\S+/.exec(sent[0]?.text ?? '')?.[0] ?? '';
    expect(link.startsWith(base)).toBe(true);
    const ask = await call(env, link.slice(RELAY.length));
    expect(ask.status).toBe(200);
    expect(await ask.text()).toContain('Yes, send me emails');

    // Wrong kinds, forged and expired links are refused and nothing is queued.
    const unsub = signTrackingToken(ctx, { kind: 'unsubscribe', contactId: 'c', messageId: 'm' });
    const old = signTrackingToken(ctx, {
      kind: 'confirm',
      contactId: ann?.id ?? '',
      messageId: 'm',
      expiresAt: '2020-01-01T00:00:00.000Z',
    });
    for (const bad of [unsub, old, 'abc.def']) {
      expect((await call(env, `${path}/c/${bad}`)).status).toBe(400);
      expect((await call(env, `${path}/c/${bad}`, { method: 'POST' })).status).toBe(400);
    }
    // A confirm link can not be used to unsubscribe anyone.
    const token = link.slice(link.lastIndexOf('/') + 1);
    expect((await call(env, `${path}/u/${token}`, { method: 'POST' })).status).toBe(400);

    const done = await call(env, link.slice(RELAY.length), { method: 'POST' });
    expect(await done.text()).toContain('you’re confirmed');
    expect(await pullRelay(ctx, fetchImpl)).toEqual({ saved: 1, rejected: [] });
    expect(getSubscription(ctx, ann?.id ?? '', 'email')).toMatchObject({
      status: 'subscribed',
      source: 'double_opt_in',
    });
    expect(types(ctx, ann?.id ?? '')).toContain('email.confirmed');
  });

  it('drops a click the app can not use', async () => {
    const { ctx, env, fetchImpl, base } = await connected();
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const token = signTrackingToken(ctx, {
      kind: 'confirm',
      contactId: 'gone',
      messageId: 'gone',
      expiresAt: future,
    });
    expect(
      (await call(env, `${base.slice(RELAY.length)}/c/${token}`, { method: 'POST' })).status,
    ).toBe(200);
    expect((await pullRelay(ctx, fetchImpl)).rejected).toMatchObject([{ kind: 'confirm' }]);
  });
});

describe('forms and webhooks through the relay', () => {
  it('seals form entries, and the app turns them into contacts', async () => {
    const { ctx, env, siteId, fetchImpl, base } = await connected();
    const form = (body: string, headers: Record<string, string>) =>
      call(env, `${base.slice(RELAY.length)}/f/newsletter`, { method: 'POST', headers, body });
    const html = await form('email=Zed%40Mail.example&first_name=Zed&phone=bad&plan=gold', {
      'content-type': 'application/x-www-form-urlencoded',
    });
    expect(html.status).toBe(200);
    expect(await html.text()).toContain('Thank you');
    const jsonRes = await form(JSON.stringify({ message: 'no email here', n: 3 }), {
      'content-type': 'application/json',
      accept: 'application/json',
    });
    expect(jsonRes.status).toBe(202);
    expect(jsonRes.headers.get('access-control-allow-origin')).toBe('*');
    // Bots fill the hidden field; they are told it worked but nothing is kept.
    expect(
      (
        await form('email=bot%40spam.example&_hp=1', {
          'content-type': 'application/x-www-form-urlencoded',
        })
      ).status,
    ).toBe(200);
    expect((await form('x', { 'content-type': 'text/plain' })).status).toBe(400);
    expect((await form('{bad', { 'content-type': 'application/json' })).status).toBe(400);
    expect((await form('[1]', { 'content-type': 'application/json' })).status).toBe(400);
    expect(
      (await form(JSON.stringify({ a: { nested: true } }), { 'content-type': 'application/json' }))
        .status,
    ).toBe(400);
    expect(
      (
        await form(JSON.stringify({ ['k'.repeat(101)]: 'v' }), {
          'content-type': 'application/json',
        })
      ).status,
    ).toBe(400);
    expect(
      (await form(JSON.stringify({ a: 'v'.repeat(5001) }), { 'content-type': 'application/json' }))
        .status,
    ).toBe(400);
    const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`f${String(i)}`, 'v']));
    expect((await form(JSON.stringify(many), { 'content-type': 'application/json' })).status).toBe(
      400,
    );
    expect((await form('x'.repeat(33 * 1024), { 'content-type': 'application/json' })).status).toBe(
      413,
    );
    const pre = await call(env, `${base.slice(RELAY.length)}/f/newsletter`, { method: 'OPTIONS' });
    expect(pre.status).toBe(204);

    // The relay only holds sealed data: no email address in its storage.
    const inbox = await call(env, `/v1/sites/${siteId}/inbox`, {
      headers: { Authorization: `Bearer ${getRelayConnection(ctx)?.pullKey ?? ''}` },
    });
    expect(await inbox.text()).not.toContain('Mail.example');

    expect(await pullRelay(ctx, fetchImpl)).toEqual({ saved: 2, rejected: [] });
    const zed = findContactByEmail(ctx, 'zed@mail.example');
    expect(zed).toMatchObject({ firstName: null, source: 'form:newsletter' });
    expect(contactTimeline(ctx, zed?.id ?? '').items[0]).toMatchObject({
      type: 'form.submitted',
      properties: { form: 'newsletter', answers: { plan: 'gold' } },
    });
    expect(findContactByEmail(ctx, 'bot@spam.example')).toBeNull();
  });

  it('passes signed webhooks to the app, which checks the signature', async () => {
    const { ctx, env, fetchImpl, base } = await connected();
    const hook = createInboundWebhook(ctx, { name: 'Shop', eventType: 'shop.order_placed' });
    const body = JSON.stringify({ email: 'buyer@mail.example', total: 42 });
    const send = (signature: string, extra: Record<string, string> = {}, raw = body) =>
      call(env, `${base.slice(RELAY.length)}/hooks/${hook.id}`, {
        method: 'POST',
        headers: { 'x-sam-signature': signature, ...extra },
        body: raw,
      });
    expect(
      (await send(signWebhookBody(hook.secret, body), { 'x-sam-delivery': 'd1' })).status,
    ).toBe(202);
    expect(
      (await send(signWebhookBody(hook.secret, body), { 'x-sam-delivery': 'd1' })).status,
    ).toBe(202);
    expect((await send('sha256=forged')).status).toBe(202);
    expect((await send('x', {}, 'y'.repeat(65 * 1024))).status).toBe(413);
    const result = await pullRelay(ctx, fetchImpl);
    expect(result.saved).toBe(2);
    expect(result.rejected).toEqual([
      { id: 3, kind: 'hook', reason: 'Unknown webhook or bad signature' },
    ]);
    const buyer = findContactByEmail(ctx, 'buyer@mail.example');
    expect(
      contactTimeline(ctx, buyer?.id ?? '').items.filter((e) => e.type === 'shop.order_placed'),
    ).toHaveLength(1);
  });

  it('passes texts from Twilio to the app, which checks Twilio signed them', async () => {
    const { ctx, env, fetchImpl, base } = await connected();
    const token = 'f'.repeat(32);
    saveSmsAccount(ctx, {
      provider: 'twilio',
      accountSid: `AC${'a'.repeat(32)}`,
      authToken: token,
      from: '+447700900000',
    });
    const ann = createContact(ctx, { phone: '+447700900123' });
    subscribe(ctx, ann.id, { channel: 'sms', basis: 'consent', source: 'shop' });
    const url = `${base}/sms`;
    const text = (params: Record<string, string>, signature: string, extra = {}) =>
      call(env, url.slice(RELAY.length), {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-twilio-signature': signature,
          ...extra,
        },
        body: new URLSearchParams(params).toString(),
      });
    const stop = { MessageSid: 'SM1', From: '+447700900123', Body: 'STOP' };
    const res = await text(stop, twilioSignature(token, url, stop), {
      'x-sam-relay-url': 'https://evil.example/sms',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/xml');
    expect(await res.text()).toContain('<Response></Response>');
    const hi = { MessageSid: 'SM2', From: 'whatsapp:+447700900123', Body: 'Hi there' };
    await text(hi, twilioSignature(token, url, hi));
    await text({ ...hi, MessageSid: 'SM3' }, twilioSignature(token, url, hi)); // forged
    await text({ ...hi, MessageSid: 'SM4' }, '');
    const result = await pullRelay(ctx, fetchImpl);
    expect(result.saved).toBe(2);
    expect(result.rejected.map((r) => r.reason)).toEqual([
      'The text did not come from Twilio',
      'The text did not come from Twilio',
    ]);
    expect(getSubscription(ctx, ann.id, 'sms')?.status).toBe('unsubscribed');
    expect(types(ctx, ann.id)).toContain('whatsapp.received');
  });
});

describe('website chat through the relay', () => {
  it('serves the chat bubble with the business name made safe', async () => {
    const { ctx, env, base } = await connected();
    expect(chatWidgetSnippet(ctx)).toBe(`<script src="${base}/chat.js" async></script>`);
    const res = await call(env, `${base.slice(RELAY.length)}/chat.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('javascript');
    const js = await res.text();
    expect(js).toContain('var NAME = "Bloom \\u003cFlorist>";');
    expect(js).not.toContain('__NAME__');
    const pre = await call(env, `${base.slice(RELAY.length)}/chat/abc`, { method: 'OPTIONS' });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-headers')).toContain('x-chat-secret');
  });

  it('carries messages both ways and links visitors to contacts', async () => {
    const { ctx, env, base, fetchImpl, siteId, pullKey } = await connected();
    const path = `${base.slice(RELAY.length)}/chat`;
    const post = (body: unknown, raw?: string) =>
      call(env, path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: raw ?? JSON.stringify(body),
      });
    const first = await post({
      text: ' Do you deliver? ',
      email: 'Vis@Mail.example',
      name: 'Vi',
      page: 'https://bloom.example/roses',
    });
    expect(first.status).toBe(202);
    const { chat, secret } = (await first.json()) as { chat: string; secret: string };
    expect(secret.length).toBeGreaterThan(20);
    const again = await post({ chat, secret, text: 'On Sunday?' });
    expect(await again.json()).toEqual({ chat });
    expect((await post({ chat, secret: 'wrong', text: 'x' })).status).toBe(404);
    expect((await post({ chat: 'nope', secret, text: 'x' })).status).toBe(404);
    expect((await post({ chat, text: 'x' })).status).toBe(404);
    expect((await post(null, '{bad')).status).toBe(400);
    expect((await post([1])).status).toBe(400);
    expect((await post({ text: '   ' })).status).toBe(400);
    expect((await post({ text: 5 })).status).toBe(400);
    expect((await post({ text: 'x'.repeat(2001) })).status).toBe(400);
    expect((await post(null, 'x'.repeat(9000))).status).toBe(413);

    expect((await pullRelay(ctx, fetchImpl)).saved).toBe(2);
    const vis = findContactByEmail(ctx, 'vis@mail.example');
    expect(vis).toMatchObject({ firstName: 'Vi', source: 'website_chat' });
    expect(listChats(ctx)).toMatchObject([
      { id: chat, contactId: vis?.id, page: 'https://bloom.example/roses', unread: 2 },
    ]);
    expect(chatMessages(ctx, chat).map((m) => m.text)).toEqual(['Do you deliver?', 'On Sunday?']);
    expect(types(ctx, vis?.id ?? '')).toContain('chat.received');

    replyToChat(ctx, chat, 'Yes, every day!');
    expect(await pushChatReplies(ctx, fetchImpl)).toEqual({ sent: 1, failed: 0 });
    const read = (s: string | null, after = 0) =>
      call(env, `${path}/${chat}?after=${String(after)}`, {
        headers: s === null ? {} : { 'x-chat-secret': s },
      });
    const replies = (await (await read(secret)).json()) as {
      replies: { id: number; text: string }[];
    };
    expect(replies.replies).toMatchObject([{ id: 1, text: 'Yes, every day!' }]);
    expect(await (await read(secret, 1)).json()).toEqual({ replies: [] });
    expect((await read('wrong')).status).toBe(404);
    expect((await read(null)).status).toBe(404);

    // The app's own route checks what it is sent.
    const own = (body: unknown) =>
      call(env, `/v1/sites/${siteId}/chat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${pullKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await own({ chat })).status).toBe(400);
    expect((await own({ chat: 'gone', text: 'Hi' })).status).toBe(404);

    // A chat holds at most MAX_CHAT_MESSAGES messages, both ways together.
    for (let i = 3; i < MAX_CHAT_MESSAGES; i++) await post({ chat, secret, text: `m${String(i)}` });
    expect((await post({ chat, secret, text: 'one more' })).status).toBe(429);
    expect((await own({ chat, text: 'Hi' })).status).toBe(429);
    replyToChat(ctx, chat, 'Too late');
    expect(await pushChatReplies(ctx, fetchImpl)).toEqual({ sent: 0, failed: 1 });
  });

  it('forgets chats after a month and limits how many are open', () => {
    const store = new SiteStore(memorySql());
    const t0 = '2026-12-01T00:00:00.000Z';
    expect(store.createChat('old', 'h', t0)).toBe(true);
    store.addReply('old', 'hello', t0);
    const later = new Date(Date.parse(t0) + (CHAT_DAYS + 1) * 86_400_000).toISOString();
    expect(store.createChat('new', 'h', later)).toBe(true);
    expect(store.getChat('old')).toBeNull();
    expect(store.replies('old', 0)).toEqual([]);
    for (let i = 1; i < MAX_CHATS; i++) store.createChat(`c${String(i)}`, 'h', later);
    expect(store.createChat('full', 'h', later)).toBe(false);
  });
});

describe('surveys through the relay', () => {
  it('shows the answer page and passes sealed answers to the app', async () => {
    const { ctx, env, base, fetchImpl } = await connected();
    saveSettings(ctx, { publicBaseUrl: base });
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    let email = '';
    await sendSurvey(
      ctx,
      {
        send: (e) => {
          email = e.text;
          return Promise.resolve({ providerMessageId: 'p' });
        },
      },
      { contactId: ann.id, survey: 'csat' },
    );
    const link = /https:\/\/relay\.example(\S+)\?s=4/.exec(email)?.[1] ?? '';
    const page = await call(env, `${link}?s=4`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('value="4" required checked');
    expect(html).toContain('Bloom &lt;Florist&gt;');
    const post = (body: string, path = link) =>
      call(env, path, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      });
    expect(await (await post('s=9')).text()).toContain('type="radio"'); // out of range
    expect(await (await post('comment=x')).text()).toContain('type="radio"');
    expect(await (await post('s=4&comment=Quick+and+kind')).text()).toContain('Thank you');
    expect((await post('s=5')).status).toBe(200);
    const fake = `${base.slice(RELAY.length)}/r/abc.def`;
    expect((await call(env, fake)).status).toBe(400);
    expect((await post('s=1', fake)).status).toBe(400);
    expect((await call(env, `${link}?s=x`)).status).toBe(200);
    expect((await pullRelay(ctx, fetchImpl)).saved).toBe(2);
    // The second answer changed the score; the comment stays.
    expect(surveyResults(ctx, 'csat')).toMatchObject({ responses: 1, average: 5 });
  });
});

describe('the help centre on the relay', () => {
  it('shows published articles, searches them and counts votes', async () => {
    const { ctx, env, base, fetchImpl, siteId, pullKey } = await connected();
    const path = base.slice(RELAY.length);
    expect((await call(env, `${path}/help`)).status).toBe(404);
    const refunds = createArticle(ctx, {
      title: 'How do I get a refund?',
      body: 'We refund within **30 days**.',
      category: 'Orders',
    });
    const care = createArticle(ctx, { title: 'Rose care', body: 'Change the <water> daily.' });
    createArticle(ctx, { title: 'Secret draft', body: 'Not yet' });
    setArticlePublished(ctx, refunds.id, true);
    setArticlePublished(ctx, care.id, true);
    expect(await publishHelpCentre(ctx, fetchImpl)).toEqual({ articles: 2 });

    const index = await call(env, `${path}/help`);
    expect(index.headers.get('content-security-policy')).toContain('sandbox allow-forms');
    const html = await index.text();
    expect(html).toContain('Bloom &lt;Florist&gt; help centre');
    expect(html).toContain('<h2>General</h2>');
    expect(html).toContain('<h2>Orders</h2>');
    expect(html).toContain('href="help/how-do-i-get-a-refund"');
    expect(html).not.toContain('Secret draft');
    const search = await (await call(env, `${path}/help?q=refunds+days`)).text();
    expect(search).toContain('How do I get a refund?');
    expect(search).not.toContain('Rose care');
    expect(await (await call(env, `${path}/help?q=zebra`)).text()).toContain('Nothing found');
    expect(await (await call(env, `${path}/help?q=%3F%3F`)).text()).toContain('Nothing found');

    const article = await (await call(env, `${path}/help/rose-care`)).text();
    expect(article).toContain('Change the &lt;water&gt; daily.');
    expect(article).toContain('action="rose-care/vote"');
    expect((await call(env, `${path}/help/nope`)).status).toBe(404);

    const vote = (slug: string, body: string) =>
      call(env, `${path}/help/${slug}/vote`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      });
    expect(await (await vote('rose-care', 'helpful=yes')).text()).toContain('Thanks');
    await vote('rose-care', 'helpful=no');
    await vote('rose-care', 'helpful=maybe');
    await vote('nope', 'helpful=yes');
    expect((await pullRelay(ctx, fetchImpl)).saved).toBe(2);
    expect(getArticle(ctx, care.id)).toMatchObject({ helpfulYes: 1, helpfulNo: 1 });

    // The app's upload is checked.
    const put = (body: string, headers: Record<string, string> = {}) =>
      call(env, `/v1/sites/${siteId}/help`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${pullKey}`,
          'content-type': 'application/json',
          ...headers,
        },
        body,
      });
    expect((await put('{bad')).status).toBe(400);
    expect(
      (await put(JSON.stringify({ title: 'x', articles: [{ slug: 'Bad Slug' }] }))).status,
    ).toBe(400);
    expect((await put(JSON.stringify({ title: '', articles: [] }))).status).toBe(400);
    expect((await put('x'.repeat(10), { 'content-length': String(4 * 1024 * 1024) })).status).toBe(
      413,
    );
    expect((await put(JSON.stringify({ title: 'Help', articles: [] }))).status).toBe(200);
    expect(await (await call(env, `${path}/help`)).text()).not.toContain('Rose care');
  });
});

describe('landing pages on the relay', () => {
  it('shows published pages with no scripts, counts visits per campaign and traces sign-ups', async () => {
    const { ctx, env, base, fetchImpl, siteId, pullKey } = await connected();
    const path = base.slice(RELAY.length);
    createForm(ctx, {
      id: 'join',
      name: 'Join',
      fields: [{ key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' }],
    });
    const spring = createLandingPage(ctx, {
      title: 'Spring <sale>',
      description: 'Fresh tulips',
      accent: '#0f766e',
      blocks: [
        { type: 'heading', text: 'Tulips <b>half price</b>' },
        { type: 'form', formId: 'join' },
      ],
    });
    createLandingPage(ctx, { title: 'Draft', blocks: [{ type: 'divider' }] });
    expect(landingPageUrl(ctx, spring)).toBe(`${base}/p/spring-sale`);
    expect((await call(env, `${path}/p/spring-sale`)).status).toBe(404);
    setLandingPagePublished(ctx, spring.id, true);
    expect(await publishLandingPages(ctx, fetchImpl)).toEqual({ pages: 1 });

    const res = await call(
      env,
      `${path}/p/spring-sale?utm_source=Instagram&utm_campaign=spring%22x`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('content-security-policy')).toContain('sandbox allow-forms');
    const html = await res.text();
    expect(html).toContain('<title>Spring &lt;sale&gt;</title>');
    expect(html).toContain('<meta name="description" content="Fresh tulips">');
    expect(html).toContain('Tulips &lt;b&gt;half price&lt;/b&gt;');
    expect(html).toContain('background:#0f766e');
    expect(html).toContain('<input type="hidden" name="_utm_source" value="Instagram">');
    expect(html).toContain('<input type="hidden" name="_utm_campaign" value="spring&quot;x">');
    expect(html).not.toContain('<!--sam:utm-->');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('_gclid');
    // Google's id of the click on an ad goes along with the form; anything else is dropped.
    const ad = await call(env, `${path}/p/spring-sale?gclid=Cj0KCQ_a-1b2c3`);
    expect(await ad.text()).toContain('<input type="hidden" name="_gclid" value="Cj0KCQ_a-1b2c3">');
    const odd = await call(env, `${path}/p/spring-sale?gclid=%22%3E%3Cscript%3Ealert(1)`);
    expect(await odd.text()).not.toMatch(/_gclid|<script/);
    expect((await call(env, `${path}/p/draft`)).status).toBe(404);

    // Someone signs up through the form on the page.
    const form = await call(env, `${path}/f/join`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=tia%40mail.example&_page=spring-sale&_utm_source=Instagram&_utm_medium=Social&_gclid=Cj0KCQ_a-1b2c3&_hp=',
    });
    expect(form.status).toBe(200);
    expect((await pullRelay(ctx, fetchImpl)).saved).toBe(4);
    const tia = findContactByEmail(ctx, 'tia@mail.example');
    const signedUp = contactTimeline(ctx, tia?.id ?? '').items.find(
      (e) => e.type === 'form.submitted',
    );
    expect(signedUp?.properties).toMatchObject({
      page: 'spring-sale',
      utm: { source: 'instagram', medium: 'social' },
      gclid: 'Cj0KCQ_a-1b2c3',
    });
    expect(landingPageStats(ctx, spring.id)).toEqual({
      slug: 'spring-sale',
      views: 3,
      signUps: 1,
      conversion: 1 / 3,
      bySource: [
        { source: '(direct)', views: 2 },
        { source: 'instagram', views: 1 },
      ],
    });

    // The app's upload is checked.
    const put = (body: string) =>
      call(env, `/v1/sites/${siteId}/pages`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${pullKey}`, 'content-type': 'application/json' },
        body,
      });
    expect((await put('{bad')).status).toBe(400);
    expect((await put(JSON.stringify({ pages: [{ slug: 'Bad Slug' }] }))).status).toBe(400);
    expect((await put(JSON.stringify({ pages: [] }))).status).toBe(200);
    expect((await call(env, `${path}/p/spring-sale`)).status).toBe(404);
    // A page with an odd colour still shows, in the default one.
    expect(
      (
        await put(
          JSON.stringify({
            pages: [
              { slug: 'x', title: 'X', description: null, accent: 'red;}', html: '<p>x</p>' },
            ],
          }),
        )
      ).status,
    ).toBe(200);
    expect(await (await call(env, `${path}/p/x`)).text()).toContain('background:#1d4ed8');
    setFormArchived(ctx, 'join', true);
    await expect(publishLandingPages(ctx, fetchImpl)).resolves.toEqual({ pages: 1 });
  });
});

describe('the customer portal on the relay', () => {
  // Links last 30 days from the made-up clock, so the relay's clock stands still beside it.
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-03T00:00:00Z') }));
  afterEach(() => vi.useRealTimers());

  it('shows a customer only their own tickets, encrypted at rest, and takes replies', async () => {
    const { ctx, env, base, fetchImpl, siteId, pullKey } = await connected();
    const path = base.slice(RELAY.length);
    const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
    const bo = createContact(ctx, { email: 'bo@mail.example', firstName: 'Bo' });
    const t = createTicket(ctx, {
      subject: 'Wilted <roses>',
      body: 'They drooped.',
      contactId: ann.id,
    });
    replyToTicket(ctx, t.id, { body: 'Sorry! New ones on the way.', author: 'Sam' });
    replyToTicket(ctx, t.id, { body: 'SECRET internal note', internal: true, author: 'Sam' });
    createTicket(ctx, { subject: 'Bo private ticket', contactId: bo.id });

    const sent: OutgoingEmail[] = [];
    await sendPortalLink(
      ctx,
      {
        send: (e) => {
          sent.push(e);
          return Promise.resolve({ providerMessageId: 'x' });
        },
      },
      ann.id,
    );
    const url = /https:\/\/\S+\/portal\/[A-Za-z0-9_-]{43}/.exec(sent[0]?.text ?? '')?.[0] ?? '';
    expect(url.startsWith(`${base}/portal/`)).toBe(true);
    const token = url.slice(url.lastIndexOf('/') + 1);
    expect((await call(env, `${path}/portal/${token}`)).status).toBe(404);
    expect(await publishPortal(ctx, fetchImpl)).toEqual({ links: 1 });

    // The relay is sent only a hash and ciphertext.
    const uploads: string[] = [];
    const spy = ((input: string | URL | Request, init?: RequestInit) => {
      uploads.push(init?.body as string);
      return fetchImpl(input, init);
    }) as typeof fetch;
    await publishPortal(ctx, spy);
    expect(uploads[0]).not.toContain('Wilted');
    expect(uploads[0]).not.toContain(token);

    const res = await call(env, `${path}/portal/${token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toContain('sandbox allow-forms');
    const html = await res.text();
    expect(html).toContain('Hi Ann, here are your requests');
    expect(html).toContain('Wilted &lt;roses&gt;');
    expect(html).toContain('Sorry! New ones on the way.');
    expect(html).toContain('Being worked on');
    expect(html).not.toContain('SECRET');
    expect(html).not.toContain('Bo private');
    expect((await call(env, `${path}/portal/${'x'.repeat(43)}`)).status).toBe(404);

    const post = (action: string, body: string, tok = token) =>
      call(env, `${path}/portal/${tok}/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      });
    expect((await post('reply', `ticket=${String(t.number)}&text=Thanks%21`)).status).toBe(200);
    expect((await post('reply', 'ticket=99999&text=Hi')).status).toBe(400);
    expect((await post('reply', `ticket=${String(t.number)}&text=`)).status).toBe(400);
    expect((await post('new', 'subject=Card+message&text=Please+add+a+card')).status).toBe(200);
    expect((await post('new', 'subject=&text=x')).status).toBe(400);
    expect((await post('new', 'subject=a&text=b', 'y'.repeat(43))).status).toBe(404);
    expect((await pullRelay(ctx, fetchImpl)).saved).toBe(2);
    expect(ticketMessages(ctx, t.id).map((m) => m.body)).toContain('Thanks!');
    const fresh = findTicketByNumber(ctx, t.number + 2);
    expect(fresh).toMatchObject({ subject: 'Card message', contactId: ann.id, channel: 'form' });
    expect(contactTimeline(ctx, ann.id).items.map((e) => e.type)).toContain('portal.request');

    // A revoked link stops working once the portal is published again.
    revokePortalLink(ctx, createPortalLink(ctx, bo.id).id);
    expect(await publishPortal(ctx, fetchImpl)).toEqual({ links: 1 });
    const ann2 = await (await call(env, `${path}/portal/${token}`)).text();
    expect(ann2).toContain('Card message');
    // The app's upload is checked.
    const put = (body: string) =>
      call(env, `/v1/sites/${siteId}/portal`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${pullKey}`, 'content-type': 'application/json' },
        body,
      });
    expect((await put('{bad')).status).toBe(400);
    expect((await put(JSON.stringify({ entries: [{ id: 'nothex' }] }))).status).toBe(400);
    // A tampered page doesn't open.
    const hash = Array.from(
      new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))),
      (b) => b.toString(16).padStart(2, '0'),
    ).join('');
    expect(
      (
        await put(
          JSON.stringify({
            entries: [
              { id: hash, expiresAt: '2099-01-01T00:00:00Z', iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAA' },
            ],
          }),
        )
      ).status,
    ).toBe(200);
    expect((await call(env, `${path}/portal/${token}`)).status).toBe(404);
    expect((await put(JSON.stringify({ entries: [] }))).status).toBe(200);
    expect((await call(env, `${path}/portal/${token}`)).status).toBe(404);
  });
});

describe('booking pages on the relay', () => {
  it('lets a customer choose who they book and answer questions', async () => {
    const { ctx, env, base, fetchImpl } = await connected();
    saveSettings(ctx, { publicBaseUrl: base, timezone: 'Europe/London' });
    const path = base.slice(RELAY.length);
    const [sam, kim] = ['Sam <S>', 'Kim'].map((name) =>
      createUser(ctx, {
        email: `${name.slice(0, 3)}@x.com`,
        name,
        role: 'owner',
        password: 'correct horse battery',
      }),
    );
    const [samId, kimId] = [sam?.id ?? '', kim?.id ?? ''];
    const nine = { start: '09:00', end: '17:00' };
    setWorkWeek(ctx, kimId, [null, nine, null, null, null, null, null]);
    createForm(ctx, {
      id: 'about-job',
      name: 'About the job',
      fields: [
        { key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' },
        { key: 'pet', label: 'Any <pets>?', type: 'text', required: true },
      ],
    });
    createBookingPage(ctx, {
      title: 'Haircut',
      slug: 'haircut',
      durationMinutes: 60,
      hostIds: [samId, kimId],
      chooseHost: true,
      formId: 'about-job',
    });
    await publishBookingPages(ctx, fetchImpl);
    const all = await (await call(env, `${path}/book/haircut`)).text();
    expect(all).toContain('Sam &lt;S&gt;');
    expect(all).toContain('Any &lt;pets&gt;?');
    expect(all).toContain('Thursday 3 December');
    const kims = await (await call(env, `${path}/book/haircut?with=${kimId}`)).text();
    expect(kims).not.toContain('Thursday 3 December');
    const at = '2026-12-07T09:00:00.000Z';
    const post = (who: string, more = '') =>
      call(env, `${path}/book/haircut?with=${who}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `start=${encodeURIComponent(at)}&name=Ann&email=ann%40mail.example${more}`,
      });
    expect((await post(kimId)).status).toBe(400);
    expect((await post(kimId, '&q_pet=Cat')).status).toBe(200);
    // Kim is taken at once; Sam is still free at the same time.
    expect((await post(kimId, '&q_pet=Cat')).status).not.toBe(200);
    expect((await post(samId, '&q_pet=Dog')).status).toBe(200);
    expect((await pullRelay(ctx, fetchImpl)).saved).toBe(2);
    expect(listBookings(ctx).map((b) => [b.hostId, b.answers])).toEqual([
      [kimId, { 'Any <pets>?': 'Cat' }],
      [samId, { 'Any <pets>?': 'Dog' }],
    ]);
  });

  it('shows an instant price and the picked reviews', async () => {
    const { ctx, env, base, fetchImpl } = await connected();
    saveSettings(ctx, { publicBaseUrl: base });
    createForm(ctx, {
      id: 'clean',
      name: 'Cleaning',
      fields: [
        { key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' },
        { key: 'rooms', label: 'Rooms', type: 'number' },
        { key: 'extras', label: 'Extras', type: 'choices', options: ['Oven', 'Fridge'] },
      ],
      price: {
        start: 40,
        spreadPercent: 10,
        parts: [
          { field: 'rooms', is: null, amount: 20 },
          { field: 'extras', is: 'Oven', amount: 25 },
        ],
        bookingSlug: null,
      },
    });
    await publishFormStates(ctx, fetchImpl);
    const path = base.slice(RELAY.length);
    const res = await call(env, `${path}/f/clean`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=ann%40mail.example&rooms=4&extras%5B%5D=Oven&extras%5B%5D=Fridge',
    });
    expect(await res.text()).toContain('Your estimate: $131 to $160');
    expect((await pullRelay(ctx, fetchImpl)).saved).toBe(1);
    // The same sum in the app.
    expect(listQuotes(ctx, {})).toMatchObject([{ status: 'draft', totalCents: 14_500 }]);

    const r = saveReview(ctx, {
      site: 'google',
      author: 'Ann',
      stars: 4,
      body: 'Nice </script> work',
      reviewedOn: '2026-12-01',
      url: 'https://g.page/r/1',
    });
    const script = async () => (await call(env, `${path}/reviews.js`)).text();
    expect(await script()).toContain('var R = [];');
    showReview(ctx, r.id, true);
    await publishReviews(ctx, fetchImpl);
    const shown = await script();
    expect(shown).toContain('https://g.page/r/1');
    expect(shown).not.toContain('</script>');
    expect(shown).not.toContain(r.id);
  });

  it('adds services to a visit and puts people on the waiting list', async () => {
    const { ctx, env, base, fetchImpl } = await connected();
    saveSettings(ctx, { publicBaseUrl: base, timezone: 'Europe/London' });
    const p = createBookingPage(ctx, {
      title: 'Cut',
      slug: 'cut',
      durationMinutes: 60,
      availability: { days: [1, 2, 3, 4, 5], start: '09:00', end: '11:00' },
    });
    saveBookingMore(ctx, p.id, {
      addOns: [{ name: 'Colour <x>', minutes: 60, price: 30 }],
      waiting: true,
      templateId: null,
      noShowFee: 25,
      freeCancelHours: 24,
    });
    await publishBookingPages(ctx, fetchImpl);
    const url = `${base.slice(RELAY.length)}/book/cut`;
    const longer = `${url}?add=${encodeURIComponent('Colour <x>')}`;
    const plain = await (await call(env, url)).text();
    expect(plain).toContain('Colour &lt;x&gt;, 60 minutes more, $30.00');
    expect(plain).toContain('it costs $25.00');
    expect(plain).toContain('2026-12-07T10:00');
    const long = await (await call(env, longer)).text();
    expect(long).toContain('120 minutes');
    expect(long).toContain('2026-12-07T09:00');
    expect(long).not.toContain('2026-12-07T10:00');
    const post = (to: string, body: string) =>
      call(env, to, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `name=Ann&email=ann%40mail.example&${body}`,
      });
    const at = (h: string) => `start=${encodeURIComponent(`2026-12-07T${h}:00:00.000Z`)}`;
    expect((await post(longer, at('10'))).status).toBe(400);
    expect((await post(longer, at('09'))).status).toBe(200);
    // The second hour is taken with it.
    expect((await post(url, at('10'))).status).toBe(400);
    expect((await post(url, 'do=wait&wait_day=2026-01-01')).status).toBe(400);
    const listed = await post(url, 'do=wait&wait_day=2026-12-07&wait_part=morning');
    expect(await listed.text()).toContain('on the list');
    expect((await pullRelay(ctx, fetchImpl)).saved).toBe(2);
    expect(listBookings(ctx).map((b) => b.title)).toEqual(['Cut + Colour <x>']);
    expect(listWaits(ctx)).toMatchObject([{ day: '2026-12-07', part: 'morning' }]);
  });

  it('shows free times, takes bookings and cancellations, and the app saves them', async () => {
    const { ctx, env, base, fetchImpl, siteId, pullKey } = await connected();
    saveSettings(ctx, { publicBaseUrl: base, timezone: 'Europe/London' });
    const path = base.slice(RELAY.length);
    expect((await call(env, `${path}/book/intro-call`)).status).toBe(404);
    createBookingPage(ctx, {
      title: 'Intro <call>',
      slug: 'intro-call',
      durationMinutes: 30,
      description: 'A quick chat',
      location: 'Phone',
    });
    createBookingPage(ctx, {
      title: 'Closed',
      durationMinutes: 30,
      availability: { days: [0], start: '09:00', end: '09:10' },
    });
    expect(await publishBookingPages(ctx, fetchImpl)).toMatchObject({ pages: 2 });

    const pageRes = await call(env, `${path}/book/intro-call`);
    expect(pageRes.headers.get('content-security-policy')).toContain("default-src 'none'");
    const html = await pageRes.text();
    expect(html).toContain('<h1>Intro &lt;call&gt;</h1>');
    expect(html).toContain('<h2>Thursday 3 December</h2>');
    expect(html).toContain('value="2026-12-03T09:00:00.000Z" required> 09:00');
    expect(html).toContain('30 minutes · Phone · times in Europe/London');
    expect(await (await call(env, `${path}/book/closed`)).text()).toContain('no free times');

    const post = (body: string, slug = 'intro-call') =>
      call(env, `${path}/book/${slug}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      });
    const start = encodeURIComponent('2026-12-03T09:00:00.000Z');
    expect((await post(`start=${start}&email=ann%40mail.example`)).status).toBe(400);
    expect(await (await post(`start=${start}&name=Ann&email=nope`)).text()).toContain(
      'check your email',
    );
    expect(await (await post(`start=x&name=Ann&email=ann%40mail.example`)).text()).toContain(
      'just taken',
    );
    expect((await post('', 'nope')).status).toBe(404);
    expect((await post('{', 'intro-call')).status).toBe(400);
    const booked = await post(`start=${start}&name=Ann+Lee&email=ann%40mail.example&note=Weddings`);
    expect(booked.status).toBe(200);
    const done = await booked.text();
    expect(done).toContain('Thursday 3 December, 09:00');
    expect(done).toContain('ann@mail.example');
    // The time is gone at once, before the app has even collected the booking.
    expect(await (await call(env, `${path}/book/intro-call`)).text()).not.toContain(
      'value="2026-12-03T09:00:00.000Z"',
    );
    expect(await (await post(`start=${start}&name=Bo&email=bo%40mail.example`)).text()).toContain(
      'just taken',
    );

    expect((await pullRelay(ctx, fetchImpl)).saved).toBe(1);
    const b = listBookings(ctx)[0];
    if (b === undefined) throw new Error('no booking');
    expect(b).toMatchObject({
      name: 'Ann Lee',
      note: 'Weddings',
      startsAt: '2026-12-03T09:00:00.000Z',
    });
    const sent: OutgoingEmail[] = [];
    await sendBookingEmails(ctx, {
      send: (e) => {
        sent.push(e);
        return Promise.resolve({ providerMessageId: 'p' });
      },
    });
    expect(sent[0]?.calendar?.method).toBe('REQUEST');

    // Cancelling from the email link.
    const link = (bookingCancelLink(ctx, b) ?? '').slice(RELAY.length);
    expect(link).toContain('/b/');
    const ask = await call(env, link);
    expect(await ask.text()).toContain('Yes, cancel it');
    expect((await call(env, `${path}/b/abc.def`)).status).toBe(400);
    expect((await call(env, `${path}/b/abc.def`, { method: 'POST' })).status).toBe(400);
    expect(await (await call(env, link, { method: 'POST' })).text()).toContain('is cancelled');
    expect((await pullRelay(ctx, fetchImpl)).saved).toBe(1);
    expect(listBookings(ctx)[0]?.status).toBe('cancelled');
    await sendBookingEmails(ctx, {
      send: (e) => {
        sent.push(e);
        return Promise.resolve({ providerMessageId: 'p' });
      },
    });
    expect(sent[1]?.calendar?.method).toBe('CANCEL');

    // Sealed: the relay can't read who booked.
    const store = new SiteStore(memorySql());
    expect(store.bookingPage('x')).toBeNull();
    expect(store.takeSlot('x', 'y')).toBe(false);

    // The app's upload is checked.
    const put = (body: string, headers: Record<string, string> = {}) =>
      call(env, `/v1/sites/${siteId}/booking`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${pullKey}`,
          'content-type': 'application/json',
          ...headers,
        },
        body,
      });
    const okPage = {
      slug: 'p',
      title: 'P',
      description: null,
      location: null,
      durationMinutes: 30,
      slots: [{ start: '2026-12-03T09:00:00.000Z', day: 'Thursday', time: '09:00' }],
    };
    expect((await put('{bad')).status).toBe(400);
    expect((await put(JSON.stringify({ timeZone: 'UTC' }))).status).toBe(400);
    expect((await put(JSON.stringify({ timeZone: '', pages: [] }))).status).toBe(400);
    for (const bad of [
      { slug: 'Bad Slug' },
      { title: '' },
      { description: 5 },
      { location: '' },
      { durationMinutes: 1.5 },
      { durationMinutes: 0 },
      { slots: 'x' },
      { slots: [{ start: 'never', day: 'd', time: 't' }] },
      { slots: [{ start: '2026-12-03T09:00:00Z', day: '', time: 't' }] },
    ]) {
      expect(
        (await put(JSON.stringify({ timeZone: 'UTC', pages: [{ ...okPage, ...bad }] }))).status,
      ).toBe(400);
    }
    expect((await put('x'.repeat(10), { 'content-length': String(4 * 1024 * 1024) })).status).toBe(
      413,
    );
    expect(
      (
        await put(
          JSON.stringify({
            timeZone: 'UTC',
            pages: [{ ...okPage, description: 'D', location: 'L', extra: 'dropped' }],
          }),
        )
      ).status,
    ).toBe(200);
    expect((await call(env, `${path}/book/intro-call`)).status).toBe(404);
    expect(await (await call(env, `${path}/book/p`)).text()).toContain('times in UTC');
  });
});

describe('quotes through the relay', () => {
  it('shows the quote, and passes the sealed answer to the app', async () => {
    const { ctx, env, base, fetchImpl } = await connected();
    saveSettings(ctx, { publicBaseUrl: base, defaultCurrency: 'GBP' });
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    const q = createQuote(ctx, {
      title: 'Wedding <flowers>',
      contactId: ann.id,
      lines: [{ name: 'Roses', unitPrice: 45, quantity: 2 }],
    });
    let email = '';
    await sendQuote(
      ctx,
      {
        send: (e) => {
          email = e.text;
          return Promise.resolve({ providerMessageId: 'p' });
        },
      },
      q.id,
    );
    const link = /https:\/\/relay\.example(\S+\/q\/\S+)/.exec(email)?.[1] ?? '';
    const pageHtml = await (await call(env, link)).text();
    expect(pageHtml).toContain('Q-1001: Wedding &lt;flowers&gt;, £90.00');
    expect(pageHtml).toContain('value="accept"');
    const post = (body: string, path = link) =>
      call(env, path, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      });
    expect((await post('decision=accept')).status).toBe(400);
    expect(await (await post('name=Ann&decision=maybe')).text()).toContain('type your name');
    const fake = `${base.slice(RELAY.length)}/q/abc.def`;
    expect((await call(env, fake)).status).toBe(400);
    expect((await post('name=Ann&decision=accept', fake)).status).toBe(400);
    expect(await (await post('name=Ann+Lee&decision=accept&note=Lovely')).text()).toContain(
      'Thank you, Ann Lee',
    );
    expect(await (await post('name=Ann&decision=decline')).text()).toContain('declined');
    const pulled = await pullRelay(ctx, fetchImpl);
    // The first answer counts; the change of mind is refused.
    expect(pulled.saved).toBe(1);
    expect(pulled.rejected.map((r) => r.kind)).toEqual(['quote']);
    expect(getQuote(ctx, q.id)).toMatchObject({
      status: 'accepted',
      decidedBy: 'Ann Lee',
      decisionNote: 'Lovely',
    });
  });
});

describe('the app collecting its inbox', () => {
  it('needs the right key, and checks ack and config requests', async () => {
    const { env, siteId, pullKey } = await connected();
    const own = (path: string, init: RequestInit = {}, key = pullKey) =>
      call(env, `/v1/sites/${siteId}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${key}`, ...(init.headers as Record<string, string>) },
      });
    expect((await own('/inbox', {}, 'wrong')).status).toBe(401);
    expect((await call(env, `/v1/sites/${siteId}/inbox`)).status).toBe(401);
    expect((await own('/inbox', { method: 'DELETE' })).status).toBe(404);
    expect((await own('/ack', { method: 'POST', body: '{"upTo":-1}' })).status).toBe(400);
    expect((await own('/ack', { method: 'POST', body: 'nope' })).status).toBe(400);
    expect((await own('/config', { method: 'PATCH', body: '{"businessName":""}' })).status).toBe(
      400,
    );
    expect((await own('/config', { method: 'PATCH', body: 'nope' })).status).toBe(400);
    expect(
      (await own('/config', { method: 'PATCH', body: '{"businessName":" New Name "}' })).status,
    ).toBe(200);
    const page = await own('/inbox?after=abc&limit=99999');
    expect(await page.json()).toEqual({ items: [], more: false });
  });

  it('collects in pages and drops items it cannot use', async () => {
    const { ctx, env, base, fetchImpl, siteId } = await connected();
    const c = contactWithConsent(ctx);
    for (let i = 0; i < 205; i++) {
      const t = signTrackingToken(ctx, {
        kind: 'open',
        contactId: c.id,
        messageId: `m${String(i)}`,
      });
      await call(env, `${base.slice(RELAY.length)}/t/o/${t}`);
    }
    // Items a misbehaving relay might hold: a bad tracking code and broken sealed data.
    const store = (env.sites.get(siteId) as unknown as { store: SiteStore }).store;
    store.push('open', 'bad.code', new Date().toISOString());
    store.push('form', '{not json', new Date().toISOString());
    store.push('hook', JSON.stringify({ v: 1 }), new Date().toISOString());
    const result = await pullRelay(ctx, fetchImpl);
    expect(result.saved).toBe(205);
    expect(result.rejected.map((r) => r.reason)).toEqual([
      'The tracking code is not genuine',
      'A relay item is not valid JSON',
      'Not a sealed relay item',
    ]);
    const opened = ctx.db
      .prepare("SELECT count(*) AS n FROM events WHERE type = 'email.opened' AND contact_id = ?")
      .get(c.id) as { n: number };
    expect(opened.n).toBe(205);
  });

  it('stops without forgetting anything when the relay or SAM has a problem', async () => {
    const { ctx, env, base, fetchImpl } = await connected();
    const c = contactWithConsent(ctx);
    await call(
      env,
      `${base.slice(RELAY.length)}/t/o/${signTrackingToken(ctx, { kind: 'open', contactId: c.id, messageId: 'm' })}`,
    );
    const down = (() => Promise.resolve(new Response('', { status: 503 }))) as typeof fetch;
    await expect(pullRelay(ctx, down)).rejects.toThrow('The relay answered 503');
    const ackFails = ((input: string, init?: RequestInit) =>
      input.endsWith('/ack')
        ? Promise.resolve(new Response('', { status: 500 }))
        : fetchImpl(input, init)) as typeof fetch;
    await expect(pullRelay(ctx, ackFails)).rejects.toThrow('The relay answered 500');
    // Saved once even though it was collected twice.
    await pullRelay(ctx, fetchImpl);
    expect(types(ctx, c.id).filter((t) => t === 'email.opened')).toHaveLength(1);
    // An unexpected error inside SAM stops the pull before the relay forgets anything.
    await call(
      env,
      `${base.slice(RELAY.length)}/t/o/${signTrackingToken(ctx, { kind: 'open', contactId: c.id, messageId: 'm2' })}`,
    );
    ctx.db.exec(
      "DROP TRIGGER IF EXISTS never_exists; CREATE TEMP TRIGGER boom BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
    );
    await expect(pullRelay(ctx, fetchImpl)).rejects.toThrow('disk full');
    ctx.db.exec('DROP TRIGGER boom');
    expect((await pullRelay(ctx, fetchImpl)).saved).toBe(1);
    expect(() =>
      saveRelayConnection(ctx, { url: 'ftp://x', siteId: 'short', pullKey: 'k' }),
    ).toThrow();
    await expect(pullRelay(makeCtx())).rejects.toThrow('not connected');
  });
});

describe('worker errors', () => {
  it('hides unexpected errors', async () => {
    const env = fakeEnv();
    env.SITES.get = () => ({ fetch: () => Promise.reject(new Error('boom')) });
    const res = await call(env, '/s/abcdefghijklmnop/t/o/x');
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('boom');
  });
});
