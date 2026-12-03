import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { subscribe } from '../src/channels/consent.js';
import { sendEmail, type EmailTransport, type OutgoingEmail } from '../src/channels/email.js';
import { createTemplate } from '../src/channels/templates.js';
import { registerEmailActions } from '../src/channels/actions.js';
import { createContact } from '../src/crm/contacts.js';
import { isSamError } from '../src/errors.js';
import { contactTimeline } from '../src/events/events.js';
import { saveSettings } from '../src/settings/settings.js';
import { ActionRegistry, builtInActions, RetryLater } from '../src/workflows/actions.js';
import { validateDefinition, type WorkflowDefinition } from '../src/workflows/definition.js';
import {
  decideApproval,
  drain,
  enrollContact,
  enrollmentSteps,
  getEnrollment,
  listPendingApprovals,
  retryEnrollment,
} from '../src/workflows/engine.js';
import { previewWorkflow } from '../src/workflows/preview.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { isPrivateAddress, registerWebRequestAction } from '../src/workflows/webRequest.js';
import { makeCtx, type TestCtx } from './helpers.js';

const DAY = 86_400_000;

function start(ctx: TestCtx, registry: ActionRegistry, definition: WorkflowDefinition) {
  const wf = createWorkflow(ctx, registry, { name: 'Flow', definition });
  setWorkflowStatus(ctx, registry, wf.id, 'active');
  const contact = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
  return { wf, contact, enrollment: enrollContact(ctx, wf.id, contact.id) };
}

const outcomes = (ctx: TestCtx, id: string) =>
  enrollmentSteps(ctx, id).map((s) => `${s.nodeId ?? '-'}:${s.outcome}`);

const approvalFlow: WorkflowDefinition = {
  trigger: { type: 'manual' },
  entry: 'ask',
  nodes: [
    {
      id: 'ask',
      type: 'approval',
      question: 'Send Ann the 20% offer?',
      within: { days: 2 },
      approved: 'yes',
      rejected: 'no',
    },
    {
      id: 'yes',
      type: 'action',
      action: 'notify_team',
      params: { message: 'approved' },
      next: null,
    },
    {
      id: 'no',
      type: 'action',
      action: 'notify_team',
      params: { message: 'rejected' },
      next: null,
    },
  ],
};

describe('approval steps', () => {
  it('wait for a yes, then carry on down the approved path', async () => {
    const ctx = makeCtx();
    const reg = builtInActions();
    const { enrollment, contact, wf } = start(ctx, reg, approvalFlow);
    await drain(ctx, reg);
    const pending = listPendingApprovals(ctx);
    expect(pending).toEqual([
      {
        enrollmentId: enrollment.id,
        workflowId: wf.id,
        workflowName: 'Flow',
        contactId: contact.id,
        nodeId: 'ask',
        question: 'Send Ann the 20% offer?',
        askedAt: '2026-12-03T00:00:00.000Z',
        deadline: '2026-12-05T00:00:00.000Z',
      },
    ]);
    expect(contactTimeline(ctx, contact.id).items.map((e) => e.type)).toContain(
      'workflow.approval_requested',
    );
    await drain(ctx, reg); // nothing happens without an answer
    expect(getEnrollment(ctx, enrollment.id).nodeId).toBe('ask');
    decideApproval(ctx, enrollment.id, true, 'looks good');
    expect(listPendingApprovals(ctx)).toEqual([]);
    await drain(ctx, reg);
    expect(outcomes(ctx, enrollment.id)).toEqual([
      '-:enrolled',
      'ask:awaiting_approval',
      'ask:approved',
      'yes:done',
      '-:completed',
    ]);
    expect(() => decideApproval(ctx, enrollment.id, true)).toThrow('not waiting');
    expect(() => decideApproval(ctx, 'nope', true)).toThrow('not found');
  });

  it('take the "no" path when rejected or when nobody answers in time', async () => {
    const ctx = makeCtx();
    const reg = builtInActions();
    const { enrollment } = start(ctx, reg, approvalFlow);
    await drain(ctx, reg);
    decideApproval(ctx, enrollment.id, false);
    await drain(ctx, reg);
    expect(outcomes(ctx, enrollment.id)).toContain('no:done');

    const ctx2 = makeCtx();
    const second = start(ctx2, reg, {
      ...approvalFlow,
      nodes: approvalFlow.nodes.map((n) =>
        n.type === 'approval' ? { ...n, within: undefined } : n,
      ),
    });
    await drain(ctx2, reg);
    expect(listPendingApprovals(ctx2)[0]?.deadline).toBe('2026-12-10T00:00:00.000Z');
    ctx2.advance(7 * DAY);
    await drain(ctx2, reg);
    expect(outcomes(ctx2, second.enrollment.id)).toEqual([
      '-:enrolled',
      'ask:awaiting_approval',
      'ask:approval_timed_out',
      'no:done',
      '-:completed',
    ]);
  });

  it('are checked and previewed like any step', () => {
    const ctx = makeCtx();
    const reg = builtInActions();
    const c = createContact(ctx, { email: 'a@mail.example' });
    expect(previewWorkflow(ctx, reg, approvalFlow, c.id).steps.map((s) => s.says)).toEqual([
      'Asks you: "Send Ann the 20% offer?", and you say yes',
      'Notify the team',
    ]);
    expect(
      previewWorkflow(ctx, reg, approvalFlow, c.id, { assumeRejected: true }).steps[0]?.says,
    ).toContain('you say no');
    expect(() =>
      validateDefinition(
        ctx,
        {
          ...approvalFlow,
          nodes: [
            { ...approvalFlow.nodes[0], approved: 'missing' },
            ...approvalFlow.nodes.slice(1),
          ],
        },
        reg,
      ),
    ).toThrow('leads to missing step "missing"');
  });
});

const failingFlow = (action: string): WorkflowDefinition => ({
  trigger: { type: 'manual' },
  entry: 'first',
  nodes: [
    {
      id: 'first',
      type: 'action',
      action: 'notify_team',
      params: { message: 'hi' },
      next: 'flaky',
    },
    { id: 'flaky', type: 'action', action, next: null },
  ],
});

describe('retrying a failed run', () => {
  it('starts again from the failed step without repeating earlier steps', async () => {
    const ctx = makeCtx();
    let broken = true;
    const reg = builtInActions().register({
      name: 'flaky',
      label: 'Flaky',
      description: 'Fails until fixed',
      params: z.object({}).strict(),
      run: () => {
        if (broken) throw new Error('password wrong');
        return { ok: true };
      },
    });
    const { enrollment, contact } = start(ctx, reg, failingFlow('flaky'));
    for (let i = 0; i < 3; i++) {
      await drain(ctx, reg);
      ctx.advance(11 * 60_000);
    }
    expect(getEnrollment(ctx, enrollment.id).status).toBe('failed');
    broken = false;
    expect(retryEnrollment(ctx, enrollment.id)).toMatchObject({
      status: 'active',
      nodeId: 'flaky',
    });
    await drain(ctx, reg);
    expect(getEnrollment(ctx, enrollment.id).status).toBe('completed');
    const notes = contactTimeline(ctx, contact.id).items.filter((e) => e.type === 'team.notified');
    expect(notes).toHaveLength(1);
    expect(outcomes(ctx, enrollment.id)).toContain('flaky:retried');
    expect(() => retryEnrollment(ctx, enrollment.id)).toThrow('Only failed runs');
  });

  it('refuses when there is nothing to retry or the contact is already back in', () => {
    const ctx = makeCtx();
    const reg = builtInActions().register({
      name: 'flaky',
      label: 'Flaky',
      description: 'Never runs here',
      params: z.object({}).strict(),
      run: () => undefined,
    });
    const { enrollment, wf, contact } = start(ctx, reg, failingFlow('flaky'));
    ctx.db
      .prepare("UPDATE enrollments SET status = 'failed', node_id = NULL WHERE id = ?")
      .run(enrollment.id);
    expect(() => retryEnrollment(ctx, enrollment.id)).toThrow('no step to retry');
    ctx.db
      .prepare(
        `INSERT INTO enrollment_steps (id, enrollment_id, node_id, outcome, detail, at)
         VALUES ('zz-step', ?, 'gone', 'failed', '{}', '2026-12-03T00:00:00.000Z')`,
      )
      .run(enrollment.id);
    expect(() => retryEnrollment(ctx, enrollment.id)).toThrow('no step to retry');
    ctx.db.prepare("UPDATE enrollment_steps SET node_id = 'flaky' WHERE id = 'zz-step'").run();
    ctx.db
      .prepare(
        `INSERT INTO enrollments (id, workflow_id, version, contact_id, status, node_id, wake_at, attempts,
           started_at, updated_at) VALUES ('zz-again', ?, 1, ?, 'active', 'first', ?, 0, ?, ?)`,
      )
      .run(
        wf.id,
        contact.id,
        '2026-12-03T00:00:00.000Z',
        '2026-12-03T00:00:00.000Z',
        '2026-12-03T00:00:00.000Z',
      );
    expect(() => retryEnrollment(ctx, enrollment.id)).toThrow('already going through');
  });
});

describe('hourly sending limit', () => {
  function transport(): EmailTransport & { sent: OutgoingEmail[] } {
    const t = {
      sent: [] as OutgoingEmail[],
      send: (e: OutgoingEmail) => {
        t.sent.push(e);
        return Promise.resolve({ providerMessageId: 'p' });
      },
    };
    return t;
  }

  function setup(limit: number) {
    const ctx = makeCtx();
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
      emailsPerHour: limit,
    });
    const news = createTemplate(ctx, { name: 'News', subject: 'News', body: 'Hi' });
    const receipt = createTemplate(ctx, {
      name: 'Receipt',
      subject: 'R',
      body: 'Thanks',
      kind: 'transactional',
    });
    const people = [0, 1, 2].map((i) => {
      const c = createContact(ctx, { email: `p${String(i)}@mail.example` });
      subscribe(ctx, c.id, { channel: 'email', basis: 'consent', source: 'test' });
      return c;
    });
    return { ctx, news, receipt, people };
  }

  it('holds marketing email over the limit, but never receipts', async () => {
    const { ctx, news, receipt, people } = setup(2);
    const t = transport();
    await sendEmail(ctx, t, { contactId: people[0]?.id ?? '', templateId: news.id });
    ctx.advance(10 * 60_000);
    await sendEmail(ctx, t, { contactId: people[1]?.id ?? '', templateId: news.id });
    let held: unknown;
    try {
      await sendEmail(ctx, t, { contactId: people[2]?.id ?? '', templateId: news.id });
    } catch (e) {
      held = e;
    }
    expect(held).toBeInstanceOf(RetryLater);
    expect((held as RetryLater).retryAt.toISOString()).toBe('2026-12-03T01:00:00.000Z');
    await sendEmail(ctx, t, { contactId: people[2]?.id ?? '', templateId: receipt.id });
    expect(t.sent).toHaveLength(3);
    ctx.advance(51 * 60_000);
    await sendEmail(ctx, t, { contactId: people[2]?.id ?? '', templateId: news.id });
    expect(t.sent).toHaveLength(4);
  });

  it('makes workflows wait instead of failing', async () => {
    const { ctx, news, people } = setup(1);
    const t = transport();
    const reg = registerEmailActions(builtInActions(), t);
    const wf = createWorkflow(ctx, reg, {
      name: 'Newsletter',
      definition: {
        trigger: { type: 'manual' },
        entry: 'send',
        nodes: [
          {
            id: 'send',
            type: 'action',
            action: 'send_email',
            params: { templateId: news.id },
            next: null,
          },
        ],
      },
    });
    setWorkflowStatus(ctx, reg, wf.id, 'active');
    const a = enrollContact(ctx, wf.id, people[0]?.id ?? '');
    const b = enrollContact(ctx, wf.id, people[1]?.id ?? '');
    await drain(ctx, reg);
    expect(getEnrollment(ctx, a.id).status).toBe('completed');
    expect(getEnrollment(ctx, b.id)).toMatchObject({
      status: 'active',
      attempts: 0,
      wakeAt: '2026-12-03T01:00:00.000Z',
    });
    expect(outcomes(ctx, b.id)).toContain('send:postponed');
    ctx.advance(60 * 60_000);
    await drain(ctx, reg);
    expect(getEnrollment(ctx, b.id).status).toBe('completed');
    expect(t.sent).toHaveLength(2);
  });

  it('retries a minute later when the action gives a time in the past', async () => {
    const ctx = makeCtx();
    const reg = builtInActions().register({
      name: 'busy',
      label: 'Busy',
      description: 'Always busy',
      params: z.object({}).strict(),
      run: () => {
        throw new RetryLater('busy', new Date(0));
      },
    });
    const { enrollment } = start(ctx, reg, failingFlow('busy'));
    await drain(ctx, reg);
    expect(getEnrollment(ctx, enrollment.id).wakeAt).toBe('2026-12-03T00:01:00.000Z');
  });
});

describe('the web-request step', () => {
  interface Call {
    url: string;
    init: RequestInit;
  }
  function fakeFetch(status = 200, body = '{"ok":true}') {
    const calls: Call[] = [];
    const f = ((url: URL, init: RequestInit) => {
      calls.push({ url: url.toString(), init });
      return Promise.resolve(new Response(body, { status }));
    }) as unknown as typeof fetch;
    return { calls, f };
  }
  const lookup = (host: string) =>
    Promise.resolve(
      host === 'inside.example'
        ? ['192.168.1.20']
        : host === 'nowhere.example'
          ? []
          : ['93.184.216.34'],
    );

  async function run(params: Record<string, unknown>, status = 200, body = '{"ok":true}') {
    const ctx = makeCtx();
    saveSettings(ctx, {
      businessName: 'Bloom & Co',
      fromName: 'B',
      fromEmail: 'b@b.example',
      postalAddress: '1 Main St',
    });
    const { calls, f } = fakeFetch(status, body);
    const reg = registerWebRequestAction(builtInActions(), { fetch: f, lookup });
    const { enrollment } = start(ctx, reg, {
      trigger: { type: 'manual' },
      entry: 'call',
      nodes: [{ id: 'call', type: 'action', action: 'web_request', params, next: null }],
    });
    await drain(ctx, reg);
    return { ctx, calls, steps: enrollmentSteps(ctx, enrollment.id), enrollment };
  }

  it('posts the contact as JSON with personal fields filled in', async () => {
    const { calls, steps } = await run({
      url: 'https://hooks.example/new?who={{email}}',
      body: {
        name: '{{firstName}}',
        from: '{{business.name}}',
        tags: ['{{email}}', 3],
        nested: { n: null },
      },
      headers: { 'X-Api-Key': 'secret' },
    });
    expect(calls[0]?.url).toBe('https://hooks.example/new?who=ann%40mail.example');
    expect(calls[0]?.init.method).toBe('POST');
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      name: 'Ann',
      from: 'Bloom & Co',
      tags: ['ann@mail.example', 3],
      nested: { n: null },
    });
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers['X-Api-Key']).toBe('secret');
    expect(headers['Idempotency-Key']).toMatch(/:call$/);
    expect(calls[0]?.init.redirect).toBe('manual');
    expect(steps.find((s) => s.nodeId === 'call')?.detail).toMatchObject({
      status: 200,
      response: { ok: true },
    });
  });

  it('GETs without a body, and keeps non-JSON answers as text', async () => {
    const { calls, steps } = await run(
      { url: 'https://api.example/ping', method: 'GET', body: { ignored: true } },
      200,
      'pong',
    );
    expect(calls[0]?.init.body).toBeUndefined();
    expect(steps.find((s) => s.nodeId === 'call')?.detail).toMatchObject({ response: 'pong' });
    const plain = await run({ url: 'https://api.example/ping' });
    expect(plain.calls[0]?.init.method).toBe('GET');
  });

  it('retries when the other app answers with an error', async () => {
    const { steps } = await run({ url: 'https://api.example/x' }, 500, 'down');
    expect(steps.at(-1)).toMatchObject({ outcome: 'retrying' });
    expect(String(steps.at(-1)?.detail.error)).toContain('api.example answered 500: down');
  });

  it('never calls the local network or plain http', async () => {
    for (const url of [
      'https://inside.example/',
      'https://127.0.0.1/',
      'https://[::1]/',
      'https://nowhere.example/',
    ]) {
      const { calls, steps } = await run({ url });
      expect(calls).toHaveLength(0);
      expect(String(steps.at(-1)?.detail.error ?? steps.at(-1)?.detail.reason)).toMatch(
        /not a public internet address|invalid|retry/i,
      );
    }
    const ctx = makeCtx();
    const reg = registerWebRequestAction(builtInActions());
    const bad = (params: unknown) => {
      try {
        validateDefinition(
          ctx,
          {
            trigger: { type: 'manual' },
            entry: 'c',
            nodes: [{ id: 'c', type: 'action', action: 'web_request', params, next: null }],
          },
          reg,
        );
        return null;
      } catch (e) {
        return isSamError(e) ? e.message : 'other';
      }
    };
    expect(bad({ url: 'http://x.example' })).toContain('https://');
    expect(bad({ url: 'https://x.example', headers: { Cookie: 'a' } })).toContain(
      'set automatically',
    );
    expect(
      bad({
        url: 'https://x.example',
        headers: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`h${String(i)}`, 'v'])),
      }),
    ).toContain('at most 20');
    expect(bad({ url: 'https://x.example' })).toBeNull();
  });

  it('looks host names up for real, so localhost is refused', async () => {
    const ctx = makeCtx();
    const { calls, f } = fakeFetch();
    const reg = registerWebRequestAction(builtInActions(), { fetch: f });
    const { enrollment } = start(ctx, reg, {
      trigger: { type: 'manual' },
      entry: 'call',
      nodes: [
        {
          id: 'call',
          type: 'action',
          action: 'web_request',
          params: { url: 'https://localhost/' },
          next: null,
        },
      ],
    });
    await drain(ctx, reg);
    expect(calls).toHaveLength(0);
    expect(String(enrollmentSteps(ctx, enrollment.id).at(-1)?.detail.error)).toContain(
      'not a public internet address',
    );
  });

  it('knows which addresses are private', () => {
    for (const ip of [
      '10.1.2.3',
      '172.20.0.1',
      '192.168.0.1',
      '127.0.0.1',
      '169.254.1.1',
      '0.0.0.0',
      '::1',
      '::',
      'fd00::1',
      'fe80::1',
      '::ffff:192.168.1.1',
      'nonsense',
    ]) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700::1111', '::ffff:8.8.8.8']) {
      expect(isPrivateAddress(ip)).toBe(false);
    }
  });
});
