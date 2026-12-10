import { describe, expect, it } from 'vitest';
import { createContact, getContact } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { contactTimeline } from '../src/events/events.js';
import { builtInActions } from '../src/workflows/actions.js';
import {
  contactRuns,
  drain,
  enrollContact,
  enrollmentSteps,
  retryEnrollment,
} from '../src/workflows/engine.js';
import { getErrorAutomation, setErrorAutomation } from '../src/workflows/errorCatcher.js';
import {
  createWorkflow,
  getWorkflow,
  getWorkflowVersion,
  listWorkflowVersions,
  restoreWorkflowVersion,
  setWorkflowStatus,
  updateWorkflow,
} from '../src/workflows/store.js';
import { tidyValue } from '../src/workflows/tidy.js';
import { makeCtx } from './helpers.js';

const wait = (id: string, days: number, next: string | null = null) => ({
  id,
  type: 'wait',
  duration: { days },
  next,
});
const flow = (nodes: unknown[]) => ({
  trigger: { type: 'manual' },
  entry: (nodes[0] as { id: string }).id,
  nodes,
});

describe('version history', () => {
  it('lists versions newest first and restores an old one as a new version', async () => {
    const ctx = makeCtx();
    const registry = builtInActions();
    const wf = createWorkflow(ctx, registry, { name: 'Welcome', definition: flow([wait('a', 1)]) });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    enrollContact(ctx, wf.id, ann.id); // on version 1
    ctx.advance(1000);
    updateWorkflow(ctx, registry, wf.id, {
      definition: flow([wait('a', 2, 'b'), wait('b', 3)]),
    });
    updateWorkflow(ctx, registry, wf.id, { name: 'Welcome!' }); // a rename is not a version
    expect(listWorkflowVersions(ctx, wf.id)).toMatchObject([
      { version: 2, steps: 2, trigger: 'manual', current: true },
      { version: 1, steps: 1, trigger: 'manual', current: false },
    ]);

    const restored = restoreWorkflowVersion(ctx, registry, wf.id, 1);
    expect(restored.version).toBe(3);
    expect(restored.definition).toEqual(getWorkflowVersion(ctx, wf.id, 1));
    expect(listWorkflowVersions(ctx, wf.id).map((v) => [v.version, v.current])).toEqual([
      [3, true],
      [2, false],
      [1, false],
    ]);
    // Ann keeps the version she started on.
    expect(contactRuns(ctx, ann.id)[0]?.version).toBe(1);
    expect(() => restoreWorkflowVersion(ctx, registry, wf.id, 3)).toThrow(/in use already/);
    expect(() => restoreWorkflowVersion(ctx, registry, wf.id, 9)).toThrow(/not found/i);
    expect(() => listWorkflowVersions(ctx, 'nope')).toThrow(/not found/i);
    await drain(ctx, registry);
  });
});

describe('when an automation fails', () => {
  it('starts the chosen automation with what failed, and never for its own failures', async () => {
    const ctx = makeCtx();
    const registry = builtInActions();
    const make = (name: string, nodes: unknown[]) => {
      const wf = createWorkflow(ctx, registry, {
        name,
        definition: { trigger: { type: 'manual' }, entry: (nodes[0] as { id: string }).id, nodes },
      });
      setWorkflowStatus(ctx, registry, wf.id, 'active');
      return wf;
    };
    // Fails: "Missing" is not an automation.
    const broken = make('Broken', [
      {
        id: 'go',
        type: 'action',
        action: 'start_automation',
        params: { automation: 'Missing' },
        next: null,
      },
    ]);
    const catcher = make('Tell me', [
      {
        id: 'note',
        type: 'action',
        action: 'add_note',
        params: { text: '{{trigger.workflowName}} failed at {{trigger.step}}: {{trigger.error}}' },
        next: 'oops',
      },
      // The catcher itself fails too: it must not start itself again.
      {
        id: 'oops',
        type: 'action',
        action: 'start_automation',
        params: { automation: 'Missing' },
        next: null,
      },
    ]);
    expect(getErrorAutomation(ctx)).toBeNull();
    expect(() => setErrorAutomation(ctx, 'nope')).toThrow(/not found/i);
    expect(setErrorAutomation(ctx, catcher.id)).toBe(catcher.id);
    expect(getErrorAutomation(ctx)).toBe(catcher.id);

    const ann = createContact(ctx, { email: 'ann@mail.example' });
    enrollContact(ctx, broken.id, ann.id);
    for (let i = 0; i < 8; i++) {
      await drain(ctx, registry);
      ctx.advance(11 * 60_000);
    }
    const runs = contactRuns(ctx, ann.id);
    expect(runs.filter((r) => r.workflowId === broken.id).map((r) => r.status)).toEqual(['failed']);
    const caught = runs.filter((r) => r.workflowId === catcher.id);
    expect(caught.map((r) => r.status)).toEqual(['failed']); // ran once, failed, no loop
    const steps = enrollmentSteps(ctx, caught[0]?.id ?? '');
    expect(steps.find((s) => s.nodeId === 'note')?.outcome).toBe('done');
    const failed = contactTimeline(ctx, ann.id).items.filter((e) => e.type === 'workflow.failed');
    expect(failed.find((e) => e.properties.workflowId === broken.id)?.properties).toMatchObject({
      workflowName: 'Broken',
      step: 'go',
      error: 'There is no automation called "Missing"',
    });

    // Switched off, or turned off in settings: nothing starts.
    const bob = createContact(ctx, { email: 'bob@mail.example' });
    setWorkflowStatus(ctx, registry, catcher.id, 'paused');
    enrollContact(ctx, broken.id, bob.id);
    for (let i = 0; i < 8; i++) {
      await drain(ctx, registry);
      ctx.advance(11 * 60_000);
    }
    expect(contactRuns(ctx, bob.id).map((r) => r.workflowId)).toEqual([broken.id]);
    expect(setErrorAutomation(ctx, null)).toBeNull();
    expect(getErrorAutomation(ctx)).toBeNull();
  });
});

describe('tidy up data', () => {
  it('changes text', () => {
    expect(tidyValue('  ann   lee ', 'trim spaces')).toBe('ann lee');
    expect(tidyValue('Ann', 'UPPER CASE')).toBe('ANN');
    expect(tidyValue('ANN', 'lower case')).toBe('ann');
    expect(tidyValue("mary-jane o'NEIL", 'Capitalise Each Word')).toBe("Mary-Jane O'Neil");
    expect(tidyValue('élodie du pont', 'Capitalise Each Word')).toBe('Élodie Du Pont');
    expect(tidyValue('', 'Capitalise Each Word')).toBe('');
    expect(tidyValue(' x ', 'keep as is')).toBe(' x ');
    expect(tidyValue('  ', 'use this if empty', 'friend')).toBe('friend');
    expect(tidyValue('Ann', 'use this if empty', 'friend')).toBe('Ann');
    expect(tidyValue('', 'use this if empty')).toBe('');
  });

  it('does sums, with rounding', () => {
    expect(tidyValue('10', 'add', '5')).toBe('15');
    expect(tidyValue('1,200.5', 'subtract', '0.5')).toBe('1200');
    expect(tidyValue('0.1', 'add', '0.2')).toBe('0.3');
    expect(tidyValue('3', 'multiply by', '1.5')).toBe('4.5');
    expect(tidyValue('10', 'divide by', '3', 2)).toBe('3.33');
    expect(tidyValue('10', 'divide by', '4', 0)).toBe('3');
    expect(tidyValue('-0.001', 'add', '0', 1)).toBe('0');
    expect(() => tidyValue('ten', 'add', '1')).toThrow(/"ten" is not a number/);
    expect(() => tidyValue('', 'add', '1')).toThrow(/not a number/);
    expect(() => tidyValue('1', 'add', 'x')).toThrow(/number to use "x"/);
    expect(() => tidyValue('1', 'divide by', '0')).toThrow(/divide by 0/);
  });

  it('adds days to dates', () => {
    expect(tidyValue('2025-01-31', 'add days to a date', '1')).toBe('2025-02-01');
    expect(tidyValue('2024-03-01T10:00:00Z', 'add days to a date', '-1')).toBe('2024-02-29');
    expect(tidyValue('2025-01-01', 'add days to a date', '0')).toBe('2025-01-01');
    expect(() => tidyValue('2025-02-30', 'add days to a date', '1')).toThrow(/not a date/);
    expect(() => tidyValue('tomorrow', 'add days to a date', '1')).toThrow(/not a date/);
    expect(() => tidyValue('', 'add days to a date', '1')).toThrow(/not a date/);
    expect(() => tidyValue('2025-01-01', 'add days to a date', '1.5')).toThrow(/whole number/);
    expect(() => tidyValue('2025-01-01', 'add days to a date', '')).toThrow(/not a number/);
  });

  it('writes standard and custom fields in a run', async () => {
    const ctx = makeCtx();
    const registry = builtInActions();
    defineCustomField(ctx, { objectType: 'contact', key: 'score', label: 'Score', type: 'number' });
    defineCustomField(ctx, { objectType: 'contact', key: 'renew', label: 'Renew', type: 'date' });
    defineCustomField(ctx, { objectType: 'contact', key: 'vip', label: 'VIP', type: 'boolean' });
    defineCustomField(ctx, { objectType: 'contact', key: 'nick', label: 'Nick', type: 'text' });
    const tidy = (id: string, params: Record<string, unknown>, next: string | null) => ({
      id,
      type: 'action',
      action: 'tidy_data',
      params,
      next,
    });
    const wf = createWorkflow(ctx, registry, {
      name: 'Tidy',
      definition: flow([
        tidy('name', { field: 'firstName', change: 'Capitalise Each Word' }, 'last'),
        tidy(
          'last',
          { field: 'lastName', value: '  {{lastName}} ', change: 'trim spaces' },
          'score',
        ),
        tidy(
          'score',
          { field: 'custom.score', value: '{{custom.score}}', change: 'multiply by', by: '2' },
          'renew',
        ),
        tidy('renew', { field: 'custom.renew', change: 'add days to a date', by: '30' }, 'vip'),
        tidy('vip', { field: 'custom.vip', value: 'yes' }, 'nick'),
        tidy(
          'nick',
          {
            field: 'custom.nick',
            value: '{{custom.nick}}',
            change: 'use this if empty',
            by: '{{firstName}}',
          },
          null,
        ),
      ]),
    });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    const ann = createContact(ctx, {
      email: 'ann@mail.example',
      firstName: 'aNN',
      lastName: 'lee',
      custom: { score: 21, renew: '2025-01-15' },
    });
    const run = enrollContact(ctx, wf.id, ann.id);
    await drain(ctx, registry);
    expect(getContact(ctx, ann.id)).toMatchObject({
      firstName: 'Ann',
      lastName: 'lee',
      custom: { score: 42, renew: '2025-02-14', vip: true, nick: 'Ann' },
    });
    expect(enrollmentSteps(ctx, run.id).find((s) => s.nodeId === 'score')?.detail).toMatchObject({
      field: 'custom.score',
      value: '42',
    });
    expect(getWorkflow(ctx, wf.id).definition.nodes).toHaveLength(6);
  });

  it('fails the step on bad input, and can be tried again from there', async () => {
    const ctx = makeCtx();
    const registry = builtInActions();
    expect(() =>
      createWorkflow(ctx, registry, {
        name: 'Bad field',
        definition: flow([
          {
            id: 'x',
            type: 'action',
            action: 'tidy_data',
            params: { field: 'ownerId' },
            next: null,
          },
        ]),
      }),
    ).toThrow();
    defineCustomField(ctx, { objectType: 'contact', key: 'score', label: 'Score', type: 'number' });
    const wf = createWorkflow(ctx, registry, {
      name: 'Sum',
      definition: flow([
        {
          id: 'sum',
          type: 'action',
          action: 'tidy_data',
          params: { field: 'custom.score', value: '{{firstName}}', change: 'add', by: '1' },
          next: null,
        },
      ]),
    });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
    const run = enrollContact(ctx, wf.id, ann.id);
    for (let i = 0; i < 3; i++) {
      await drain(ctx, registry);
      ctx.advance(11 * 60_000);
    }
    const steps = enrollmentSteps(ctx, run.id);
    expect(steps.at(-1)).toMatchObject({ nodeId: 'sum', outcome: 'failed' });
    expect(steps.at(-1)?.detail.error).toMatch(/"Ann" is not a number/);
    expect(retryEnrollment(ctx, run.id).status).toBe('active');
  });
});
