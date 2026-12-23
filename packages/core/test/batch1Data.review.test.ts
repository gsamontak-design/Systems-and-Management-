import { describe, expect, it } from 'vitest';
import {
  aiReviewSteps,
  builtInActions,
  createContact,
  createLookupTable,
  createTemplate,
  createUser,
  createWorkflow,
  decideApproval,
  defineCustomField,
  drain,
  duplicateWorkflow,
  enrollContact,
  enrollmentSteps,
  exportWorkflow,
  getContact,
  getEnrollment,
  importWorkflow,
  listPendingApprovals,
  registerAgentAction,
  registerAiActions,
  registerSmsActions,
  saveSettings,
  setAiStopped,
  setWorkflowStatus,
  subscribe,
  updateContact,
  updateWorkflow,
  type ActionRegistry,
  type ChatModel,
  type ChatReply,
  type Ctx,
} from '../src/index.js';
import { registerEmailActions } from '../src/channels/actions.js';
import { makeCtx, type TestCtx } from './helpers.js';

const HOUR = 3_600_000;

function setup(answers: (string | ChatReply)[] = []) {
  const ctx = makeCtx();
  ctx.advance(10 * HOUR);
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    timezone: 'Europe/London',
  });
  const model: ChatModel = {
    name: 'fake',
    chat: () => {
      const a = answers.shift() ?? 'Lovely to hear from you.';
      return Promise.resolve(typeof a === 'string' ? { content: a, toolCalls: [] } : a);
    },
  };
  const texts: string[] = [];
  const emails: { subject: string; text: string }[] = [];
  const registry = registerAgentAction(
    registerAiActions(
      registerSmsActions(
        registerEmailActions(builtInActions(), {
          send: (e) => {
            emails.push({ subject: e.subject, text: e.text });
            return Promise.resolve({ providerMessageId: `E${String(emails.length)}` });
          },
        }),
        {
          send: (sms) => {
            texts.push(sms.text);
            return Promise.resolve({ providerMessageId: `S${String(texts.length)}` });
          },
        },
      ),
      () => model,
    ),
    () => model,
  );
  const ann = createContact(ctx, {
    firstName: 'Ann',
    email: 'ann@mail.example',
    phone: '+44 7700 900123',
  });
  subscribe(ctx, ann.id, { channel: 'sms', basis: 'consent', source: 'checkout' });
  subscribe(ctx, ann.id, { channel: 'email', basis: 'consent', source: 'checkout' });
  return { ctx, registry, ann, texts, emails };
}

const act = (id: string, action: string, params: object, next: string | null = null) => ({
  id,
  type: 'action' as const,
  action,
  params,
  next,
});
const write = (next: string | null, id = 'w') =>
  act(id, 'ai_write', { instructions: 'Say hello' }, next);
const flow = (...nodes: { id: string }[]) => ({
  trigger: { type: 'manual' },
  entry: nodes[0]?.id,
  nodes,
});

async function start(
  ctx: TestCtx,
  registry: ActionRegistry,
  contactId: string,
  definition: unknown,
  name = 'Hello',
) {
  const wf = createWorkflow(ctx, registry, { name, definition });
  setWorkflowStatus(ctx, registry, wf.id, 'active');
  const e = enrollContact(ctx, wf.id, contactId);
  await drain(ctx, registry);
  return { wf, id: e.id, outcomes: () => enrollmentSteps(ctx, e.id).map((s) => s.outcome) };
}

describe('messages with words the AI wrote', () => {
  it('wait for a yes, show the message, and then go out once', async () => {
    const { ctx, registry, ann, texts } = setup();
    const run = await start(
      ctx,
      registry,
      ann.id,
      flow(write('s'), act('s', 'send_sms', { text: 'Hi {{firstName}}! {{steps.w.text}}' })),
    );
    expect(texts).toEqual([]);
    const [asked] = listPendingApprovals(ctx);
    expect(asked).toMatchObject({
      question: 'The AI wrote part of this text message to Ann. Is it OK to send?',
      preview: 'Hi Ann! Lovely to hear from you.',
    });
    decideApproval(ctx, run.id, true);
    await drain(ctx, registry);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('Hi Ann! Lovely to hear from you.');
    expect(getEnrollment(ctx, run.id).status).toBe('completed');
    expect(listPendingApprovals(ctx)).toEqual([]);
    expect(() => decideApproval(ctx, run.id, true)).toThrow('not waiting');
  });

  it('are not sent on a no, or when nobody answers in a week, and the run carries on', async () => {
    const { ctx, registry, ann, texts } = setup();
    const def = flow(
      write('s'),
      act('s', 'send_sms', { text: '{{steps.w.text}}' }, 't'),
      act('t', 'create_task', { title: 'Call' }),
    );
    const no = await start(ctx, registry, ann.id, def);
    decideApproval(ctx, no.id, false, 'Not friendly');
    await drain(ctx, registry);
    expect(no.outcomes()).toContain('rejected');
    expect(getEnrollment(ctx, no.id).status).toBe('completed');
    const late = await start(ctx, registry, ann.id, def, 'Late');
    ctx.advance(8 * 24 * HOUR);
    await drain(ctx, registry);
    expect(late.outcomes()).toContain('approval_timed_out');
    expect(getEnrollment(ctx, late.id).status).toBe('completed');
    expect(texts).toEqual([]);
  });

  it('are found in emails when the words came through a contact field', async () => {
    const { ctx, registry, ann, emails } = setup();
    defineCustomField(ctx, { objectType: 'contact', key: 'intro', label: 'Intro', type: 'text' });
    const t = createTemplate(ctx, {
      name: 'Hello',
      subject: 'Hi {{firstName}}',
      body: '{{custom.intro}}\n\nBloom',
    });
    const save = act(
      'f',
      'tidy_data',
      { field: 'custom.intro', value: '{{steps.w.text}}', change: 'keep as is' },
      null,
    );
    // One automation writes the field; another, with no AI step of its own, sends the email.
    await start(ctx, registry, ann.id, flow(write('f'), save), 'Writer');
    const send = flow(act('e', 'send_email', { templateId: t.id }));
    expect(aiReviewSteps(ctx, send)).toEqual([{ nodeId: 'e', waits: true }]);
    const run = await start(ctx, registry, ann.id, send, 'Sender');
    expect(emails).toEqual([]);
    expect(listPendingApprovals(ctx)[0]?.preview).toBe(
      'Subject: Hi Ann\n\nLovely to hear from you.\n\nBloom',
    );
    // The words changed after the yes: it asks again rather than send what nobody read.
    decideApproval(ctx, run.id, true);
    updateContact({ ...ctx, ai: 'AI text in an automation' }, ann.id, {
      custom: { intro: 'Something else' },
    });
    await drain(ctx, registry);
    expect(emails).toEqual([]);
    expect(listPendingApprovals(ctx)[0]?.preview).toContain('Something else');
    // A person writing the field themselves needs no second look.
    updateContact(ctx, ann.id, { custom: { intro: 'My own words' } });
    decideApproval(ctx, run.id, true);
    await drain(ctx, registry);
    expect(emails[0]?.text).toContain('My own words');
  });

  it('need no second yes when an approval step already showed the words', async () => {
    const { ctx, registry, ann, texts } = setup();
    const approval = (question: string) => ({
      id: 'a',
      type: 'approval' as const,
      question,
      approved: 's',
      rejected: null,
    });
    const send = act('s', 'send_sms', { text: '{{steps.w.text}}' });
    const shown = await start(
      ctx,
      registry,
      ann.id,
      flow(write('a'), approval('Send "{{steps.w.text}}"?'), send),
    );
    decideApproval(ctx, shown.id, true);
    await drain(ctx, registry);
    expect(texts).toHaveLength(1);
    const blind = await start(ctx, registry, ann.id, flow(write('a'), approval('OK?'), send), 'B');
    decideApproval(ctx, blind.id, true);
    await drain(ctx, registry);
    expect(texts).toHaveLength(1);
    expect(listPendingApprovals(ctx)).toHaveLength(1);
  });

  it('are followed through repeats, tables, events and the agent, but not a sorted category', async () => {
    const { ctx, registry, ann, texts } = setup();
    const steps = (d: object) => aiReviewSteps(ctx, d).map((s) => s.nodeId);
    const repeat = flow(
      write('r'),
      act('r', 'for_each', {
        list: '{{steps.w.text}}',
        action: 'send_sms',
        params: { text: 'About {{item}}' },
      }),
    );
    expect(steps(repeat)).toEqual(['r']);
    const run = await start(ctx, registry, ann.id, repeat, 'Repeat');
    expect(texts).toEqual([]);
    expect(listPendingApprovals(ctx).find((a) => a.enrollmentId === run.id)?.preview).toBe(
      'Once for each of:\nLovely to hear from you.\n\nAbout (each item)',
    );
    expect(
      steps(
        flow(
          act('c', 'ai_sort', { text: '{{steps.w.text}}', categories: ['A', 'B'] }, 's'),
          act('s', 'send_sms', { text: '{{steps.c.category}}' }),
        ),
      ),
    ).toEqual([]);
    expect(
      steps(
        flow(
          act('g', 'ai_agent', { goal: 'Tidy the name', allow: ['update_contact'] }, 's'),
          act('s', 'send_survey', { survey: 'csat', question: 'Happy, {{fullName}}?' }),
        ),
      ),
    ).toEqual(['s']);
    createWorkflow(ctx, registry, {
      name: 'Marks',
      definition: flow(
        write('n'),
        act('n', 'notify_team', { message: '{{steps.w.text}}' }, 'm'),
        act('m', 'record_event', { type: 'intro.ready', properties: { t: '{{steps.w.text}}' } }),
      ),
    });
    const onEvent = (eventType: string) => ({
      ...flow(act('s', 'send_sms', { text: '{{trigger.t}}' })),
      trigger: { type: 'event', eventType },
    });
    expect(steps(onEvent('intro.ready'))).toEqual(['s']);
    expect(steps(onEvent('form.submitted'))).toEqual([]);
    expect(steps({ nonsense: true })).toEqual([]);
    // Through a table, a tidied field, a saved detail and a repeat.
    createLookupTable(ctx, { name: 'Lines', columns: ['line'] });
    const text = (tag: string) => act('s', 'send_sms', { text: tag });
    expect(
      steps(
        flow(
          write('r'),
          act('r', 'save_row', { table: 'Lines', values: { line: '{{steps.w.text}}' } }, 'f'),
          act('f', 'find_row', { table: 'lines', value: '1' }, 's'),
          text('{{steps.f.line}}'),
        ),
      ),
    ).toEqual(['s']);
    expect(
      steps(
        flow(
          write('t'),
          act('t', 'tidy_data', { field: 'lastName', text: '{{steps.w.text}}' }, 's'),
          text('{{lastName}}'),
        ),
      ),
    ).toEqual(['s']);
    expect(
      steps(
        flow(
          write('x'),
          act(
            'x',
            'ai_extract',
            { text: '{{steps.w.text}}', fields: [{ name: 'a' }, { saveTo: 'mood' }] },
            's',
          ),
          text('{{custom.mood}}'),
        ),
      ),
    ).toEqual(['s']);
    expect(
      steps(
        flow(
          write('s'),
          act('s', 'for_each', {
            list: '{{steps.w.text}}',
            action: 'send_sms',
            params: { text: '{{item}}' },
          }),
        ),
      ),
    ).toEqual(['s']);
    // Sorting only picks one of the business's own words, and an unknown repeat sends nothing.
    expect(
      steps(
        flow(
          act('k', 'ai_sort', { categories: ['A'] }, 'e'),
          act('e', 'for_each', {}, 's'),
          text('{{steps.k.category}}'),
        ),
      ),
    ).toEqual([]);
  });

  it('go out unread only when an owner says so for that step', async () => {
    const { ctx, registry, ann, texts } = setup();
    const user = (name: string, role: 'owner' | 'admin'): Ctx => {
      const u = createUser(ctx, {
        name,
        role,
        email: `${name}@bloom.example`,
        password: 'orchid-lamp-42',
      });
      return { ...ctx, actor: { kind: 'user', id: u.id, name } };
    };
    const [owner, admin] = [user('sam', 'owner'), user('ada', 'admin')];
    const def = (aiReview?: boolean) =>
      flow(write('s'), {
        ...act('s', 'send_sms', { text: '{{steps.w.text}}' }),
        ...(aiReview === undefined ? {} : { aiReview }),
      });
    for (const who of [ctx, admin]) {
      expect(() => createWorkflow(who, registry, { name: 'X', definition: def(false) })).toThrow(
        'Only an owner',
      );
    }
    const wf = createWorkflow(admin, registry, { name: 'X', definition: def() });
    expect(() => updateWorkflow(admin, registry, wf.id, { definition: def(false) })).toThrow(
      'Only an owner',
    );
    updateWorkflow(owner, registry, wf.id, { definition: def(false) });
    // An admin can still change the rest, or switch the check back on.
    updateWorkflow(admin, registry, wf.id, { definition: def(false) });
    expect(aiReviewSteps(ctx, def(false))).toEqual([{ nodeId: 's', waits: false }]);
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    enrollContact(ctx, wf.id, ann.id);
    await drain(ctx, registry);
    expect(texts).toHaveLength(1);
    // Copies and files start safe again.
    const file = JSON.stringify(exportWorkflow(ctx, registry, wf.id));
    for (const copy of [
      duplicateWorkflow(admin, registry, wf.id),
      importWorkflow(admin, registry, file).workflow,
    ]) {
      expect(JSON.stringify(copy.definition)).not.toContain('aiReview');
    }
  });
});

describe('AI steps while all AI is stopped', () => {
  it('wait, and carry on once it is back', async () => {
    const { ctx, registry, ann } = setup([
      {
        content: '',
        toolCalls: [
          {
            id: '1',
            name: 'update_contact',
            arguments: { contact: 'ann@mail.example', lastName: 'Lee' },
          },
        ],
      },
      'Done.',
    ]);
    setAiStopped(ctx, true);
    const run = await start(
      ctx,
      registry,
      ann.id,
      flow(act('g', 'ai_agent', { goal: 'Set the last name to Lee', allow: ['update_contact'] })),
    );
    expect(run.outcomes()).toEqual(['enrolled', 'postponed']);
    expect(registry.needsFor(ctx, ['ai_write'])).toEqual([
      'All AI is switched off. An owner or admin can turn it on in Settings.',
    ]);
    setAiStopped(ctx, false);
    ctx.advance(HOUR);
    await drain(ctx, registry);
    expect(getEnrollment(ctx, run.id).status).toBe('completed');
    expect(getContact(ctx, ann.id).lastName).toBe('Lee');
  });
});
