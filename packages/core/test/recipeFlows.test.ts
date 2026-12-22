import { describe, expect, it } from 'vitest';
import type { ChatModel, ChatReply } from '../src/ai/model.js';
import { askAssistant } from '../src/ai/assistant.js';
import { describeRecipe, recipeNeeds, recipeToWorkflow, type Recipe } from '../src/ai/recipes.js';
import { createSegment } from '../src/crm/segments.js';
import { builtInActions } from '../src/workflows/actions.js';
import { registerAgentAction } from '../src/workflows/agentStep.js';
import { registerAiActions } from '../src/workflows/aiSteps.js';
import { registerAppActions, saveAppConnection } from '../src/workflows/apps.js';
import { makeCtx } from './helpers.js';

const fakeModel: ChatModel = {
  name: 'fake',
  chat: () => Promise.resolve({ content: '', toolCalls: [] }),
};

function setup(aiOn = false) {
  const ctx = makeCtx();
  const registry = registerAppActions(
    registerAgentAction(
      registerAiActions(builtInActions(), () => (aiOn ? fakeModel : null)),
      () => (aiOn ? fakeModel : null),
    ),
  );
  return { ctx, registry };
}

const triage: Recipe = {
  name: 'Chat triage',
  startWhen: 'chat.received',
  steps: [
    { do: 'ai_sort', with: { text: '{{trigger.text}}', categories: ['Wedding', 'Other'] } },
    {
      choose: '{{steps.s1.category}}',
      paths: [
        {
          when: 'equals',
          is: 'Wedding',
          steps: [
            { do: 'slack_message', with: { message: 'Wedding: {{firstName}}' } },
            { wait: { days: 1 } },
          ],
        },
        { when: 'is_empty', steps: [] },
      ],
      otherwise: [{ do: 'create_task', with: { title: 'Answer {{firstName}}' } }],
    },
    { do: 'add_tag', with: { tag: 'triaged' } },
  ],
};

describe('automations drawn from a description', () => {
  it('numbers steps in order, branches, and joins the paths up again', () => {
    const { ctx, registry } = setup();
    const def = recipeToWorkflow(ctx, { ...triage, steps: triage.steps.slice(0, 2) }, registry);
    expect(def.nodes.map((n) => [n.id, n.type])).toEqual([
      ['s1', 'action'],
      ['s2', 'branch'],
      ['s3', 'action'],
      ['s4', 'wait'],
      ['s5', 'action'],
    ]);
    const branch = def.nodes.find((n) => n.id === 's2');
    expect(branch).toMatchObject({
      value: '{{steps.s1.category}}',
      cases: [
        { op: 'equals', compare: 'Wedding', next: 's3' },
        { op: 'is_empty', next: null },
      ],
      otherwise: 's5',
    });
    // Paths sit side by side under the choice, and everything below the start box at the top.
    expect(def.nodes.map((n) => n.ui)).toEqual([
      { x: 0, y: 140 },
      { x: 0, y: 280 },
      { x: 0, y: 420 },
      { x: 0, y: 560 },
      { x: 520, y: 420 },
    ]);
    expect(def.nodes.find((n) => n.id === 's1')).toMatchObject({ next: 's2' });
    expect(describeRecipe(triage, registry)).toBe(
      'When chat.received: AI: sort into a category, then choose by {{steps.s1.category}} (if it is "Wedding": Slack: post a message, then wait 1 day; if it is empty: nothing; otherwise: Create a task), then add_tag',
    );
    expect(
      describeRecipe(
        {
          name: 'x',
          startWhen: 'manual',
          steps: [{ choose: '{{x}}', paths: [{ when: 'not_empty', steps: [] }] }],
        },
        registry,
      ),
    ).toBe('Started by hand: choose by {{x}} (if it is not empty: nothing)');
  });

  it('reads a wait written as an action as the wait it means', () => {
    const { ctx, registry } = setup();
    const recipe: Recipe = {
      name: 'Call after form',
      startWhen: 'form.submitted',
      steps: [
        { do: 'wait', with: { days: 3 } },
        { do: 'create_task', with: { title: 'Call' } },
      ],
    };
    const def = recipeToWorkflow(ctx, recipe, registry);
    expect(def.nodes.map((n) => n.type)).toEqual(['wait', 'action']);
    expect(describeRecipe(recipe, registry)).toBe(
      'When form.submitted: wait 3 days, then Create a task',
    );
    // A wait with no time is still an unknown step.
    expect(() =>
      recipeToWorkflow(ctx, { ...recipe, steps: [{ do: 'Delay', with: { days: 0 } }] }, registry),
    ).toThrow('unknown action');
  });

  it('paths rejoin at the step after the choice', () => {
    const { ctx, registry } = setup();
    const def = recipeToWorkflow(
      ctx,
      {
        ...triage,
        steps: [
          ...triage.steps.slice(0, 2),
          { do: 'notify_team', with: { message: 'Triaged {{firstName}}' } },
        ],
      },
      registry,
    );
    expect(def.nodes.find((n) => n.id === 's4')).toMatchObject({ next: 's6' });
    expect(def.nodes.find((n) => n.id === 's5')).toMatchObject({ next: 's6' });
    expect(def.nodes.find((n) => n.id === 's2')).toMatchObject({
      cases: [{ next: 's3' }, { next: 's6' }],
    });
  });

  it('runs on a schedule for a saved list, by name', () => {
    const { ctx, registry } = setup();
    const recipe: Recipe = {
      name: 'Weekly',
      startWhen: 'schedule',
      schedule: { every: 'week', weekday: 5, at: '10:00', list: 'vip customers' },
      steps: [{ do: 'create_task', with: { title: 'Check in' } }],
    };
    expect(() => recipeToWorkflow(ctx, recipe, registry)).toThrow(
      'there is no list called "vip customers" (lists: none yet)',
    );
    const list = createSegment(ctx, {
      name: 'VIP customers',
      filter: { field: 'lifecycleStage', op: 'eq', value: 'customer' },
    });
    expect(recipeToWorkflow(ctx, recipe, registry).trigger).toEqual({
      type: 'schedule',
      every: 'week',
      weekday: 5,
      at: '10:00',
      segmentId: list.id,
    });
    expect(
      recipeToWorkflow(
        ctx,
        { ...recipe, schedule: { every: 'month', dayOfMonth: 3, list: 'VIP customers' } },
        registry,
      ).trigger,
    ).toEqual({ type: 'schedule', every: 'month', dayOfMonth: 3, segmentId: list.id });
    expect(describeRecipe(recipe, registry)).toBe(
      'every Friday at 10:00, for the list vip customers: Create a task',
    );
    const noSchedule = { ...recipe, schedule: undefined };
    expect(() => recipeToWorkflow(ctx, noSchedule, registry)).toThrow('needs a schedule');
    expect(describeRecipe(noSchedule, registry)).toBe('When schedule: Create a task');
    try {
      recipeToWorkflow(ctx, noSchedule, registry);
    } catch (e) {
      expect((e as Error).message).not.toContain('Events you can use');
    }
  });

  it('says what to connect before it can run', async () => {
    const { ctx, registry } = setup();
    expect(recipeNeeds(ctx, triage, registry)).toEqual([
      'Turn on the local AI in Settings > Connections',
      'Connect Slack in Settings > Connections',
    ]);
    saveAppConnection(ctx, 'slack', {
      webhookUrl: 'https://hooks.slack.com/services/T000/B000/XXXX',
    });
    expect(recipeNeeds(ctx, triage, registry)).toEqual([
      'Turn on the local AI in Settings > Connections',
    ]);
    const on = setup(true);
    expect(on.registry.needsFor(on.ctx, ['ai_agent', 'ai_write', 'create_task', 'nope'])).toEqual(
      [],
    );
    expect(
      on.registry.needsFor(on.ctx, [
        'teams_message',
        'discord_message',
        'sheets_add_row',
        'notion_add_page',
        'airtable_add_record',
      ]),
    ).toHaveLength(5);
    expect(() => on.registry.addNeed(['nope'], () => null)).toThrow('not registered');
    // A second need only shows once the first is met.
    let first: string | null = 'first';
    on.registry.addNeed(['create_task'], () => first).addNeed(['create_task'], () => 'second');
    expect(on.registry.needsFor(on.ctx, ['create_task'])).toEqual(['first']);
    first = null;
    expect(on.registry.needsFor(on.ctx, ['create_task'])).toEqual(['second']);

    // The assistant's draft says what is still to connect.
    const replies: ChatReply[] = [
      {
        content: '',
        toolCalls: [
          {
            id: 'd',
            name: 'draft_workflow',
            arguments: { ...triage, steps: triage.steps.slice(0, 2) },
          },
        ],
      },
      { content: 'Drafted.', toolCalls: [] },
    ];
    const model: ChatModel = {
      name: 'scripted',
      chat: () => Promise.resolve(replies.shift() ?? { content: '', toolCalls: [] }),
    };
    const answer = await askAssistant(ctx, model, 'Make an automation: triage chats', { registry });
    expect(answer.changes[0]?.summary).toContain(
      'Before turning it on: Turn on the local AI in Settings > Connections',
    );
  });
});
