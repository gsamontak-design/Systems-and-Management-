import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import { eraseContact } from '../src/crm/privacy.js';
import { recordEvent } from '../src/events/events.js';
import {
  createOutgoingWebhook,
  deleteOutgoingWebhook,
  getOutgoingWebhook,
  listOutgoingWebhooks,
  listWebhookDeliveries,
  runOutgoingWebhooks,
  setOutgoingWebhookDisabled,
  signOutgoingWebhook,
  testOutgoingWebhook,
  updateOutgoingWebhook,
} from '../src/events/outgoingWebhooks.js';
import { hmacSha256 } from '../src/security/secrets.js';
import { listNotifications } from '../src/team/notifications.js';
import { createFirstOwner } from '../src/team/users.js';
import { makeCtx, type TestCtx } from './helpers.js';

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** A pretend internet: records each post and answers with the next status (default 200). */
function net(statuses: number[] = []) {
  const sent: Sent[] = [];
  const fetch = ((url: URL, init: RequestInit) => {
    sent.push({
      url: url.toString(),
      headers: init.headers as Record<string, string>,
      body: init.body as string,
    });
    return Promise.resolve(new Response('ok', { status: statuses.shift() ?? 200 }));
  }) as unknown as typeof globalThis.fetch;
  const lookup = (host: string) =>
    Promise.resolve(host === 'inside.example' ? ['192.168.1.5'] : ['93.184.215.14']);
  return { sent, deps: { fetch, lookup } };
}

function setup() {
  const ctx = makeCtx();
  const ann = createContact(ctx, { email: 'ann@bloom.example', firstName: 'Ann' });
  const order = (type = 'shop.order_placed', contactId = ann.id) =>
    recordEvent(ctx, { type, contactId, properties: { total: 40 } });
  return { ctx, ann, order };
}

const hookFor = (ctx: TestCtx, events = ['shop.*'], url = 'https://hooks.example/sam') =>
  createOutgoingWebhook(ctx, { name: 'Shop', url, events });

describe('outgoing webhooks: setting up', () => {
  it('checks the address and the event patterns', () => {
    const { ctx } = setup();
    expect(() => hookFor(ctx, ['shop.*'], 'http://hooks.example')).toThrow(/https/);
    expect(() => hookFor(ctx, [])).toThrow(/at least one event/);
    expect(() => hookFor(ctx, ['Shop Order'])).toThrow(/deal.won/);
    expect(() =>
      createOutgoingWebhook(ctx, { name: '', url: 'https://a.example', events: ['a.b'] }),
    ).toThrow();
    const hook = hookFor(ctx, ['deal.won', 'contact.*']);
    expect(hook.secret).toMatch(/^whsec_/);
    expect(hook.events).toEqual(['deal.won', 'contact.*']);
    expect(listOutgoingWebhooks(ctx)).toHaveLength(1);
  });

  it('can be changed, turned off and on, and deleted', () => {
    const { ctx } = setup();
    const hook = hookFor(ctx);
    expect(updateOutgoingWebhook(ctx, hook.id, { name: 'Orders' })).toMatchObject({
      name: 'Orders',
      url: hook.url,
    });
    expect(() => updateOutgoingWebhook(ctx, hook.id, { url: 'ftp://x.example' })).toThrow();
    expect(setOutgoingWebhookDisabled(ctx, hook.id, true).disabledAt).not.toBeNull();
    expect(setOutgoingWebhookDisabled(ctx, hook.id, false).disabledAt).toBeNull();
    expect(deleteOutgoingWebhook(ctx, hook.id)).toEqual({ deleted: true });
    expect(() => getOutgoingWebhook(ctx, hook.id)).toThrow(/not found/i);
    expect(() => listWebhookDeliveries(ctx, hook.id)).toThrow(/not found/i);
  });
});

describe('outgoing webhooks: sending', () => {
  it('posts matching events from after it was made, signed with its secret', async () => {
    const { ctx, ann, order } = setup();
    order(); // before the hook: not sent
    const hook = hookFor(ctx);
    const { sent, deps } = net();
    const placed = order();
    order('deal.won'); // doesn't match
    expect(await runOutgoingWebhooks(ctx, deps)).toEqual({ queued: 1, tried: 1 });
    expect(sent).toHaveLength(1);
    const [post] = sent;
    expect(post?.url).toBe('https://hooks.example/sam');
    const body = JSON.parse(post?.body ?? '{}') as Record<string, unknown>;
    expect(body).toMatchObject({
      event: { id: placed.id, type: 'shop.order_placed', properties: { total: 40 } },
      contact: { id: ann.id, email: 'ann@bloom.example', firstName: 'Ann' },
    });
    const ts = String(Math.floor(ctx.now().getTime() / 1000));
    expect(post?.headers).toMatchObject({
      'X-SAM-Event': 'shop.order_placed',
      'X-SAM-Timestamp': ts,
      'X-SAM-Signature': `sha256=${hmacSha256(hook.secret, `${ts}.${post?.body ?? ''}`)}`,
    });
    expect(listWebhookDeliveries(ctx, hook.id)[0]).toMatchObject({
      status: 'sent',
      attempts: 1,
      responseStatus: 200,
    });
    // Nothing new: nothing more is sent.
    expect(await runOutgoingWebhooks(ctx, deps)).toEqual({ queued: 0, tried: 0 });
  });

  it('does nothing before any hook was made', async () => {
    const { ctx, order } = setup();
    order();
    expect(await runOutgoingWebhooks(ctx, net().deps)).toEqual({ queued: 0, tried: 0 });
  });

  it('signs "<timestamp>.<body>"', () => {
    const at = new Date(1_700_000_000_000);
    expect(signOutgoingWebhook('s', '{}', at)).toEqual({
      'X-SAM-Timestamp': '1700000000',
      'X-SAM-Signature': `sha256=${hmacSha256('s', '1700000000.{}')}`,
    });
  });

  it('tries again later with growing waits, then gives up', async () => {
    const { ctx, order } = setup();
    const hook = hookFor(ctx);
    const { sent, deps } = net([500, 302, 500, 500, 500, 500]);
    order();
    await runOutgoingWebhooks(ctx, deps);
    expect(listWebhookDeliveries(ctx, hook.id)[0]).toMatchObject({
      status: 'pending',
      attempts: 1,
      responseStatus: 500,
      error: 'hooks.example answered 500',
    });
    await runOutgoingWebhooks(ctx, deps); // not due yet
    expect(sent).toHaveLength(1);
    for (const minutes of [1, 5, 30, 120, 480]) {
      ctx.advance(minutes * 60_000);
      await runOutgoingWebhooks(ctx, deps);
    }
    expect(sent).toHaveLength(6);
    expect(listWebhookDeliveries(ctx, hook.id)[0]).toMatchObject({ status: 'failed', attempts: 6 });
    expect(getOutgoingWebhook(ctx, hook.id).failuresInRow).toBe(6);
    // A success starts the count again.
    order();
    await runOutgoingWebhooks(ctx, deps);
    expect(getOutgoingWebhook(ctx, hook.id).failuresInRow).toBe(0);
  });

  it('never calls private or local network addresses', async () => {
    const { ctx, order } = setup();
    const inside = hookFor(ctx, ['shop.*'], 'https://inside.example/hook');
    const local = hookFor(ctx, ['shop.*'], 'https://127.0.0.1/hook');
    const { sent, deps } = net();
    order();
    await runOutgoingWebhooks(ctx, deps);
    expect(sent).toHaveLength(0);
    expect(listWebhookDeliveries(ctx, inside.id)[0]?.error).toBe(
      'inside.example is not a public internet address',
    );
    expect(listWebhookDeliveries(ctx, local.id)[0]?.error).toBe(
      '127.0.0.1 is not a public internet address',
    );
  });

  it('turns itself off after 20 failures in a row and tells the team', async () => {
    const { ctx, order } = setup();
    const sam = createFirstOwner(ctx, {
      email: 'sam@bloom.example',
      name: 'Sam',
      password: 'correct horse battery',
    });
    const hook = hookFor(ctx);
    const { sent, deps } = net(Array<number>(30).fill(500));
    for (let i = 0; i < 21; i++) order();
    await runOutgoingWebhooks(ctx, deps);
    expect(sent).toHaveLength(20);
    const off = getOutgoingWebhook(ctx, hook.id);
    expect(off.disabledAt).not.toBeNull();
    expect(off.disabledReason).toMatch(/20 failed tries/);
    const statuses = listWebhookDeliveries(ctx, hook.id).map((d) => d.status);
    expect(statuses.filter((s) => s === 'cancelled')).toHaveLength(21);
    expect(listNotifications(ctx, sam.id).items[0]?.text).toMatch(/“Shop” was turned off/);
    // Off: nothing new is queued or sent.
    order();
    expect(await runOutgoingWebhooks(ctx, deps)).toEqual({ queued: 0, tried: 0 });
  });

  it('keeps the last 100 deliveries', async () => {
    const { ctx, order } = setup();
    const hook = hookFor(ctx);
    for (let i = 0; i < 105; i++) order();
    await runOutgoingWebhooks(ctx, net().deps, { maxDeliveries: 200 });
    const log = listWebhookDeliveries(ctx, hook.id);
    expect(log).toHaveLength(100);
    expect(
      ctx.db.prepare('SELECT COUNT(*) AS n FROM webhook_deliveries').get() as { n: number },
    ).toEqual({ n: 100 });
  });

  it('never sends a person who was erased while their delivery waited', async () => {
    const { ctx, ann, order } = setup();
    const hook = hookFor(ctx);
    const { sent, deps } = net([500]);
    order();
    await runOutgoingWebhooks(ctx, deps);
    expect(sent).toHaveLength(1);
    eraseContact(ctx, ann.id, 'ann@bloom.example');
    ctx.advance(60_000);
    await runOutgoingWebhooks(ctx, deps);
    expect(sent).toHaveLength(1);
    expect(listWebhookDeliveries(ctx, hook.id)[0]).toMatchObject({ status: 'cancelled' });
  });

  it('sends a test now and logs it', async () => {
    const { ctx } = setup();
    const hook = hookFor(ctx);
    const ok = net();
    expect(await testOutgoingWebhook(ctx, hook.id, ok.deps)).toMatchObject({
      eventType: 'webhook.test',
      status: 'sent',
      responseStatus: 200,
    });
    expect(JSON.parse(ok.sent[0]?.body ?? '{}')).toMatchObject({ event: { type: 'webhook.test' } });
    const bad = await testOutgoingWebhook(ctx, hook.id, net([404]).deps);
    expect(bad).toMatchObject({ status: 'failed', responseStatus: 404 });
    const down = await testOutgoingWebhook(ctx, hook.id, {
      ...ok.deps,
      fetch: () => Promise.reject(new Error('connection refused')),
    });
    expect(down).toMatchObject({
      status: 'failed',
      responseStatus: null,
      error: 'connection refused',
    });
    expect(listWebhookDeliveries(ctx, hook.id)).toHaveLength(3);
    // Tests don't count towards turning the hook off.
    expect(getOutgoingWebhook(ctx, hook.id).failuresInRow).toBe(0);
  });
});
