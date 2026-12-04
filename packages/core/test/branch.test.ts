import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { listTasks } from '../src/crm/activities.js';
import { createContact } from '../src/crm/contacts.js';
import { builtInActions } from '../src/workflows/actions.js';
import { caseMatches, describeCase, pickCase } from '../src/workflows/branch.js';
import type { WorkflowDefinition } from '../src/workflows/definition.js';
import {
  contactRuns,
  drain,
  enrollContact,
  enrollmentSteps,
  getEnrollment,
  stopEnrollment,
} from '../src/workflows/engine.js';
import { previewWorkflow } from '../src/workflows/preview.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx } from './helpers.js';

const task = (id: string, title: string) => ({
  id,
  type: 'action' as const,
  action: 'create_task',
  params: { title },
  next: null,
});

const def = (value: string): WorkflowDefinition => ({
  trigger: { type: 'manual' },
  entry: 'b',
  nodes: [
    {
      id: 'b',
      type: 'branch',
      value,
      cases: [
        { op: 'equals', compare: 'Lee', label: 'family', next: 't1' },
        { op: 'contains', compare: 'big', next: 't2' },
      ],
      otherwise: 't3',
    },
    task('t1', 'Family'),
    task('t2', 'Big'),
    task('t3', 'Other'),
  ],
});

describe('the choose-a-path step', () => {
  it('compares values in plain ways', () => {
    expect(caseMatches(' Wedding ', { op: 'equals', compare: 'wedding' })).toBe(true);
    expect(caseMatches('a big order', { op: 'contains', compare: 'BIG' })).toBe(true);
    expect(caseMatches('anything', { op: 'contains', compare: '' })).toBe(false);
    expect(caseMatches('', { op: 'is_empty' })).toBe(true);
    expect(caseMatches('x', { op: 'not_empty' })).toBe(true);
    expect(caseMatches('$1,200', { op: 'more_than', compare: '1000' })).toBe(true);
    expect(caseMatches('5', { op: 'less_than', compare: '10' })).toBe(true);
    expect(caseMatches('lots', { op: 'more_than', compare: '1' })).toBe(false);
    expect(caseMatches('5', { op: 'less_than', compare: '' })).toBe(false);
    expect(pickCase('x', [{ op: 'equals', compare: 'y', next: null }])).toBe(-1);
    expect(describeCase({ op: 'more_than', compare: '5' })).toBe('is more than "5"');
    expect(describeCase({ op: 'is_empty' })).toBe('is empty');
    expect(describeCase({ op: 'equals' })).toBe('is ""');
  });

  it('sends each person down the first matching path, or otherwise', async () => {
    const ctx = makeCtx();
    const registry = builtInActions();
    expect(() =>
      createWorkflow(ctx, registry, {
        name: 'Bad',
        definition: { ...def('{{lastName}}'), nodes: def('{{lastName}}').nodes.slice(0, 1) },
      }),
    ).toThrow();
    const wf = createWorkflow(ctx, registry, { name: 'Sort', definition: def('{{lastName}}') });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    const ann = createContact(ctx, { email: 'ann@mail.example', lastName: 'lee' });
    const bo = createContact(ctx, { email: 'bo@mail.example', lastName: 'Bigsby' });
    const cy = createContact(ctx, { email: 'cy@mail.example' });
    const runs = [ann, bo, cy].map((c) => enrollContact(ctx, wf.id, c.id));
    await drain(ctx, registry);
    expect(
      [ann, bo, cy].map((c) => listTasks(ctx, { contactId: c.id }).items.map((t) => t.title)),
    ).toEqual([['Family'], ['Big'], ['Other']]);
    expect(enrollmentSteps(ctx, runs[0]?.id ?? '')[1]).toMatchObject({
      outcome: 'branch',
      detail: { value: 'lee', path: 'family' },
    });
    expect(enrollmentSteps(ctx, runs[1]?.id ?? '')[1]?.detail).toMatchObject({
      path: 'contains "big"',
    });
    expect(enrollmentSteps(ctx, runs[2]?.id ?? '')[1]?.detail).toMatchObject({
      path: 'otherwise',
    });
    expect(previewWorkflow(ctx, registry, def('{{lastName}}'), ann.id).steps[0]?.says).toBe(
      'Chooses a path by {{lastName}}: it is "Lee"',
    );
    expect(previewWorkflow(ctx, registry, def('{{lastName}}'), cy.id).steps[0]?.says).toBe(
      'Chooses a path by {{lastName}}: otherwise',
    );
  });

  it('takes the "if it fails" path after the last try, with the error', async () => {
    const ctx = makeCtx();
    const registry = builtInActions().register({
      name: 'flaky',
      label: 'Flaky',
      description: 'Always fails',
      params: z.object({}).strict(),
      run: () => {
        throw new Error('the shop is closed');
      },
    });
    const wf = createWorkflow(ctx, registry, {
      name: 'Careful',
      definition: {
        trigger: { type: 'manual' },
        entry: 'f',
        nodes: [
          { id: 'f', type: 'action', action: 'flaky', next: 'ok', onError: 'oops' },
          task('ok', 'All good'),
          task('oops', 'Failed: {{steps.f.error}}'),
        ],
      },
    });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    const c = createContact(ctx, { email: 'ann@mail.example' });
    const run = enrollContact(ctx, wf.id, c.id);
    for (let i = 0; i < 3; i += 1) {
      await drain(ctx, registry);
      ctx.advance(11 * 60_000);
    }
    await drain(ctx, registry);
    expect(listTasks(ctx, {}).items.map((t) => t.title)).toEqual(['Failed: the shop is closed']);
    expect(enrollmentSteps(ctx, run.id).map((s) => s.outcome)).toContain('failed_path');
    expect(getEnrollment(ctx, run.id).status).toBe('completed');

    // With the "if it fails" path joined to nothing, the run still stops as failed.
    const plain = createWorkflow(ctx, registry, {
      name: 'Plain',
      definition: {
        trigger: { type: 'manual' },
        entry: 'f',
        nodes: [{ id: 'f', type: 'action', action: 'flaky', next: null, onError: null }],
      },
    });
    setWorkflowStatus(ctx, registry, plain.id, 'active');
    const run2 = enrollContact(ctx, plain.id, c.id);
    for (let i = 0; i < 3; i += 1) {
      await drain(ctx, registry);
      ctx.advance(11 * 60_000);
    }
    expect(getEnrollment(ctx, run2.id).status).toBe('failed');
  });

  it('lists a person’s runs, and takes them out of one by hand', async () => {
    const ctx = makeCtx();
    const registry = builtInActions();
    const wf = createWorkflow(ctx, registry, {
      name: 'Sequence',
      definition: {
        trigger: { type: 'manual' },
        entry: 'w',
        nodes: [{ id: 'w', type: 'wait', duration: { days: 3 }, next: 't' }, task('t', 'Call')],
      },
    });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    const c = createContact(ctx, { email: 'ann@mail.example' });
    const run = enrollContact(ctx, wf.id, c.id);
    await drain(ctx, registry);
    expect(contactRuns(ctx, c.id)).toEqual([
      expect.objectContaining({ id: run.id, workflowName: 'Sequence', status: 'active' }),
    ]);
    expect(stopEnrollment(ctx, run.id).status).toBe('exited');
    expect(() => stopEnrollment(ctx, run.id)).toThrow('already finished');
    ctx.advance(4 * 86_400_000);
    await drain(ctx, registry);
    expect(listTasks(ctx, {}).items).toHaveLength(0);
  });
});
