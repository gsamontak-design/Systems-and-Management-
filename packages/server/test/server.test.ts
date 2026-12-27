import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  contactTimeline,
  createApiKey,
  createContact,
  createInboundWebhook,
  findContactByEmail,
  contactTopics,
  createTopic,
  getSubscription,
  recordEvent,
  saveSettings,
  signTrackingToken,
  subscribe,
  suppressionReason,
  signWebhookBody,
  surveyResults,
  createBookingPage,
  bookSlot,
  getBooking,
  createQuote,
  getQuote,
  createForm,
  submitForm,
  sendOptInEmails,
  type OutgoingEmail,
} from '@sam/core';
import { createSamServer, isLocalHost } from '../src/server.js';
import { makeCtx, type TestCtx } from '../../core/test/helpers.js';

let server: Server | undefined;

afterEach(async () => {
  const running = server;
  server = undefined;
  if (running === undefined) return;
  await new Promise<void>((resolve) => {
    running.close(() => {
      resolve();
    });
  });
});

async function start(ctx: TestCtx, maxBodyBytes?: number): Promise<string> {
  server = createSamServer({ ctx, ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }) });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

function setup() {
  const ctx = makeCtx();
  const { key } = createApiKey(ctx, { name: 'test' });
  return { ctx, key, auth: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' } };
}

const types = (ctx: TestCtx, contactId: string) =>
  contactTimeline(ctx, contactId).items.map((e) => e.type);

describe('local names only', () => {
  it('knows the names this computer goes by, and nothing else', () => {
    for (const h of [
      '127.0.0.1:4100',
      '127.0.0.1',
      'localhost:4100',
      'LOCALHOST:5173',
      '[::1]:4100',
    ]) {
      expect(isLocalHost(h)).toBe(true);
    }
    for (const h of [
      undefined,
      '',
      'attacker.example:4100',
      '127.0.0.1.attacker.example:4100',
      'localhost.attacker.example',
      '127.0.0.2:4100',
      '0.0.0.0:4100',
      'localhost:4100@evil',
    ]) {
      expect(isLocalHost(h)).toBe(false);
    }
  });
});

describe('server basics', () => {
  it('answers health, 404 and 405 with safe headers', async () => {
    const { ctx } = setup();
    const base = await start(ctx);
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
    expect(health.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    const wrong = await fetch(`${base}/v1/events`);
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get('allow')).toBe('POST');
  });
});

describe('POST /v1/events', () => {
  it('requires a valid API key', async () => {
    const { ctx } = setup();
    const base = await start(ctx);
    const res = await fetch(`${base}/v1/events`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: { code: 'UNAUTHORIZED', message: 'A valid API key is required' },
    });
    const bad = await fetch(`${base}/v1/events`, {
      method: 'POST',
      body: '{}',
      headers: { Authorization: 'Bearer sam_nope' },
    });
    expect(bad.status).toBe(401);
  });

  it('records an event for an email, creating the contact if new, once per idempotency key', async () => {
    const { ctx, auth } = setup();
    const base = await start(ctx);
    const body = JSON.stringify({
      type: 'app.trial_started',
      email: 'New@Acme.io',
      properties: { plan: 'pro' },
      idempotencyKey: 'evt-1',
    });
    const res = await fetch(`${base}/v1/events`, { method: 'POST', headers: auth, body });
    expect(res.status).toBe(201);
    const { event } = (await res.json()) as { event: { type: string; contactId: string } };
    const contact = findContactByEmail(ctx, 'new@acme.io');
    expect(contact?.source).toBe('api');
    expect(event).toMatchObject({ type: 'app.trial_started', contactId: contact?.id });
    await fetch(`${base}/v1/events`, { method: 'POST', headers: auth, body });
    expect(types(ctx, contact?.id ?? '').filter((t) => t === 'app.trial_started')).toHaveLength(1);
  });

  it('accepts a contact id or an anonymous visitor', async () => {
    const { ctx, auth } = setup();
    const base = await start(ctx);
    const c = createContact(ctx, { email: 'a@b.co' });
    const r1 = await fetch(`${base}/v1/events`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        type: 'page.viewed',
        contactId: c.id,
        occurredAt: '2026-12-02T10:00:00Z',
      }),
    });
    expect(r1.status).toBe(201);
    const r2 = await fetch(`${base}/v1/events`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ type: 'page.viewed', anonymousId: 'v1' }),
    });
    expect(r2.status).toBe(201);
  });

  it.each([
    ['not JSON', 'nope', 400],
    ['a JSON array', '[]', 400],
    ['unknown keys', JSON.stringify({ type: 'a.b', anonymousId: 'v', admin: true }), 400],
    ['a bad event type', JSON.stringify({ type: 'bad', anonymousId: 'v' }), 400],
    ['no subject', JSON.stringify({ type: 'a.b' }), 400],
    ['an unknown contact', JSON.stringify({ type: 'a.b', contactId: 'missing' }), 404],
    ['a bad email', JSON.stringify({ type: 'a.b', email: 'nope' }), 400],
  ])('rejects %s', async (_label, body, status) => {
    const { ctx, auth } = setup();
    const base = await start(ctx);
    const res = await fetch(`${base}/v1/events`, { method: 'POST', headers: auth, body });
    expect(res.status).toBe(status);
  });

  it('refuses bodies over the size limit', async () => {
    const { ctx, auth } = setup();
    const base = await start(ctx, 100);
    const body = JSON.stringify({
      type: 'a.b',
      anonymousId: 'v',
      properties: { x: 'y'.repeat(200) },
    });
    expect((await fetch(`${base}/v1/events`, { method: 'POST', headers: auth, body })).status).toBe(
      413,
    );
    const chunked = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    });
    const res = await fetch(`${base}/v1/events`, {
      method: 'POST',
      headers: auth,
      body: chunked,
      duplex: 'half',
    });
    expect(res.status).toBe(413);
  });
});

describe('POST /v1/identify', () => {
  it('creates or finds the contact and links the visitor history', async () => {
    const { ctx, key } = setup();
    recordEvent(ctx, { type: 'page.viewed', anonymousId: 'v9' });
    const base = await start(ctx);
    const res = await fetch(`${base}/v1/identify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        anonymousId: 'v9',
        email: 'sam@acme.io',
        traits: { firstName: 'Sam' },
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      contact: { id: string; firstName: string };
      linkedEvents: number;
    };
    expect(json).toMatchObject({ contact: { firstName: 'Sam' }, linkedEvents: 1 });
    expect(types(ctx, json.contact.id)).toContain('page.viewed');
    const again = await fetch(`${base}/v1/identify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: JSON.stringify({ anonymousId: 'v9', email: 'other@acme.io' }),
    });
    expect(again.status).toBe(409);
    const noKey = await fetch(`${base}/v1/identify`, { method: 'POST', body: '{}' });
    expect(noKey.status).toBe(401);
    const bad = await fetch(`${base}/v1/identify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: JSON.stringify({ email: 'x@y.co' }),
    });
    expect(bad.status).toBe(400);
  });
});

describe('email tracking', () => {
  it('records an open and always returns the pixel', async () => {
    const { ctx } = setup();
    const c = createContact(ctx, { email: 'a@b.co' });
    const base = await start(ctx);
    const token = signTrackingToken(ctx, { kind: 'open', contactId: c.id, messageId: 'm1' });
    const res = await fetch(`${base}/t/o/${token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/gif');
    expect(
      Buffer.from(await res.arrayBuffer())
        .subarray(0, 6)
        .toString(),
    ).toBe('GIF89a');
    await fetch(`${base}/t/o/${token}`);
    expect(types(ctx, c.id).filter((t) => t === 'email.opened')).toHaveLength(1);
    ctx.advance(60_000);
    await fetch(`${base}/t/o/${token}`);
    expect(types(ctx, c.id).filter((t) => t === 'email.opened')).toHaveLength(2);
    const forged = await fetch(`${base}/t/o/abc.def`);
    expect(forged.status).toBe(200);
    expect(types(ctx, c.id).filter((t) => t === 'email.opened')).toHaveLength(2);
  });

  it('records a click and redirects only to the signed URL', async () => {
    const { ctx } = setup();
    const c = createContact(ctx, { email: 'a@b.co' });
    const base = await start(ctx);
    const token = signTrackingToken(ctx, {
      kind: 'click',
      contactId: c.id,
      messageId: 'm1',
      url: 'https://acme.io/offer',
    });
    const res = await fetch(`${base}/t/c/${token}`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://acme.io/offer');
    expect(contactTimeline(ctx, c.id).items[0]).toMatchObject({
      type: 'email.clicked',
      source: 'tracking',
      properties: { messageId: 'm1', url: 'https://acme.io/offer' },
    });
    expect((await fetch(`${base}/t/c/abc.def`, { redirect: 'manual' })).status).toBe(400);
    const openToken = signTrackingToken(ctx, { kind: 'open', contactId: c.id, messageId: 'm1' });
    expect((await fetch(`${base}/t/c/${openToken}`, { redirect: 'manual' })).status).toBe(400);
  });

  it('still redirects when the contact has been deleted', async () => {
    const { ctx } = setup();
    const c = createContact(ctx, { email: 'a@b.co' });
    const base = await start(ctx);
    const token = signTrackingToken(ctx, {
      kind: 'click',
      contactId: c.id,
      messageId: 'm',
      url: 'https://acme.io/',
    });
    ctx.db.prepare('DELETE FROM contacts WHERE id = ?').run(c.id);
    const res = await fetch(`${base}/t/c/${token}`, { redirect: 'manual' });
    expect(res.status).toBe(302);
  });
});

describe('unsubscribe', () => {
  it('asks first on GET, then unsubscribes on POST (button or one-click)', async () => {
    const { ctx } = setup();
    saveSettings(ctx, {
      businessName: 'Bloom <Florist>',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
    });
    const c = createContact(ctx, { email: 'a@b.co' });
    subscribe(ctx, c.id, { channel: 'email', basis: 'consent', source: 'form' });
    const base = await start(ctx);
    const token = signTrackingToken(ctx, { kind: 'unsubscribe', contactId: c.id, messageId: 'm1' });

    const page = await fetch(`${base}/u/${token}`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    const html = await page.text();
    expect(html).toContain('Bloom &lt;Florist&gt;');
    expect(html).toContain('<form method="post">');
    expect(getSubscription(ctx, c.id, 'email')?.status).toBe('subscribed');

    const done = await fetch(`${base}/u/${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    });
    expect(done.status).toBe(200);
    expect(await done.text()).toContain('unsubscribed');
    expect(getSubscription(ctx, c.id, 'email')).toMatchObject({
      status: 'unsubscribed',
      source: 'unsubscribe link (message m1)',
    });
    expect(suppressionReason(ctx, 'email', 'a@b.co')).toBe('unsubscribed');
    // Doing it twice is fine.
    expect((await fetch(`${base}/u/${token}`, { method: 'POST' })).status).toBe(200);
  });

  it('refuses bad or wrong-kind tokens and copes with deleted contacts', async () => {
    const { ctx } = setup();
    const c = createContact(ctx, { email: 'a@b.co' });
    const base = await start(ctx);
    const open = signTrackingToken(ctx, { kind: 'open', contactId: c.id, messageId: 'm1' });
    for (const t of ['abc.def', open]) {
      const get = await fetch(`${base}/u/${t}`);
      expect(get.status).toBe(400);
      expect(await get.text()).toContain('doesn’t work');
      expect((await fetch(`${base}/u/${t}`, { method: 'POST' })).status).toBe(400);
    }
    const token = signTrackingToken(ctx, { kind: 'unsubscribe', contactId: c.id, messageId: 'm' });
    expect(await (await fetch(`${base}/u/${token}`)).text()).toContain('this sender');
    ctx.db.prepare('DELETE FROM contacts WHERE id = ?').run(c.id);
    expect((await fetch(`${base}/u/${token}`, { method: 'POST' })).status).toBe(200);
  });
});

describe('double opt-in confirm link', () => {
  it('asks first on GET, then subscribes on POST; expired or wrong links do nothing', async () => {
    const { ctx } = setup();
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
      publicBaseUrl: 'https://sam.example',
    });
    createForm(ctx, {
      id: 'news',
      name: 'News',
      fields: [{ key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' }],
      consentLabel: 'Yes',
      doubleOptIn: true,
    });
    submitForm(ctx, 'news', { email: 'a@b.co', _consent: 'yes' }, { key: 'k1' });
    const sent: OutgoingEmail[] = [];
    await sendOptInEmails(ctx, {
      send: (e) => {
        sent.push(e);
        return Promise.resolve({ providerMessageId: 'p' });
      },
    });
    const token = /\/c\/(\S+)/.exec(sent[0]?.text ?? '')?.[1] ?? '';
    const c = findContactByEmail(ctx, 'a@b.co');
    const base = await start(ctx);

    const page = await fetch(`${base}/c/${token}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Yes, send me emails');
    expect(getSubscription(ctx, c?.id ?? '', 'email')).toBeNull();
    const done = await fetch(`${base}/c/${token}`, { method: 'POST' });
    expect(await done.text()).toContain('you’re confirmed');
    expect(getSubscription(ctx, c?.id ?? '', 'email')?.source).toBe('double_opt_in');

    const unsub = signTrackingToken(ctx, { kind: 'unsubscribe', contactId: 'x', messageId: 'm' });
    for (const t of ['abc.def', unsub]) {
      expect((await fetch(`${base}/c/${t}`)).status).toBe(400);
      expect((await fetch(`${base}/c/${t}`, { method: 'POST' })).status).toBe(400);
    }
    ctx.advance(8 * 86_400_000);
    expect((await fetch(`${base}/c/${token}`)).status).toBe(400);
  });
});

describe('email preferences page', () => {
  it('lets people keep the email topics they want, or leave them all', async () => {
    const { ctx } = setup();
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
    });
    createTopic(ctx, { name: 'Newsletter', description: 'Monthly <news>' });
    createTopic(ctx, { name: 'Offers' });
    const c = createContact(ctx, { email: 'a@b.co' });
    subscribe(ctx, c.id, { channel: 'email', basis: 'consent', source: 'form' });
    const base = await start(ctx);
    const token = signTrackingToken(ctx, { kind: 'unsubscribe', contactId: c.id, messageId: 'm1' });
    const html = await (await fetch(`${base}/u/${token}`)).text();
    expect(html).toContain('Your email preferences');
    expect(html).toContain('Monthly &lt;news&gt;');
    expect(html).toContain('Unsubscribe from all');
    const saved = await fetch(`${base}/u/${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'choice=topics&topic=newsletter',
    });
    expect(await saved.text()).toContain('choices are saved');
    expect(contactTopics(ctx, c.id).map((t) => t.wanted)).toEqual([true, false]);
    expect(getSubscription(ctx, c.id, 'email')?.status).toBe('subscribed');
    expect(await (await fetch(`${base}/u/${token}`)).text()).not.toContain(
      'value="offers" checked',
    );
    await fetch(`${base}/u/${token}`, { method: 'POST' });
    expect(getSubscription(ctx, c.id, 'email')?.status).toBe('unsubscribed');
    // A link for someone since deleted shows the plain page.
    ctx.db.prepare('DELETE FROM contacts WHERE id = ?').run(c.id);
    expect(await (await fetch(`${base}/u/${token}`)).text()).toContain('Unsubscribe?');
  });
});

describe('survey answers', () => {
  it('shows the picked score, and saves only when Send is pressed', async () => {
    const { ctx } = setup();
    const c = createContact(ctx, { email: 'a@b.co' });
    const base = await start(ctx);
    const token = signTrackingToken(ctx, {
      kind: 'survey',
      contactId: c.id,
      messageId: 'm1',
      survey: 'nps',
    });
    const page = await fetch(`${base}/r/${token}?s=9`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('value="9" required checked');
    expect(html).toContain('this sender');
    expect(surveyResults(ctx, 'nps').responses).toBe(0);
    expect(await (await fetch(`${base}/r/${token}`)).text()).not.toContain('checked');
    const post = (body: string) =>
      fetch(`${base}/r/${token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
    // No score: the form again.
    expect(await (await post('comment=hi')).text()).toContain('type="radio"');
    expect(await (await post('s=&comment=hi')).text()).toContain('type="radio"');
    expect(await (await post('s=9&comment=Great+service')).text()).toContain('Thank you');
    expect(surveyResults(ctx, 'nps')).toMatchObject({ responses: 1, promoters: 1 });
    const open = signTrackingToken(ctx, { kind: 'open', contactId: c.id, messageId: 'm' });
    for (const t of [open, 'abc.def']) {
      expect((await fetch(`${base}/r/${t}`)).status).toBe(400);
      expect((await fetch(`${base}/r/${t}`, { method: 'POST' })).status).toBe(400);
    }
  });
});

describe('inbound webhooks', () => {
  it('records a signed delivery once, finding or creating the contact', async () => {
    const { ctx } = setup();
    const hook = createInboundWebhook(ctx, { name: 'Shop', eventType: 'shop.order_placed' });
    const base = await start(ctx);
    const body = JSON.stringify({ email: 'buyer@x.io', total: 49.5, items: 2 });
    const headers = {
      'X-SAM-Signature': signWebhookBody(hook.secret, body),
      'X-SAM-Delivery': 'd1',
    };
    const res = await fetch(`${base}/hooks/${hook.id}`, { method: 'POST', headers, body });
    expect(res.status).toBe(202);
    await fetch(`${base}/hooks/${hook.id}`, { method: 'POST', headers, body });
    const buyer = findContactByEmail(ctx, 'buyer@x.io');
    const orders = contactTimeline(ctx, buyer?.id ?? '', { types: ['shop.*'] }).items;
    expect(orders).toHaveLength(1);
    expect(orders[0]?.properties).toEqual({ total: 49.5, items: 2, webhookId: hook.id });
  });

  it('accepts a contact id and deliveries without an id', async () => {
    const { ctx } = setup();
    const c = createContact(ctx, { email: 'a@b.co' });
    const hook = createInboundWebhook(ctx, { name: 'Bookings', eventType: 'meeting.booked' });
    const base = await start(ctx);
    const body = JSON.stringify({ contactId: c.id, when: 'tomorrow' });
    const res = await fetch(`${base}/hooks/${hook.id}`, {
      method: 'POST',
      headers: { 'X-SAM-Signature': signWebhookBody(hook.secret, body) },
      body,
    });
    expect(res.status).toBe(202);
    expect(types(ctx, c.id)).toContain('meeting.booked');
  });

  it('refuses unsigned, wrongly signed and subject-less deliveries', async () => {
    const { ctx } = setup();
    const hook = createInboundWebhook(ctx, { name: 'Shop', eventType: 'shop.order_placed' });
    const base = await start(ctx);
    const body = JSON.stringify({ email: 'a@b.co' });
    expect((await fetch(`${base}/hooks/${hook.id}`, { method: 'POST', body })).status).toBe(401);
    const wrong = await fetch(`${base}/hooks/${hook.id}`, {
      method: 'POST',
      headers: { 'X-SAM-Signature': signWebhookBody('nope', body) },
      body,
    });
    expect(wrong.status).toBe(401);
    const noSubject = JSON.stringify({ total: 1 });
    const res = await fetch(`${base}/hooks/${hook.id}`, {
      method: 'POST',
      headers: { 'X-SAM-Signature': signWebhookBody(hook.secret, noSubject) },
      body: noSubject,
    });
    expect(res.status).toBe(400);
  });
});

describe('unexpected errors', () => {
  it('returns a generic 500 without internal details', async () => {
    const { ctx, auth } = setup();
    const base = await start(ctx);
    ctx.db.exec('DROP TRIGGER events_append_only; DROP TABLE identities; DROP TABLE events;');
    const res = await fetch(`${base}/v1/events`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ type: 'a.b', anonymousId: 'v' }),
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: { code: 'INTERNAL', message: 'Something went wrong' },
    });
  });
});

describe('booking cancel links', () => {
  it('asks first, then cancels the booking', async () => {
    const { ctx } = setup();
    createBookingPage(ctx, { title: 'Call', durationMinutes: 30 });
    const b = bookSlot(ctx, {
      page: 'call',
      start: '2026-12-03T09:00:00Z',
      name: 'Ann',
      email: 'ann@mail.example',
    });
    const token = signTrackingToken(ctx, {
      kind: 'booking',
      contactId: b.contactId ?? '',
      messageId: b.id,
    });
    const base = await start(ctx);
    expect(await (await fetch(`${base}/b/${token}`)).text()).toContain('Yes, cancel it');
    expect(getBooking(ctx, b.id).status).toBe('confirmed');
    expect((await fetch(`${base}/b/abc.def`)).status).toBe(400);
    expect((await fetch(`${base}/b/abc.def`, { method: 'POST' })).status).toBe(400);
    expect(await (await fetch(`${base}/b/${token}`, { method: 'POST' })).text()).toContain(
      'is cancelled',
    );
    expect(getBooking(ctx, b.id).status).toBe('cancelled');
  });
});

describe('quote answers', () => {
  it('asks for a name, then records the decision once', async () => {
    const { ctx } = setup();
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
    });
    const c = createContact(ctx, { email: 'a@b.co' });
    const q = createQuote(ctx, {
      title: 'Flowers',
      contactId: c.id,
      currency: 'USD',
      lines: [{ name: 'Roses', unitPrice: 10, quantity: 1 }],
    });
    ctx.db.prepare("UPDATE quotes SET status = 'sent' WHERE id = ?").run(q.id);
    const token = signTrackingToken(ctx, { kind: 'quote', contactId: c.id, messageId: q.id });
    const base = await start(ctx);
    const shown = await (await fetch(`${base}/q/${token}`)).text();
    expect(shown).toContain('Q-1001: Flowers');
    expect(shown).toContain('Total: $10.00');
    expect((await fetch(`${base}/q/abc.def`)).status).toBe(400);
    expect((await fetch(`${base}/q/abc.def`, { method: 'POST' })).status).toBe(400);
    const post = (body: string) =>
      fetch(`${base}/q/${token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
    expect((await post('decision=accept')).status).toBe(400);
    expect((await post('name=Ann')).status).toBe(400);
    expect(await (await post('name=Ann&decision=decline')).text()).toContain('declined');
    expect(getQuote(ctx, q.id).status).toBe('declined');
    const again = await post('name=Ann&decision=accept');
    expect(again.status).toBe(409);
    expect(await again.text()).toContain('declined');
    const q2 = createQuote(ctx, {
      title: 'More',
      contactId: c.id,
      currency: 'USD',
      lines: [{ name: 'Roses', unitPrice: 10, quantity: 1 }],
    });
    ctx.db.prepare("UPDATE quotes SET status = 'sent' WHERE id = ?").run(q2.id);
    const t2 = signTrackingToken(ctx, { kind: 'quote', contactId: c.id, messageId: q2.id });
    const yes = await fetch(`${base}/q/${t2}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'name=Ann&decision=accept',
    });
    expect(await yes.text()).toContain('Thank you, Ann');
  });
});
