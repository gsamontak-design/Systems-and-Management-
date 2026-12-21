import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createInboundWebhook, receiveWebhook, signWebhookBody } from '../src/index.js';
import { builtInActions } from '../src/workflows/actions.js';
import { drain, enrollmentSteps, listEnrollments } from '../src/workflows/engine.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { webhookReply } from '../src/workflows/webhookReply.js';
import { makeCtx, type TestCtx } from './helpers.js';

function setup(params: unknown, before: { id: string }[] = [], registry = builtInActions()) {
  const ctx = makeCtx();
  const hook = createInboundWebhook(ctx, { name: 'Shop', eventType: 'shop.order_placed' });
  const wf = createWorkflow(ctx, registry, {
    name: 'Answer',
    definition: {
      trigger: { type: 'event', eventType: 'shop.order_placed' },
      entry: before[0]?.id ?? 'r',
      nodes: [
        ...before,
        { id: 'r', type: 'action', action: 'reply_to_webhook', params, next: null },
      ],
    },
  });
  setWorkflowStatus(ctx, registry, wf.id, 'active');
  return { ctx, hook, wf, registry };
}
function post(ctx: TestCtx, hook: { id: string; secret: string }, data: object, delivery = 'd1') {
  const body = Buffer.from(JSON.stringify({ email: 'ann@x.io', ...data }));
  return receiveWebhook(ctx, {
    hookId: hook.id,
    body,
    signature: signWebhookBody(hook.secret, body),
    delivery,
  });
}

describe('replying to a webhook', () => {
  it('sends the chosen reply with its tags filled in safely', async () => {
    const { ctx, hook, registry } = setup({
      status: 201,
      body: '{"order": "{{trigger.order}}", "total": {{trigger.total}}}',
    });
    const event = post(ctx, hook, { order: 'a "b"\n{{email}}', total: 5 });
    const reply = await webhookReply(ctx, registry, event);
    expect(reply).toMatchObject({ status: 201, type: 'json' });
    expect(JSON.parse(reply?.body ?? '')).toEqual({ order: 'a "b"\n{{email}}', total: 5 });
    // The same delivery again gets the same reply without running anything.
    expect(await webhookReply(ctx, registry, post(ctx, hook, {}))).toMatchObject({ status: 201 });
    expect(listEnrollments(ctx, {})).toHaveLength(1);
  });

  it('replies with plain text', async () => {
    const { ctx, hook, registry } = setup({ type: 'text', body: 'Thanks "{{email}}"' });
    expect(await webhookReply(ctx, registry, post(ctx, hook, {}))).toMatchObject({
      status: 200,
      body: 'Thanks "ann@x.io"',
    });
  });

  it('gives the usual reply when there is none in time, and still runs', async () => {
    const slow = builtInActions();
    slow.register({
      name: 'slow',
      label: 'Slow',
      description: 'Takes a while',
      params: z.object({}),
      run: async () => {
        await new Promise((r) => setTimeout(r, 80));
        return {};
      },
    });
    const { ctx, hook, wf, registry } = setup(
      { body: '{}' },
      [{ id: 's', type: 'action', action: 'slow', params: {}, next: 'r' } as never],
      slow,
    );
    expect(await webhookReply(ctx, registry, post(ctx, hook, {}), 20)).toBeNull();
    await new Promise((r) => setTimeout(r, 120));
    await drain(ctx, registry);
    const [run] = listEnrollments(ctx, { workflowId: wf.id });
    expect(run?.status).toBe('completed');
    expect(enrollmentSteps(ctx, run?.id ?? '').find((x) => x.nodeId === 'r')?.detail).toMatchObject(
      { sent: 'no' },
    );
  });

  it('gives the usual reply when the automation waits, breaks or doesn’t reply', async () => {
    const waits = setup({ body: '{}' }, [
      { id: 'w', type: 'wait', duration: { days: 1 }, next: 'r' } as never,
    ]);
    expect(
      await webhookReply(waits.ctx, waits.registry, post(waits.ctx, waits.hook, {})),
    ).toBeNull();
    const breaks = setup({ body: '{"n": {{trigger.n}}}' });
    const event = post(breaks.ctx, breaks.hook, { n: 'not a number' });
    expect(await webhookReply(breaks.ctx, breaks.registry, event)).toBeNull();
    const none = setup({ body: '{}' });
    setWorkflowStatus(none.ctx, none.registry, none.wf.id, 'paused');
    expect(await webhookReply(none.ctx, none.registry, post(none.ctx, none.hook, {}))).toBeNull();
  });

  it('checks the reply when the automation is saved', () => {
    expect(() => setup({ body: '{"name": {{firstName}' })).toThrow('not valid JSON');
    expect(() => setup({ status: 302, body: '{}' })).toThrow('another address');
    expect(() => setup({ status: 204, body: '{}' })).toThrow('use 200');
  });
});
