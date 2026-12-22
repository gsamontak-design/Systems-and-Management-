import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  answerRelayHook,
  anyWebhookReply,
  builtInActions,
  createInboundWebhook,
  createWorkflow,
  getRelayConnection,
  hookRepliesOn,
  nextRelayHooks,
  pullRelay,
  setHookReplies,
  setWorkflowStatus,
  signWebhookBody,
  wantsRelayHooks,
} from '@sam/core';
import { connected } from './batch4Forms.helpers.js';

afterEach(() => {
  vi.useRealTimers();
});

async function shop(params: unknown = { status: 201, body: '{"for": "{{email}}"}' }) {
  const t = await connected();
  const { ctx, fetchImpl, base } = t;
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new Error('not connected');
  const registry = builtInActions();
  const hook = createInboundWebhook(ctx, { name: 'Shop', eventType: 'shop.order_placed' });
  const wf = createWorkflow(ctx, registry, {
    name: 'Answer',
    definition: {
      trigger: { type: 'event', eventType: 'shop.order_placed' },
      entry: 'r',
      nodes: [{ id: 'r', type: 'action', action: 'reply_to_webhook', params, next: null }],
    },
  });
  setWorkflowStatus(ctx, registry, wf.id, 'active');
  const post = (delivery: string, signature?: string) => {
    const body = JSON.stringify({ email: 'ann@x.io', delivery });
    return fetchImpl(`${base}/hooks/${hook.id}`, {
      method: 'POST',
      headers: {
        'x-sam-signature': signature ?? signWebhookBody(hook.secret, Buffer.from(body)),
        'x-sam-delivery': delivery,
      },
      body,
    });
  };
  const owner = (path: string, init: RequestInit = {}, key = conn.pullKey) =>
    fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/hooks${path}`, {
      ...init,
      headers: { authorization: `Bearer ${key}` },
    });
  return { ...t, registry, hook, wf, post, owner };
}
const events = (t: Awaited<ReturnType<typeof shop>>) =>
  t.ctx.db.prepare("SELECT count(*) FROM events WHERE type = 'shop.order_placed'").pluck().get();

describe('replying to a webhook through the relay', () => {
  it('is off at first and switched on only with a relay that can do it', async () => {
    const t = await shop();
    expect(hookRepliesOn(t.ctx)).toBe(false);
    expect(wantsRelayHooks(t.ctx)).toBe(false);
    const answers = (status: number) => () => Promise.resolve(new Response('{}', { status }));
    await expect(setHookReplies(t.ctx, true, answers(404))).rejects.toThrow(/relay/);
    await expect(setHookReplies(t.ctx, true, answers(500))).rejects.toThrow('answered 500');
    expect(hookRepliesOn(t.ctx)).toBe(false);
    await setHookReplies(t.ctx, true, t.fetchImpl);
    expect(wantsRelayHooks(t.ctx)).toBe(true);
    setWorkflowStatus(t.ctx, t.registry, t.wf.id, 'paused');
    expect(anyWebhookReply(t.ctx)).toBe(false);
    expect(wantsRelayHooks(t.ctx)).toBe(false);
    // Off needs nothing from the relay.
    await setHookReplies(t.ctx, false, answers(500));
    expect(hookRepliesOn(t.ctx)).toBe(false);
  });

  it('gives the sender what the automation chose, once, and collects the post only once', async () => {
    const t = await shop();
    const asked = nextRelayHooks(t.ctx, t.fetchImpl);
    // The question has to be open before the post comes.
    await new Promise((r) => setTimeout(r, 20));
    const sent = t.post('d1');
    const [item] = await asked;
    expect(item?.data).not.toContain('ann@x.io');
    if (item === undefined) throw new Error('nothing came');
    await answerRelayHook(t.ctx, t.registry, item, t.fetchImpl);
    const res = await sent;
    expect(res.status).toBe(201);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({ for: 'ann@x.io' });
    expect(events(t)).toBe(1);
    expect(await pullRelay(t.ctx, t.fetchImpl)).toMatchObject({ saved: 1, rejected: [] });
    expect(events(t)).toBe(1);
  });

  it('answers as usual at once when the app is not asking', async () => {
    const t = await shop();
    const res = await t.post('d1');
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true });
    await pullRelay(t.ctx, t.fetchImpl);
    expect(events(t)).toBe(1);
  });

  it('keeps nobody waiting for a post that is not genuine', async () => {
    const t = await shop();
    const asked = nextRelayHooks(t.ctx, t.fetchImpl);
    await new Promise((r) => setTimeout(r, 20));
    const sent = t.post('d1', 'sha256=wrong');
    const [item] = await asked;
    if (item === undefined) throw new Error('nothing came');
    await expect(answerRelayHook(t.ctx, t.registry, item, t.fetchImpl)).rejects.toThrow();
    expect((await sent).status).toBe(202);
    expect(events(t)).toBe(0);
  });

  it('gives up after a while, and then does not wait for a sleeping computer', async () => {
    const t = await shop();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const asked = t.owner('/next');
    await vi.advanceTimersByTimeAsync(10);
    let first: Response | undefined;
    void t.post('d1').then((r) => {
      first = r;
    });
    // Sealing the post takes real time.
    await asked;
    await vi.advanceTimersByTimeAsync(7900);
    expect(first).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    await vi.waitFor(() => {
      expect(first?.status).toBe(202);
    });
    expect((await t.post('d2')).status).toBe(202);
  });

  it('closes an open question after a while without webhooks, and for a newer one', async () => {
    const t = await shop();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const old = t.owner('/next');
    await vi.advanceTimersByTimeAsync(10);
    const newer = t.owner('/next');
    expect(await (await old).json()).toEqual({ items: [] });
    await vi.advanceTimersByTimeAsync(25_000);
    expect(await (await newer).json()).toEqual({ items: [] });
  });

  it('answers only the business’s own app, and only with an answer that is safe to pass on', async () => {
    const t = await shop();
    expect((await t.owner('/next', {}, 'wrong-key-that-is-long')).status).toBe(401);
    expect((await t.owner('/answer')).status).toBe(404);
    const answer = (body: string) => t.owner('/answer', { method: 'POST', body });
    for (const bad of [
      'no',
      'null',
      '{}',
      '{"id":1}',
      '{"id":1,"reply":{"status":302,"body":"x"}}',
      '{"id":1,"reply":{"status":204,"body":""}}',
      '{"id":1,"reply":{"status":200}}',
    ]) {
      expect((await answer(bad)).status, bad).toBe(400);
    }
    expect((await answer('x'.repeat(70_000))).status).toBe(413);
    // The sender has gone already.
    expect((await answer('{"id":1,"reply":{"status":200,"type":"text","body":"x"}}')).status).toBe(
      200,
    );
  });
});
