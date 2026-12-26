import { describe, expect, it } from 'vitest';
import {
  builtInActions,
  createContact,
  createTemplate,
  createWorkflow,
  getWorkflow,
  registerWebRequestAction,
  reviewAutomation,
  setErrorAutomation,
  sumUpReview,
  type WorkflowDefinition,
} from '../src/index.js';
import { registerEmailActions, registerSmsActions } from '../src/channels/actions.js';
import { fakeAi, fakeTexts } from './batch6FrontDesk.fakes.js';
import { makeCtx } from './helpers.js';

type Node = WorkflowDefinition['nodes'][number];
const act = (id: string, action: string, params: object, next: string | null = null): Node => ({
  id,
  type: 'action',
  action,
  params: params as Record<string, unknown>,
  next,
});

function make(nodes: Node[], more: Partial<WorkflowDefinition> = {}) {
  const ctx = makeCtx();
  const registry = registerWebRequestAction(builtInActions());
  registerSmsActions(registry, fakeTexts());
  registerEmailActions(registry, { send: () => Promise.reject(new Error('not in this test')) });
  const wf = createWorkflow(ctx, registry, {
    name: 'Welcome',
    definition: { trigger: { type: 'manual' }, entry: nodes[0]?.id ?? '', nodes, ...more },
  });
  /** People who went through, with the lines of their run. */
  const went = (people: number, lines: [string, string, object?][]) => {
    for (let i = 0; i < people; i++) {
      const c = createContact(ctx, { firstName: 'P' });
      const id = ctx.newId();
      ctx.db
        .prepare(
          `INSERT INTO enrollments (id, workflow_id, version, contact_id, status, attempts, started_at, updated_at, finished_at)
           VALUES (?, ?, 1, ?, 'completed', 0, @at, @at, @at)`,
        )
        .run(id, wf.id, c.id, { at: ctx.now().toISOString() });
      for (const [node, outcome, detail] of lines) {
        ctx.db
          .prepare(
            'INSERT INTO enrollment_steps (id, enrollment_id, node_id, outcome, detail, at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(
            ctx.newId(),
            id,
            node,
            outcome,
            JSON.stringify(detail ?? {}),
            ctx.now().toISOString(),
          );
      }
    }
  };
  const review = () => reviewAutomation(ctx, registry, wf.id);
  const kinds = () => review().findings.map((f) => f.kind);
  return { ctx, registry, wf, went, review, kinds };
}
const note = (id: string, next: string | null = null) =>
  act(id, 'notify_team', { message: 'Hi' }, next);
const isAnn = { field: 'firstName', op: 'eq', value: 'Ann' };

describe('looking an automation over', () => {
  it('finds nothing in a simple one, and changes nothing', () => {
    const { ctx, wf, review } = make([note('a')]);
    expect(review()).toMatchObject({ runs: 0, findings: [] });
    expect(getWorkflow(ctx, wf.id).version).toBe(1);
  });

  it('finds the steps nobody reaches, and questions with one answer, from ten people on', () => {
    const { went, kinds, review } = make([
      { id: 'q', type: 'condition', filter: isAnn, yes: 'y', no: 'n' },
      note('y', 'z'),
      note('z'),
      note('n'),
    ]);
    went(9, [
      ['q', 'no'],
      ['n', 'done'],
    ]);
    expect(kinds()).toEqual([]);
    went(1, [
      ['q', 'no'],
      ['n', 'done'],
    ]);
    expect(kinds()).toEqual(['always_same', 'never_runs']);
    const [same, never] = review().findings;
    expect(same?.text).toContain('the answer no for all 10 people');
    // Step z is not named: it follows from y.
    expect(never).toMatchObject({ nodeId: 'y', after: null });
  });

  it('offers a way out for a step that needs something outside', () => {
    const request = act('r', 'web_request', { method: 'GET', url: 'https://example.com' }, 'n');
    const { ctx, wf, kinds, review } = make([request, note('n')]);
    const [f] = review().findings;
    expect(f?.kind).toBe('no_error_path');
    expect(f?.after?.nodes).toMatchObject([
      { id: 'r', onError: 'tell_1' },
      { id: 'n' },
      { id: 'tell_1', action: 'notify_team', next: 'n' },
    ]);
    setErrorAutomation(ctx, null);
    const other = createWorkflow(ctx, builtInActions(), {
      name: 'On errors',
      definition: { trigger: { type: 'manual' }, entry: 'a', nodes: [note('a')] },
    });
    setErrorAutomation(ctx, other.id);
    expect(kinds()).toEqual([]);
    expect(getWorkflow(ctx, wf.id).definition.nodes).toHaveLength(2);
  });

  it('finds messages without a consent check, held back, or without an end', () => {
    const { went, review } = make([
      act('s', 'send_sms', { text: 'Sale!', kind: 'transactional' }, 't'),
      act('t', 'send_sms', { text: 'Last day!' }),
    ]);
    went(4, [
      ['s', 'done', { status: 'sent' }],
      ['t', 'done', { status: 'sent' }],
    ]);
    went(6, [
      ['s', 'done', { status: 'sent' }],
      ['t', 'done', { status: 'suppressed' }],
    ]);
    const { findings } = review();
    expect(findings.map((f) => f.kind)).toEqual([
      'no_consent_check',
      'mostly_held_back',
      'keeps_writing',
    ]);
    expect(findings[0]?.after?.nodes[0]).toMatchObject({ params: { kind: 'marketing' } });
    expect(findings[1]?.text).toContain('6 of 10 people');
    expect(findings[2]?.after?.exitOn).toContain('email.replied');
  });

  it('looks at the kind of an email', () => {
    const base = make([note('a')]);
    const t = createTemplate(base.ctx, {
      name: 'Sale',
      subject: 'Sale',
      body: 'Hi',
      kind: 'transactional',
    });
    const wf = createWorkflow(base.ctx, base.registry, {
      name: 'Mail',
      definition: {
        trigger: { type: 'manual' },
        entry: 'm',
        nodes: [act('m', 'send_email', { templateId: t.id })],
      },
    });
    const look = () => reviewAutomation(base.ctx, base.registry, wf.id).findings;
    expect(look()).toMatchObject([{ kind: 'no_consent_check', after: null }]);
    base.ctx.db.prepare('DELETE FROM email_templates').run();
    expect(look()).toEqual([]);
  });

  it('makes things simpler: a question without a difference, and two waits', () => {
    const { review } = make(
      [
        { id: 'w', type: 'wait', duration: { hours: 20 }, next: 'v' },
        { id: 'v', type: 'wait', duration: { hours: 10 }, next: 'q' },
        { id: 'q', type: 'condition', filter: isAnn, yes: 'n', no: 'n' },
        note('n'),
      ],
      { groups: [{ id: 'g', name: 'Start', steps: ['v'] }] },
    );
    const { findings } = review();
    expect(findings.map((f) => f.kind)).toEqual(['two_waits', 'same_way']);
    expect(findings[0]?.after).toMatchObject({
      nodes: [{ id: 'w', duration: { days: 1, hours: 6, minutes: 0 }, next: 'q' }, {}, {}],
      groups: [],
    });
    expect(findings[1]?.after?.nodes[1]).toMatchObject({ id: 'v', next: 'n' });
  });

  it.each([
    [
      {
        id: 'x',
        type: 'wait_until',
        date: '2027-01-01',
        at: '09:00',
        ifPassed: 'continue',
        next: 'q',
      },
    ],
    [
      {
        id: 'x',
        type: 'wait_for_event',
        eventType: 'email.opened',
        within: { days: 1 },
        happened: 'q',
        timeout: null,
      },
    ],
    [{ id: 'x', type: 'approval', question: 'OK?', approved: 'q', rejected: null }],
    [
      {
        id: 'x',
        type: 'split',
        branches: [
          { weight: 50, next: 'q' },
          { weight: 50, next: null },
        ],
      },
    ],
    [
      {
        id: 'x',
        type: 'branch',
        value: '{{email}}',
        cases: [{ op: 'is_empty', next: 'q' }],
        otherwise: null,
      },
    ],
    [{ id: 'x', type: 'condition', filter: isAnn, yes: 'q', no: null }],
    [act('x', 'notify_team', { message: 'a' }, 'q')],
  ])('takes a step out after %o', (first) => {
    const { review } = make([
      first as Node,
      { id: 'q', type: 'condition', filter: isAnn, yes: 'n', no: 'n' },
      note('n'),
    ]);
    const after = review().findings.find((f) => f.kind === 'same_way')?.after;
    expect(after?.nodes.map((n) => n.id)).toEqual(['x', 'n']);
    expect(JSON.stringify(after)).not.toContain('"q"');
  });

  it('offers no change when nothing would be left', () => {
    const { review } = make([{ id: 'q', type: 'condition', filter: isAnn, yes: null, no: null }]);
    expect(review().findings).toMatchObject([{ kind: 'same_way', after: null }]);
  });
});

describe('the AI', () => {
  const two = (): Node[] => [
    { id: 'w', type: 'wait', duration: { hours: 1 }, next: 'v' },
    { id: 'v', type: 'wait', duration: { hours: 1 }, next: 'n' },
    note('n'),
  ];
  it('only words what was found', async () => {
    const { ctx, registry, wf } = make(two());
    const good = fakeAi(() => ({ summary: 'You can turn the two waits into one.' }));
    expect(await sumUpReview(ctx, good.model, registry, wf.id)).toContain('two waits into one');
    expect(good.asked[0]).toContain('Two waits come right after each other');
    for (const summary of ['It saves you 40% of your time.', '', 'x'.repeat(700), 7]) {
      const bad = fakeAi(() => ({ summary }));
      expect(await sumUpReview(ctx, bad.model, registry, wf.id)).toBeNull();
    }
  });
  it('is not asked when there is nothing to say', async () => {
    const { ctx, registry, wf } = make([note('a')]);
    const ai = fakeAi(() => ({}));
    expect(await sumUpReview(ctx, ai.model, registry, wf.id)).toBeNull();
    expect(ai.asked).toEqual([]);
  });
});
