import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createContact, getContact } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { listTasks } from '../src/crm/activities.js';
import { recordEvent } from '../src/events/events.js';
import { RetryLater, builtInActions, type ActionRegistry } from '../src/workflows/actions.js';
import { validateDefinition } from '../src/workflows/definition.js';
import { drain, enrollmentSteps, getEnrollment, listEnrollments } from '../src/workflows/engine.js';
import { splitItems, usedActions } from '../src/workflows/forEach.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { flattenValues } from '../src/workflows/values.js';
import { recipeNeeds } from '../src/ai/recipes.js';
import { makeCtx, type TestCtx } from './helpers.js';

function flow(params: Record<string, unknown>, trigger: unknown = { type: 'manual' }) {
  return {
    trigger,
    entry: 'each',
    nodes: [{ id: 'each', type: 'action', action: 'for_each', params, next: null }],
  };
}

/** Runs a repeat step for a new contact whose "order.placed" event carries `properties`. */
async function runFor(
  ctx: TestCtx,
  registry: ActionRegistry,
  params: Record<string, unknown>,
  properties: Record<string, unknown> = {},
) {
  const wf = createWorkflow(ctx, registry, {
    name: `W ${ctx.newId()}`,
    definition: flow(params, { type: 'event', eventType: 'order.placed' }),
  });
  setWorkflowStatus(ctx, registry, wf.id, 'active');
  const contact = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
  recordEvent(ctx, { type: 'order.placed', contactId: contact.id, properties });
  await drain(ctx, registry);
  const run = listEnrollments(ctx, { workflowId: wf.id })[0];
  if (run === undefined) throw new Error('did not start');
  return { contact, run, log: () => enrollmentSteps(ctx, run.id) };
}

describe('repeat for each item', () => {
  it('reads a JSON list, lines or commas', () => {
    expect(splitItems('a, b,,c ')).toEqual(['a', 'b', 'c']);
    expect(splitItems('Smith, John\r\n\n Ann ')).toEqual(['Smith, John', 'Ann']);
    expect(splitItems('["x"," ",{"n":1},null,3]')).toEqual(['x', '{"n":1}', '3']);
    expect(splitItems('{"a":1,"b":2}')).toEqual(['{"a":1,"b":2}']);
    expect(splitItems('5')).toEqual(['5']);
    expect(splitItems('  ')).toEqual([]);
    expect(splitItems('[broken, list')).toEqual(['[broken', 'list']);
  });

  it('keeps lists of records as JSON next to the tags they already had', () => {
    const v = flattenValues({ items: [{ name: 'Rose' }, { name: 'Fern' }], tags: ['a', 'b'] }, 't');
    expect(v).toEqual({
      't.items': '[{"name":"Rose"},{"name":"Fern"}]',
      't.items.0.name': 'Rose',
      't.items.1.name': 'Fern',
      't.tags': 'a, b',
    });
    const huge = flattenValues([{ x: 'y'.repeat(41_000) }], 't');
    expect(huge.t).toBeUndefined();
  });

  it('makes a task for each record of a list that started the run', async () => {
    const ctx = makeCtx();
    const { contact, log } = await runFor(
      ctx,
      builtInActions(),
      {
        list: '{{trigger.items}}',
        action: 'create_task',
        params: { title: '{{itemNumber}}. Pack {{item.name}} for {{firstName}}' },
      },
      { items: [{ name: 'Rose' }, { name: 'Fern' }] },
    );
    const titles = listTasks(ctx, { contactId: contact.id }).items.map((t) => t.title);
    expect(titles.sort()).toEqual(['1. Pack Rose for Ann', '2. Pack Fern for Ann']);
    expect(log().at(-2)).toMatchObject({
      outcome: 'done',
      detail: { action: 'for_each', ran: 2 },
    });
  });

  it('puts the item into settings an action uses as written, as text only', async () => {
    const ctx = makeCtx();
    defineCustomField(ctx, { objectType: 'contact', key: 'last', label: 'Last', type: 'text' });
    const { contact } = await runFor(
      ctx,
      builtInActions(),
      { list: '{{trigger.a}}', action: 'update_contact', params: { custom: { last: '{{item}}' } } },
      { a: 'one\n{{email}}' },
    );
    expect(getContact(ctx, contact.id).custom.last).toBe('{ {email}}');
  });

  it('stops at 100 items and says how many were left out; an empty list does nothing', async () => {
    const ctx = makeCtx();
    const seen: string[] = [];
    const registry = builtInActions().register({
      name: 'see',
      label: 'See',
      description: 'x',
      params: z.object({}).strict(),
      run: (ac) => {
        seen.push(ac.stepKey);
        return undefined;
      },
    });
    const list = Array.from({ length: 103 }, (_, i) => String(i)).join(',');
    const { run, log } = await runFor(ctx, registry, { list, action: 'see' });
    expect(seen).toHaveLength(100);
    expect(seen[7]).toBe(`${run.id}:each:7`);
    expect(log().at(-2)?.detail).toMatchObject({ ran: 100, leftOut: 3 });
    const none = await runFor(makeCtx(), registry, { list: '{{trigger.none}}', action: 'see' });
    expect(none.log().at(-2)?.detail).toEqual({ action: 'for_each', ran: 0 });
  });

  it('carries on where it stopped after a wait and after a failure, even if the list changed', async () => {
    const ctx = makeCtx();
    defineCustomField(ctx, { objectType: 'contact', key: 'list', label: 'List', type: 'text' });
    const did: string[] = [];
    let trouble: 'later' | 'fail' | null = 'later';
    const registry = builtInActions().register({
      name: 'send',
      label: 'Send',
      description: 'x',
      params: z.object({}).strict(),
      run: ({ ctx: c, contactId, values }) => {
        const item = values?.item ?? '';
        if (item === 'b' && trouble === 'later') {
          trouble = 'fail';
          throw new RetryLater('busy', new Date(c.now().getTime() + 60_000));
        }
        if (item === 'c' && trouble === 'fail') {
          trouble = null;
          throw new Error('broken');
        }
        did.push(item);
        // Like a step that changes the very list it is working through.
        c.db
          .prepare('UPDATE contacts SET custom = ? WHERE id = ?')
          .run(JSON.stringify({ list: 'z,y' }), contactId);
        return undefined;
      },
    });
    const wf = createWorkflow(ctx, registry, {
      name: 'W',
      definition: flow(
        { list: '{{custom.list}}', action: 'send' },
        { type: 'event', eventType: 'contact.created' },
      ),
    });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    createContact(ctx, { email: 'a@b.example', custom: { list: 'a,b,c' } });
    await drain(ctx, registry);
    const run = listEnrollments(ctx, { workflowId: wf.id })[0];
    expect(did).toEqual(['a']);
    ctx.advance(61_000);
    await drain(ctx, registry);
    expect(did).toEqual(['a', 'b']);
    ctx.advance(61_000);
    await drain(ctx, registry);
    expect(did).toEqual(['a', 'b', 'c']);
    expect(getEnrollment(ctx, run?.id ?? '').status).toBe('completed');
    expect(ctx.db.prepare('SELECT COUNT(*) FROM step_items').pluck().get()).toBe(3);
  });

  it('checks the repeated action when it is saved', () => {
    const ctx = makeCtx();
    const registry = builtInActions();
    const save = (params: Record<string, unknown>) => () =>
      validateDefinition(ctx, flow(params), registry);
    expect(save({ list: 'a', action: 'for_each', params: {} })).toThrow(/inside another repeat/);
    expect(save({ list: 'a', action: 'nope' })).toThrow(/no action called "nope"/);
    expect(save({ list: 'a', action: 'create_task' })).toThrow(/params\.title/);
    expect(save({ list: 'a', action: 'create_task', params: { title: '{{item}}' } })).not.toThrow();
  });

  it('says what the repeated action needs set up', () => {
    const ctx = makeCtx();
    const registry = builtInActions().addNeed(['add_note'], () => 'Buy a pen');
    const params = { list: 'a', action: 'add_note', params: { text: 'x' } };
    expect(usedActions('for_each', params)).toEqual(['for_each', 'add_note']);
    expect(usedActions('for_each', undefined)).toEqual(['for_each']);
    expect(usedActions('add_note', { action: 'x' })).toEqual(['add_note']);
    expect(
      recipeNeeds(
        ctx,
        { name: 'R', startWhen: 'manual', steps: [{ do: 'for_each', with: params }] },
        registry,
      ),
    ).toEqual(['Buy a pen']);
  });
});
