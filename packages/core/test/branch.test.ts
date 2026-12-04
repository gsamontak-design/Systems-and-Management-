import { describe, expect, it } from 'vitest';
import { listTasks } from '../src/crm/activities.js';
import { createContact } from '../src/crm/contacts.js';
import { builtInActions } from '../src/workflows/actions.js';
import { caseMatches, describeCase, pickCase } from '../src/workflows/branch.js';
import type { WorkflowDefinition } from '../src/workflows/definition.js';
import { drain, enrollContact, enrollmentSteps } from '../src/workflows/engine.js';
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
});
