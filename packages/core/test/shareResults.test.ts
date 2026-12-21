import { describe, expect, it } from 'vitest';
import { createTemplate } from '../src/channels/templates.js';
import { registerEmailActions } from '../src/channels/actions.js';
import { createContact } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { createSegment } from '../src/crm/segments.js';
import { builtInActions } from '../src/workflows/actions.js';
import { drain, enrollContact, stopEnrollment } from '../src/workflows/engine.js';
import { successRates, workflowResults } from '../src/workflows/results.js';
import { duplicateWorkflow, exportWorkflow, importWorkflow } from '../src/workflows/share.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { registerWebRequestAction } from '../src/workflows/webRequest.js';
import { makeCtx, type TestCtx } from './helpers.js';

const registry = registerWebRequestAction(
  registerEmailActions(builtInActions(), {
    send: () => Promise.resolve({ providerMessageId: 'p' }),
  }),
);
const note = { id: 'n', type: 'action', action: 'add_note', params: { text: 'x' }, next: null };
const manual = (nodes: unknown[]) => ({
  trigger: { type: 'manual' },
  entry: (nodes[0] as { id: string }).id,
  nodes,
});
const action = (id: string, name: string, params: unknown, next: string | null = null) => ({
  id,
  type: 'action',
  action: name,
  params,
  next,
});

function welcome(ctx: TestCtx) {
  return createTemplate(ctx, { name: 'Welcome', subject: 'Hi', body: 'Hello' });
}
const vip = (ctx: TestCtx) =>
  createSegment(ctx, {
    name: 'VIPs',
    filter: { field: 'lifecycleStage', op: 'eq', value: 'customer' },
  });

describe('copying an automation', () => {
  it('makes switched-off copies with new names', () => {
    const ctx = makeCtx();
    const wf = createWorkflow(ctx, registry, { name: 'N'.repeat(100), definition: manual([note]) });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    const one = duplicateWorkflow(ctx, registry, wf.id);
    const two = duplicateWorkflow(ctx, registry, wf.id);
    expect(one).toMatchObject({ name: `${'N'.repeat(90)} copy`, status: 'draft' });
    expect(two.name).toBe(`${'N'.repeat(90)} copy 2`);
    expect(one.definition).toEqual(wf.definition);
  });
});

describe('automation files', () => {
  it('joins lists, templates and pipelines up by name in another workspace', () => {
    const from = makeCtx();
    defineCustomField(from, { objectType: 'contact', key: 'plan', label: 'Plan', type: 'text' });
    const wf = createWorkflow(from, registry, {
      name: 'Weekly',
      definition: {
        trigger: { type: 'schedule', every: 'week', segmentId: vip(from).id },
        entry: 'mail',
        nodes: [
          action('mail', 'send_email', { templateId: welcome(from).id }, 'plan'),
          action('plan', 'update_contact', { custom: { plan: 'pro' } }),
        ],
      },
    });
    const text = JSON.stringify(exportWorkflow(from, registry, wf.id));

    const to = makeCtx();
    to.advance(5000); // other ids
    expect(() => importWorkflow(to, registry, text)).toThrow(
      'there is no list called “VIPs”; there is no email template called “Welcome”; contacts have no field called “plan”',
    );
    expect(to.db.prepare('SELECT COUNT(*) FROM workflows').pluck().get()).toBe(0);
    defineCustomField(to, { objectType: 'contact', key: 'plan', label: 'Plan', type: 'text' });
    const list = vip(to);
    const template = welcome(to);
    const { workflow, notes } = importWorkflow(to, registry, text);
    expect(notes).toEqual([]);
    expect(workflow).toMatchObject({ name: 'Weekly', status: 'draft' });
    expect(workflow.definition.trigger).toMatchObject({ segmentId: list.id });
    expect(workflow.definition.nodes[0]).toMatchObject({ params: { templateId: template.id } });
    expect(importWorkflow(to, registry, text).workflow.name).toBe('Weekly 2');
  });

  it('never puts a secret in the file, and says what to fill in', () => {
    const ctx = makeCtx();
    const key = 'sk1234567890abcdefXYZ';
    const request = {
      url: `https://sam:pw123@api.example/v1/${key}/list?api_key=short&who={{email}}&x=${key}`,
      headers: { 'X-Mine': 'tiny', Accept: 'text/plain' },
      body: { name: '{{firstName}}', password: 'hunter2', nested: [{ note: `Bearer ${key}` }] },
    };
    const wf = createWorkflow(ctx, registry, {
      name: 'Calls',
      definition: manual([
        { ...action('a', 'web_request', request, 'b'), label: 'Tell the shop' },
        action(
          'b',
          'for_each',
          {
            list: 'a,b',
            action: 'web_request',
            params: { url: 'https://hooks.slack.com/services/T0/B0/zzz' },
          },
          'c',
        ),
        action('c', 'record_event', { type: 'a.b', properties: { apiKey: 'k', ok: 'yes' } }, 'n'),
        note,
      ]),
    });
    const file = exportWorkflow(ctx, registry, wf.id);
    const text = JSON.stringify(file);
    for (const secret of [key, 'pw123', 'short', 'tiny', 'hunter2', 'zzz', '"k"']) {
      expect(text).not.toContain(secret);
    }
    expect(file.definition.nodes.map((n) => ('params' in n ? n.params : null))).toMatchObject([
      {
        url: 'https://api.example/v1//list?api_key=&who={{email}}&x=',
        headers: { 'X-Mine': '', Accept: 'text/plain' },
        body: { name: '{{firstName}}', password: '', nested: [{ note: '' }] },
      },
      { params: { url: 'https://hooks.slack.com/' } },
      { properties: { apiKey: '', ok: 'yes' } },
      { text: 'x' },
    ]);
    const { notes } = importWorkflow(ctx, registry, text);
    expect(notes).toContain(
      'Fill in “X-Mine” in the step “Tell the shop”: it was left out of the file to keep it private.',
    );
    expect(notes).toHaveLength(6);
  });

  it('explains files it cannot use', () => {
    const ctx = makeCtx();
    const load = (v: unknown) => () =>
      importWorkflow(ctx, registry, typeof v === 'string' ? v : JSON.stringify(v));
    for (const bad of ['', 'nope', 'null', '[]', '5', '{"format":"x"}']) {
      expect(load(bad)).toThrow('not an automation file');
    }
    const file = {
      format: 'sam-automation',
      version: 1,
      name: 'F',
      definition: manual([action('m', 'send_email', { templateId: 'gone' })]),
      uses: [],
      blanked: [],
    };
    expect(load({ ...file, version: 2 })).toThrow('newer SAM');
    expect(load({ ...file, definition: {} })).toThrow('Invalid automation file');
    expect(load(file)).toThrow('an email template that is not here');
    const uses = (params: unknown, name = 'add_note') =>
      load({ ...file, definition: manual([action('m', name, params)]) });
    expect(uses({ text: '{{ custom.size | big }}' })).toThrow('no field called “size”');
    expect(uses({ field: 'custom.size' }, 'tidy_data')).toThrow('no field called “size”');
    expect(uses({ saveTo: 'size' })).toThrow('no field called “size”');
    expect(
      uses({ list: 'a', action: 'update_contact', params: { custom: { size: 1 } } }, 'for_each'),
    ).toThrow('no field called “size”');
    expect(uses({}, 'made_up')).toThrow('unknown action "made_up"');
    expect(uses({}, 'update_contact')).toThrow('set at least one field');
  });
});

describe('automation results', () => {
  it('counts the last 30 days, the middle time and the usual failures', async () => {
    const ctx = makeCtx();
    const make = (name: string, nodes: unknown[]) => {
      const wf = createWorkflow(ctx, registry, { name, definition: manual(nodes) });
      setWorkflowStatus(ctx, registry, wf.id, 'active');
      return wf.id;
    };
    const wait = { id: 'w', type: 'wait', duration: { minutes: 10 }, next: 'n' };
    const good = make('Good', [wait, note]);
    const bad = make('Bad', [action('s', 'stop_with_error', { message: 'No {{email}}' })]);
    const person = (email: string) => createContact(ctx, { email }).id;

    enrollContact(ctx, good, person('old@a.example'));
    await drain(ctx, registry);
    ctx.advance(600_000);
    await drain(ctx, registry);
    ctx.advance(31 * 86_400_000);
    expect(workflowResults(ctx, good)).toEqual({
      days: 30,
      started: 0,
      finished: 0,
      failed: 0,
      successRate: null,
      typicalMinutes: null,
      failures: [],
    });
    expect(successRates(ctx)).toEqual({});

    enrollContact(ctx, good, person('one@a.example'));
    const two = enrollContact(ctx, good, person('two@a.example'));
    enrollContact(ctx, bad, person('x@a.example'));
    enrollContact(ctx, bad, person('y@a.example'));
    await drain(ctx, registry);
    stopEnrollment(ctx, two.id);
    ctx.advance(600_000);
    await drain(ctx, registry);
    enrollContact(ctx, good, person('three@a.example'));
    expect(workflowResults(ctx, good)).toMatchObject({
      started: 3,
      finished: 2,
      failed: 0,
      successRate: 100,
      typicalMinutes: 5,
    });
    const failed = workflowResults(ctx, bad);
    expect(failed).toMatchObject({ started: 2, failed: 2, successRate: 0, typicalMinutes: null });
    expect(failed.failures).toHaveLength(2);
    expect(failed.failures).toContainEqual({ nodeId: 's', message: 'No x@a.example', count: 1 });
    expect(successRates(ctx)).toEqual({ [good]: 100, [bad]: 0 });
    expect(() => workflowResults(ctx, 'none')).toThrow();
  });
});
