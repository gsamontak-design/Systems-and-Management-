import { describe, expect, it } from 'vitest';
import { registerAppActions, builtInActions } from '@sam/core';
import { owner, teammate } from './kit.js';

const definition = (message: string) => ({
  trigger: { type: 'manual' },
  entry: 's',
  nodes: [{ id: 's', type: 'action', action: 'stop_with_error', params: { message }, next: null }],
});

describe('app API: automation extras', () => {
  it('copies, downloads and brings in automations, and says how they did', async () => {
    const { ok, call, ctx, base, ids } = await owner();
    const wf = await ok<{ id: string }>('createWorkflow', {
      name: 'Stopper',
      definition: definition('No {{firstName}}'),
    });
    const copy = await ok<{ name: string; status: string }>('duplicateWorkflow', { id: wf.id });
    expect(copy).toMatchObject({ name: 'Stopper copy', status: 'draft' });
    const file = await ok('exportWorkflow', { id: wf.id });
    expect(file).toMatchObject({ format: 'sam-automation', version: 1, name: 'Stopper' });
    const made = await ok<{ workflow: { name: string }; notes: string[] }>('importWorkflow', {
      text: JSON.stringify(file),
    });
    expect(made).toMatchObject({ workflow: { name: 'Stopper 2', status: 'draft' }, notes: [] });
    const bad = await call('importWorkflow', { text: 'hello' });
    expect(bad.status).toBe(400);
    expect(bad.body.error?.message).toContain('not an automation file');

    await ok('setWorkflowStatus', { id: wf.id, status: 'active' });
    const run = await ok<{ enrollment: { status: string } }>('runWorkflow', {
      workflowId: wf.id,
      contactId: ids.ann,
    });
    expect(run.enrollment.status).toBe('failed');
    expect(await ok('workflowResults', { id: wf.id })).toMatchObject({
      started: 1,
      failed: 1,
      successRate: 0,
      failures: [{ nodeId: 's', message: 'No Ann', count: 1 }],
    });
    expect(await ok('automationRates')).toMatchObject({ [wf.id]: 0 });

    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('workflowResults', { id: wf.id })).toBe(200);
    for (const op of ['duplicateWorkflow', 'exportWorkflow', 'importWorkflow']) {
      expect(await viewer(op, { id: wf.id, text: '{}' })).toBe(403);
    }
  });

  it('says what a repeated step needs set up', async () => {
    const { ok } = await owner({ registry: registerAppActions(builtInActions()) });
    const needs = await ok<string[]>('workflowNeeds', {
      definition: {
        nodes: [{ action: 'for_each', params: { action: 'slack_message' } }, { type: 'wait' }],
      },
    });
    expect(needs).toEqual([expect.stringContaining('Connect Slack')]);
  });
});
