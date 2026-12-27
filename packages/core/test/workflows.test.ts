import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createContact, getContact, updateContact } from '../src/crm/contacts.js';
import { createCompany } from '../src/crm/companies.js';
import { listDeals } from '../src/crm/deals.js';
import { contactTimeline, recordEvent } from '../src/events/events.js';
import { ActionRegistry, builtInActions } from '../src/workflows/actions.js';
import {
  eventMatches,
  validateDefinition,
  type WorkflowDefinition,
} from '../src/workflows/definition.js';
import {
  drain,
  enrollContact,
  enrollmentSteps,
  getEnrollment,
  listEnrollments,
  runWorkflowNow,
  tick,
} from '../src/workflows/engine.js';
import { previewWorkflow } from '../src/workflows/preview.js';
import {
  createWorkflow,
  deleteWorkflow,
  getWorkflow,
  getWorkflowVersion,
  listWorkflows,
  setWorkflowStatus,
  updateWorkflow,
} from '../src/workflows/store.js';
import { makeCtx, type TestCtx } from './helpers.js';

const DAY = 86_400_000;
const registry = builtInActions();

/** "When someone fills the demo form: make them a lead, wait 2 days, if they're still a lead create a deal." */
const demoFlow: WorkflowDefinition = {
  trigger: { type: 'event', eventType: 'form.submitted', where: { form: 'demo' } },
  entry: 'mark',
  nodes: [
    {
      id: 'mark',
      type: 'action',
      action: 'update_contact',
      params: { lifecycleStage: 'lead' },
      next: 'wait',
    },
    { id: 'wait', type: 'wait', duration: { days: 2 }, next: 'check' },
    {
      id: 'check',
      type: 'condition',
      filter: { field: 'lifecycleStage', op: 'eq', value: 'lead' },
      yes: 'deal',
      no: null,
    },
    {
      id: 'deal',
      type: 'action',
      action: 'create_deal',
      params: { name: 'Demo request', amount: 500 },
      next: null,
    },
  ],
};

function active(
  ctx: TestCtx,
  def: unknown = demoFlow,
  name = 'Demo follow-up',
  reg: ActionRegistry = registry,
) {
  const wf = createWorkflow(ctx, reg, { name, definition: def });
  return setWorkflowStatus(ctx, reg, wf.id, 'active');
}

const outcomes = (ctx: TestCtx, enrollmentId: string) =>
  enrollmentSteps(ctx, enrollmentId).map((s) => `${s.nodeId ?? '-'}:${s.outcome}`);

describe('workflow definitions', () => {
  it('accepts a valid workflow', () => {
    const ctx = makeCtx();
    expect(validateDefinition(ctx, demoFlow, registry)).toEqual(demoFlow);
  });

  const base = (nodes: unknown[], extra: Record<string, unknown> = {}) => ({
    trigger: { type: 'manual' },
    entry: 'a',
    nodes,
    ...extra,
  });
  const action = (id: string, next: string | null) => ({
    id,
    type: 'action',
    action: 'notify_team',
    params: { message: 'hi' },
    next,
  });

  it.each([
    ['a duplicate step id', base([action('a', null), action('a', null)]), 'used twice'],
    ['a missing first step', { ...base([action('b', null)]), entry: 'a' }, "doesn't exist"],
    ['a link to a missing step', base([action('a', 'zzz')]), 'missing step'],
    [
      'an unknown action',
      base([{ id: 'a', type: 'action', action: 'launch_rockets', next: null }]),
      'unknown action',
    ],
    [
      'bad action settings',
      base([
        {
          id: 'a',
          type: 'action',
          action: 'update_contact',
          params: { lifecycleStage: 'vip' },
          next: null,
        },
      ]),
      'update_contact',
    ],
    [
      'empty action settings',
      base([{ id: 'a', type: 'action', action: 'update_contact', params: {}, next: null }]),
      'at least one',
    ],
    ['a loop', base([action('a', 'b'), action('b', 'a')]), 'loop'],
    ['an unreachable step', base([action('a', null), action('b', null)]), 'never be reached'],
    [
      'a bad condition filter',
      base([
        {
          id: 'a',
          type: 'condition',
          filter: { field: 'nope', op: 'eq', value: 1 },
          yes: null,
          no: null,
        },
      ]),
      'invalid filter',
    ],
    ['a bad goal filter', base([action('a', null)], { exitWhen: { bad: true } }), 'the goal'],
  ])('rejects %s', (_label, def, message) => {
    const ctx = makeCtx();
    expect(() => validateDefinition(ctx, def, registry)).toThrow(
      expect.objectContaining({
        code: 'VALIDATION',
        message: expect.stringContaining(message) as string,
      }),
    );
  });

  it.each([
    ['a zero wait', base([{ id: 'a', type: 'wait', duration: {}, next: null }])],
    [
      'a wait over a year',
      base([{ id: 'a', type: 'wait', duration: { days: 365, minutes: 1 }, next: null }]),
    ],
    [
      'split weights not adding to 100',
      base([
        {
          id: 'a',
          type: 'split',
          branches: [
            { weight: 50, next: null },
            { weight: 40, next: null },
          ],
        },
      ]),
    ],
    [
      'a bad event pattern',
      { ...base([action('a', null)]), trigger: { type: 'event', eventType: 'Form Submitted' } },
    ],
    ['a bad step id', base([action('A B', null)])],
    ['an unknown step type', base([{ id: 'a', type: 'teleport', next: null }])],
    ['no steps', base([])],
  ])('rejects the shape: %s', (_label, def) => {
    const ctx = makeCtx();
    expect(() => validateDefinition(ctx, def, registry)).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });

  it('matches event patterns', () => {
    expect(eventMatches('email.*', 'email.opened')).toBe(true);
    expect(eventMatches('email.opened', 'email.opened')).toBe(true);
    expect(eventMatches('email.*', 'sms.sent')).toBe(false);
    expect(eventMatches('email.*', 'email.link.clicked')).toBe(false);
  });
});

describe('action registry', () => {
  it('lists actions and refuses duplicate names', () => {
    const reg = builtInActions();
    expect(reg.list().map((a) => a.name)).toEqual([
      'update_contact',
      'create_deal',
      'record_event',
      'create_task',
      'create_ticket',
      'assign_owner',
      'notify_team',
      'stop_with_error',
      'start_automation',
      'stop_automations',
      'add_note',
      'move_deal',
      'plan_visit',
      'tidy_data',
      'find_row',
      'save_row',
      'reply_to_webhook',
      'for_each',
    ]);
    expect(() =>
      reg.register({
        name: 'notify_team',
        label: 'x',
        description: '',
        params: z.object({}),
        run: () => undefined,
      }),
    ).toThrow(/already registered/);
  });
});

describe('workflow storage', () => {
  it('creates drafts, versions edits, and turns workflows on and off', () => {
    const ctx = makeCtx();
    const wf = createWorkflow(ctx, registry, { name: 'Demo', definition: demoFlow });
    expect(wf).toMatchObject({ status: 'draft', version: 1, name: 'Demo' });
    expect(getWorkflow(ctx, wf.id)).toEqual(wf);
    const edited = updateWorkflow(ctx, registry, wf.id, {
      definition: {
        ...demoFlow,
        nodes: demoFlow.nodes.map((n) => (n.id === 'wait' ? { ...n, duration: { days: 3 } } : n)),
      },
    });
    expect(edited.version).toBe(2);
    expect(getWorkflowVersion(ctx, wf.id, 1)).toEqual(demoFlow);
    expect(updateWorkflow(ctx, registry, wf.id, { name: 'Demo 2' })).toMatchObject({
      name: 'Demo 2',
      version: 2,
    });
    expect(setWorkflowStatus(ctx, registry, wf.id, 'active').status).toBe('active');
    expect(listWorkflows(ctx, 'active').map((w) => w.id)).toEqual([wf.id]);
    expect(listWorkflows(ctx, 'draft')).toEqual([]);
    expect(setWorkflowStatus(ctx, registry, wf.id, 'paused').status).toBe('paused');
    expect(listWorkflows(ctx)).toHaveLength(1);
    deleteWorkflow(ctx, wf.id);
    expect(() => getWorkflow(ctx, wf.id)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
  });

  it('rejects duplicates, bad names, bad statuses and missing workflows', () => {
    const ctx = makeCtx();
    const wf = createWorkflow(ctx, registry, { name: 'A', definition: demoFlow });
    createWorkflow(ctx, registry, { name: 'B', definition: demoFlow });
    expect(() => createWorkflow(ctx, registry, { name: 'A', definition: demoFlow })).toThrow(
      expect.objectContaining({ code: 'CONFLICT' }),
    );
    expect(() => createWorkflow(ctx, registry, { name: ' ', definition: demoFlow })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
    expect(() => updateWorkflow(ctx, registry, wf.id, { name: 'B' })).toThrow(
      expect.objectContaining({ code: 'CONFLICT' }),
    );
    expect(() => updateWorkflow(ctx, registry, wf.id, { definition: { nope: 1 } })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
    expect(getWorkflow(ctx, wf.id).version).toBe(1);
    expect(() => setWorkflowStatus(ctx, registry, wf.id, 'running' as never)).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
    expect(() => getWorkflowVersion(ctx, wf.id, 9)).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(() => {
      deleteWorkflow(ctx, 'missing');
    }).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
  });

  it('re-checks a workflow when it is turned on', () => {
    const ctx = makeCtx();
    const custom = new ActionRegistry().register({
      name: 'ping',
      label: 'Ping',
      description: '',
      params: z.object({}).strict(),
      run: () => undefined,
    });
    const wf = createWorkflow(ctx, custom, {
      name: 'P',
      definition: {
        trigger: { type: 'manual' },
        entry: 'a',
        nodes: [{ id: 'a', type: 'action', action: 'ping', next: null }],
      },
    });
    expect(() => setWorkflowStatus(ctx, registry, wf.id, 'active')).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });
});

describe('workflow engine', () => {
  it('runs the demo flow end to end, across a two-day wait', async () => {
    const ctx = makeCtx();
    const wf = active(ctx);
    const c = createContact(ctx, { email: 'jo@acme.io' });
    recordEvent(ctx, {
      type: 'form.submitted',
      contactId: c.id,
      properties: { form: 'newsletter' },
    });
    recordEvent(ctx, { type: 'form.submitted', contactId: c.id, properties: { form: 'demo' } });
    const r = await drain(ctx, registry);
    expect(r.enrolled).toBe(1);
    expect(getContact(ctx, c.id).lifecycleStage).toBe('lead');
    const [e] = listEnrollments(ctx, { workflowId: wf.id });
    expect(e).toMatchObject({
      status: 'active',
      nodeId: 'check',
      wakeAt: '2026-12-05T00:00:00.000Z',
    });
    ctx.advance(DAY);
    await drain(ctx, registry);
    expect(listDeals(ctx).items).toEqual([]);
    ctx.advance(DAY);
    await drain(ctx, registry);
    expect(listDeals(ctx).items.map((d) => [d.name, d.contactId, d.amountCents])).toEqual([
      ['Demo request', c.id, 50000],
    ]);
    expect(getEnrollment(ctx, e?.id ?? '').status).toBe('completed');
    expect(outcomes(ctx, e?.id ?? '')).toEqual([
      '-:enrolled',
      'mark:done',
      'wait:waiting',
      'check:yes',
      'deal:done',
      '-:completed',
    ]);
    const timeline = contactTimeline(ctx, c.id).items.map((x) => [x.type, x.source]);
    expect(timeline).toContainEqual(['workflow.enrolled', 'workflow']);
    expect(timeline).toContainEqual(['contact.lifecycle_changed', 'workflow']);
    expect(timeline).toContainEqual(['workflow.completed', 'workflow']);
  });

  it('takes the "no" path when the condition is false', async () => {
    const ctx = makeCtx();
    active(ctx);
    const c = createContact(ctx, { email: 'jo@acme.io' });
    recordEvent(ctx, { type: 'form.submitted', contactId: c.id, properties: { form: 'demo' } });
    await drain(ctx, registry);
    updateContact(ctx, c.id, { lifecycleStage: 'customer' });
    ctx.advance(2 * DAY);
    await drain(ctx, registry);
    expect(listDeals(ctx).items).toEqual([]);
    const [e] = listEnrollments(ctx);
    expect(outcomes(ctx, e?.id ?? '')).toContain('check:no');
    expect(e?.status).toBe('completed');
  });

  it('enrolls each contact only once by default, and again after a cooldown if allowed', async () => {
    const ctx = makeCtx();
    const flow = {
      trigger: { type: 'event', eventType: 'page.viewed' },
      entry: 'n',
      nodes: [
        { id: 'n', type: 'action', action: 'notify_team', params: { message: 'hot' }, next: null },
      ],
    };
    const once = active(ctx, flow, 'Once');
    const again = active(ctx, { ...flow, reenroll: { after: { hours: 1 } } }, 'Hourly');
    const c = createContact(ctx, { email: 'jo@acme.io' });
    for (let i = 0; i < 3; i++) recordEvent(ctx, { type: 'page.viewed', contactId: c.id });
    await drain(ctx, registry);
    expect(listEnrollments(ctx, { workflowId: once.id })).toHaveLength(1);
    expect(listEnrollments(ctx, { workflowId: again.id })).toHaveLength(1);
    ctx.advance(61 * 60_000);
    recordEvent(ctx, { type: 'page.viewed', contactId: c.id });
    await drain(ctx, registry);
    expect(listEnrollments(ctx, { workflowId: once.id })).toHaveLength(1);
    expect(listEnrollments(ctx, { workflowId: again.id })).toHaveLength(2);
  });

  it('never re-triggers itself from its own changes, so it cannot loop', async () => {
    const ctx = makeCtx();
    const wf = active(ctx, {
      trigger: { type: 'event', eventType: 'contact.updated' },
      entry: 'a',
      reenroll: { after: { minutes: 1 } },
      nodes: [
        {
          id: 'a',
          type: 'action',
          action: 'update_contact',
          params: { source: 'touched' },
          next: null,
        },
      ],
    });
    const c = createContact(ctx, { email: 'jo@acme.io' });
    updateContact(ctx, c.id, { firstName: 'Jo' });
    for (let i = 0; i < 5; i++) {
      await drain(ctx, registry);
      ctx.advance(2 * 60_000);
    }
    expect(listEnrollments(ctx, { workflowId: wf.id })).toHaveLength(1);
  });

  it('skips archived contacts and ignores events without a contact', async () => {
    const ctx = makeCtx();
    const wf = active(ctx, { ...demoFlow, trigger: { type: 'event', eventType: 'page.*' } });
    const c = createContact(ctx, { email: 'jo@acme.io' });
    ctx.db
      .prepare("UPDATE contacts SET archived_at = '2026-12-01T00:00:00.000Z' WHERE id = ?")
      .run(c.id);
    recordEvent(ctx, { type: 'page.viewed', contactId: c.id });
    recordEvent(ctx, { type: 'page.viewed', anonymousId: 'v' });
    expect((await drain(ctx, registry)).enrolled).toBe(0);
    expect(listEnrollments(ctx, { workflowId: wf.id })).toEqual([]);
  });

  it('holds contacts while a workflow is paused and resumes after', async () => {
    const ctx = makeCtx();
    const wf = active(ctx);
    const c = createContact(ctx, { email: 'jo@acme.io' });
    recordEvent(ctx, { type: 'form.submitted', contactId: c.id, properties: { form: 'demo' } });
    await drain(ctx, registry);
    setWorkflowStatus(ctx, registry, wf.id, 'paused');
    ctx.advance(3 * DAY);
    await drain(ctx, registry);
    expect(listDeals(ctx).items).toEqual([]);
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    await drain(ctx, registry);
    expect(listDeals(ctx).items).toHaveLength(1);
  });

  it('keeps contacts on the version they started when the workflow is edited', async () => {
    const ctx = makeCtx();
    const wf = active(ctx);
    const a = createContact(ctx, { email: 'a@acme.io' });
    recordEvent(ctx, { type: 'form.submitted', contactId: a.id, properties: { form: 'demo' } });
    await drain(ctx, registry);
    updateWorkflow(ctx, registry, wf.id, {
      definition: {
        ...demoFlow,
        nodes: demoFlow.nodes.map((n) =>
          n.id === 'deal' ? { ...n, params: { name: 'V2 deal' } } : n,
        ),
      },
    });
    const b = createContact(ctx, { email: 'b@acme.io' });
    recordEvent(ctx, { type: 'form.submitted', contactId: b.id, properties: { form: 'demo' } });
    await drain(ctx, registry);
    ctx.advance(2 * DAY);
    await drain(ctx, registry);
    const deals = Object.fromEntries(
      listDeals(ctx).items.map((d) => [String(d.contactId), d.name]),
    );
    expect(deals).toEqual({ [a.id]: 'Demo request', [b.id]: 'V2 deal' });
  });

  it('leaves the workflow as soon as the goal is met', async () => {
    const ctx = makeCtx();
    active(ctx, {
      ...demoFlow,
      exitWhen: { field: 'lifecycleStage', op: 'eq', value: 'customer' },
    });
    const c = createContact(ctx, { email: 'jo@acme.io' });
    recordEvent(ctx, { type: 'form.submitted', contactId: c.id, properties: { form: 'demo' } });
    await drain(ctx, registry);
    updateContact(ctx, c.id, { lifecycleStage: 'customer' });
    ctx.advance(2 * DAY);
    await drain(ctx, registry);
    const [e] = listEnrollments(ctx);
    expect(e?.status).toBe('exited');
    expect(outcomes(ctx, e?.id ?? '').at(-1)).toBe('check:exited');
  });

  it('stops for a contact when something listed in exitOn happens to them', async () => {
    const ctx = makeCtx();
    active(ctx, { ...demoFlow, exitOn: ['email.replied', 'sms.*'] });
    const a = createContact(ctx, { email: 'a@acme.io' });
    const b = createContact(ctx, { email: 'b@acme.io' });
    // A reply from before they joined doesn't count.
    recordEvent(ctx, { type: 'email.replied', contactId: b.id });
    ctx.advance(1000);
    for (const c of [a, b]) {
      recordEvent(ctx, { type: 'form.submitted', contactId: c.id, properties: { form: 'demo' } });
    }
    await drain(ctx, registry);
    recordEvent(ctx, { type: 'sms.received', contactId: a.id });
    ctx.advance(2 * DAY);
    await drain(ctx, registry);
    const byContact = Object.fromEntries(listEnrollments(ctx).map((e) => [e.contactId, e]));
    expect(byContact[a.id]).toMatchObject({ status: 'exited' });
    expect(byContact[b.id]?.status).not.toBe('exited');
    expect(outcomes(ctx, byContact[a.id]?.id ?? '').at(-1)).toBe('check:exited');
  });

  it('splits contacts by percentage, consistently', async () => {
    const ctx = makeCtx();
    const wf = active(ctx, {
      trigger: { type: 'manual' },
      entry: 's',
      nodes: [
        {
          id: 's',
          type: 'split',
          branches: [
            { label: 'A', weight: 70, next: 'a' },
            { label: 'B', weight: 30, next: 'b' },
          ],
        },
        {
          id: 'a',
          type: 'action',
          action: 'record_event',
          params: { type: 'ab.got_a' },
          next: null,
        },
        {
          id: 'b',
          type: 'action',
          action: 'record_event',
          params: { type: 'ab.got_b' },
          next: null,
        },
      ],
    });
    const ids = ctx.db.transaction(() =>
      Array.from({ length: 400 }, (_, i) => createContact(ctx, { email: `u${i}@x.io` }).id),
    )();
    for (const id of ids) enrollContact(ctx, wf.id, id);
    await drain(ctx, registry);
    const a = (
      ctx.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'ab.got_a'").get() as {
        n: number;
      }
    ).n;
    const b = (
      ctx.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'ab.got_b'").get() as {
        n: number;
      }
    ).n;
    expect(a + b).toBe(400);
    expect(a).toBeGreaterThan(240);
    expect(a).toBeLessThan(320);
  });

  it('retries a failing action, then marks the contact failed with the reason', async () => {
    const ctx = makeCtx();
    let calls = 0;
    const flaky = builtInActions().register({
      name: 'flaky',
      label: 'Flaky',
      description: '',
      params: z.object({}).strict(),
      run: () => {
        calls++;
        throw new Error('provider is down');
      },
    });
    const wf = active(
      ctx,
      {
        trigger: { type: 'manual' },
        entry: 'f',
        nodes: [{ id: 'f', type: 'action', action: 'flaky', next: null }],
      },
      'Flaky',
      flaky,
    );
    const c = createContact(ctx, { email: 'jo@acme.io' });
    const e = enrollContact(ctx, wf.id, c.id);
    await drain(ctx, flaky);
    expect(getEnrollment(ctx, e.id)).toMatchObject({ status: 'active', attempts: 1 });
    ctx.advance(60_000);
    await drain(ctx, flaky);
    ctx.advance(10 * 60_000);
    await drain(ctx, flaky);
    expect(calls).toBe(3);
    expect(getEnrollment(ctx, e.id).status).toBe('failed');
    const last = enrollmentSteps(ctx, e.id).at(-1);
    expect(last).toMatchObject({ outcome: 'failed', detail: { error: 'provider is down' } });
  });

  it('recovers after a retry succeeds', async () => {
    const ctx = makeCtx();
    let calls = 0;
    const once = builtInActions().register({
      name: 'once',
      label: 'Once',
      description: '',
      params: z.object({}).strict(),
      run: async () => {
        await Promise.resolve();
        calls++;
        if (calls === 1) throw new Error('blip');
        return { ok: true };
      },
    });
    const wf = active(
      ctx,
      {
        trigger: { type: 'manual' },
        entry: 'f',
        nodes: [{ id: 'f', type: 'action', action: 'once', next: null }],
      },
      'Once',
      once,
    );
    const e = enrollContact(ctx, wf.id, createContact(ctx, { email: 'jo@acme.io' }).id);
    await drain(ctx, once);
    ctx.advance(60_000);
    await drain(ctx, once);
    expect(getEnrollment(ctx, e.id).status).toBe('completed');
    expect(enrollmentSteps(ctx, e.id).map((s) => s.outcome)).toEqual([
      'enrolled',
      'retrying',
      'done',
      'completed',
    ]);
  });

  it('fails cleanly if an action disappears after the workflow started', async () => {
    const ctx = makeCtx();
    const extra = builtInActions().register({
      name: 'gone',
      label: 'Gone',
      description: '',
      params: z.object({}).strict(),
      run: () => undefined,
    });
    const wf = active(
      ctx,
      {
        trigger: { type: 'manual' },
        entry: 'g',
        nodes: [{ id: 'g', type: 'action', action: 'gone', next: null }],
      },
      'Gone',
      extra,
    );
    const e = enrollContact(ctx, wf.id, createContact(ctx, { email: 'jo@acme.io' }).id);
    await drain(ctx, registry);
    expect(getEnrollment(ctx, e.id).status).toBe('failed');
  });

  it('creates deals linked to the contact company', async () => {
    const ctx = makeCtx();
    const company = createCompany(ctx, { name: 'Acme', domain: 'acme.io' });
    const wf = active(ctx, {
      trigger: { type: 'manual' },
      entry: 'd',
      nodes: [
        { id: 'd', type: 'action', action: 'create_deal', params: { name: 'Upsell' }, next: null },
      ],
    });
    enrollContact(ctx, wf.id, createContact(ctx, { email: 'jo@acme.io' }).id);
    await drain(ctx, registry);
    expect(listDeals(ctx).items[0]?.companyId).toBe(company.id);
  });

  it('enrolls by hand only into active workflows and only once', () => {
    const ctx = makeCtx();
    const draft = createWorkflow(ctx, registry, { name: 'Draft', definition: demoFlow });
    const c = createContact(ctx, { email: 'jo@acme.io' });
    expect(() => enrollContact(ctx, draft.id, c.id)).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
    const wf = active(ctx, demoFlow, 'Live');
    enrollContact(ctx, wf.id, c.id);
    expect(() => enrollContact(ctx, wf.id, c.id)).toThrow(
      expect.objectContaining({ code: 'CONFLICT' }),
    );
    expect(() => enrollContact(ctx, wf.id, 'missing')).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(() => getEnrollment(ctx, 'missing')).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(() => enrollmentSteps(ctx, 'missing')).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(listEnrollments(ctx, { contactId: c.id, status: 'active' })).toHaveLength(1);
  });

  it('runs one person through every step that is due now, then waits', async () => {
    const ctx = makeCtx();
    const wf = active(ctx);
    const c = createContact(ctx, { email: 'jo@acme.io' });
    const r = await runWorkflowNow(ctx, registry, wf.id, c.id);
    expect(r.enrollment.status).toBe('active');
    expect(r.enrollment.nodeId).toBe('check');
    expect(r.steps.map((s) => `${s.nodeId ?? '-'}:${s.outcome}`)).toEqual([
      '-:enrolled',
      'mark:done',
      'wait:waiting',
    ]);
    expect(getContact(ctx, c.id).lifecycleStage).toBe('lead');
    // The background engine carries on after the wait, without repeating the first step.
    ctx.advance(2 * DAY);
    await drain(ctx, registry);
    expect(getEnrollment(ctx, r.enrollment.id).status).toBe('completed');
    expect(listDeals(ctx).items).toHaveLength(1);
  });

  it('runs a workflow with no waits to the end, and only once at a time', async () => {
    const ctx = makeCtx();
    let calls = 0;
    const slow = builtInActions();
    slow.register({
      name: 'slow_step',
      label: 'Slow step',
      description: 'Takes a moment',
      params: z.object({}),
      run: async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return {};
      },
    });
    const def = {
      trigger: { type: 'manual' },
      entry: 'a',
      nodes: [{ id: 'a', type: 'action', action: 'slow_step', params: {}, next: null }],
    };
    const wf = active(ctx, def, 'Quick', slow);
    const c = createContact(ctx, { email: 'jo@acme.io' });
    // The background engine runs while "Run" is still busy: the step happens once.
    const [r] = await Promise.all([runWorkflowNow(ctx, slow, wf.id, c.id), tick(ctx, slow)]);
    expect(calls).toBe(1);
    expect(r.enrollment.status).toBe('completed');
    expect(r.steps.map((s) => s.outcome)).toEqual(['enrolled', 'done', 'completed']);
    const draft = createWorkflow(ctx, slow, { name: 'Off', definition: def });
    await expect(runWorkflowNow(ctx, slow, draft.id, c.id)).rejects.toMatchObject({
      code: 'VALIDATION',
    });
  });

  it('carries on after a restart with no work lost or repeated', async () => {
    const ctx = makeCtx();
    active(ctx);
    const c = createContact(ctx, { email: 'jo@acme.io' });
    recordEvent(ctx, { type: 'form.submitted', contactId: c.id, properties: { form: 'demo' } });
    await tick(ctx, registry, { maxEvents: 1 });
    // A "restart" is just a new engine call: all state is in the database.
    await drain(ctx, registry);
    await drain(ctx, registry);
    expect(listEnrollments(ctx)).toHaveLength(1);
    ctx.advance(2 * DAY);
    await drain(ctx, registry);
    await drain(ctx, registry);
    expect(listDeals(ctx).items).toHaveLength(1);
  });
});

describe('wait for event: "if they did not open it, text them"', () => {
  const flow = {
    trigger: { type: 'manual' },
    entry: 'w',
    nodes: [
      {
        id: 'w',
        type: 'wait_for_event',
        eventType: 'email.opened',
        within: { days: 2 },
        happened: 'thanks',
        timeout: 'nudge',
      },
      {
        id: 'thanks',
        type: 'action',
        action: 'record_event',
        params: { type: 'flow.opened' },
        next: null,
      },
      {
        id: 'nudge',
        type: 'action',
        action: 'record_event',
        params: { type: 'flow.nudged' },
        next: null,
      },
    ],
  };
  const typesOf = (ctx: TestCtx, id: string) =>
    contactTimeline(ctx, id, { types: ['flow.*'] }).items.map((e) => e.type);

  it('takes the "happened" path as soon as the event arrives', async () => {
    const ctx = makeCtx();
    const wf = active(ctx, flow, 'Open check');
    const c = createContact(ctx, { email: 'jo@acme.io' });
    const e = enrollContact(ctx, wf.id, c.id);
    await drain(ctx, registry);
    expect(getEnrollment(ctx, e.id).waitingFor).toBe('email.opened');
    ctx.advance(DAY);
    recordEvent(ctx, { type: 'email.opened', contactId: c.id });
    await drain(ctx, registry);
    expect(typesOf(ctx, c.id)).toEqual(['flow.opened']);
    expect(getEnrollment(ctx, e.id).status).toBe('completed');
  });

  it('takes the "timeout" path if it never happens, ignoring older events', async () => {
    const ctx = makeCtx();
    const wf = active(ctx, flow, 'Open check');
    const c = createContact(ctx, { email: 'jo@acme.io' });
    recordEvent(ctx, { type: 'email.opened', contactId: c.id, occurredAt: '2026-11-30T00:00:00Z' });
    await drain(ctx, registry);
    enrollContact(ctx, wf.id, c.id);
    await drain(ctx, registry);
    recordEvent(ctx, { type: 'email.opened', contactId: c.id, occurredAt: '2026-12-01T00:00:00Z' });
    ctx.advance(2 * DAY);
    await drain(ctx, registry);
    expect(typesOf(ctx, c.id)).toEqual(['flow.nudged']);
  });
});

describe('preview', () => {
  it('shows the path a contact would take, in plain words, without doing anything', () => {
    const ctx = makeCtx();
    const c = createContact(ctx, { email: 'jo@acme.io' });
    const def = {
      trigger: { type: 'manual' },
      entry: 'w',
      nodes: [
        { id: 'w', type: 'wait', duration: { days: 1, hours: 2, minutes: 30 }, next: 'c' },
        {
          id: 'c',
          type: 'condition',
          filter: { field: 'email', op: 'ends_with', value: '@acme.io' },
          yes: 'e',
          no: null,
        },
        {
          id: 'e',
          type: 'wait_for_event',
          eventType: 'email.*',
          within: { hours: 1 },
          happened: 's',
          timeout: null,
        },
        {
          id: 's',
          type: 'split',
          branches: [
            { weight: 50, next: 'n' },
            { weight: 50, next: null },
          ],
        },
        { id: 'n', type: 'action', action: 'notify_team', params: { message: 'hi' }, next: null },
      ],
    };
    expect(previewWorkflow(ctx, registry, def, c.id, { assumeEvents: ['email.clicked'] })).toEqual({
      exitsAtGoal: false,
      steps: [
        { nodeId: 'w', type: 'wait', says: 'Wait 1 day 2 hours 30 minutes' },
        { nodeId: 'c', type: 'condition', says: 'Condition is true: take the "yes" path' },
        {
          nodeId: 'e',
          type: 'wait_for_event',
          says: 'Waits for email.*, and it happens within 1 hour',
        },
        { nodeId: 's', type: 'split', says: 'A/B split: path 1 (50%)' },
        { nodeId: 'n', type: 'action', says: 'Notify the team' },
      ],
    });
    expect(previewWorkflow(ctx, registry, def, c.id).steps.at(-1)?.says).toBe(
      "Waits 1 hour for email.*, which doesn't happen",
    );
    expect(
      previewWorkflow(ctx, registry, def, c.id, {
        assumeEvents: ['email.opened'],
        splitBranch: 9,
      }).steps.map((s) => s.nodeId),
    ).toEqual(['w', 'c', 'e', 's']);
    const other = createContact(ctx, { email: 'x@other.io' });
    expect(
      previewWorkflow(
        ctx,
        registry,
        {
          ...def,
          nodes: def.nodes.map((n) => (n.id === 'w' ? { ...n, duration: { days: 2 } } : n)),
        },
        other.id,
      ).steps.map((s) => s.says),
    ).toEqual(['Wait 2 days', 'Condition is false: take the "no" path']);
    expect(listEnrollments(ctx)).toEqual([]);
  });

  it('says when the contact already meets the goal', () => {
    const ctx = makeCtx();
    const c = createContact(ctx, { email: 'jo@acme.io' });
    expect(
      previewWorkflow(
        ctx,
        registry,
        { ...demoFlow, exitWhen: { field: 'email', op: 'is_not_empty' } },
        c.id,
      ),
    ).toEqual({ steps: [], exitsAtGoal: true });
    expect(() => previewWorkflow(ctx, registry, demoFlow, 'missing')).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
  });
});
