import { describe, expect, it } from 'vitest';
import { getWorkflow, listWorkflows } from '@sam/core';
import { OPERATIONS } from '../src/api.js';
import { NOT_IN_PRACTICE } from '../src/practice.js';
import { makeCtx } from '../../core/test/helpers.js';
import { owner, teammate } from './kit.js';

const says = (message: string) => ({
  trigger: { type: 'manual' },
  entry: 'a',
  nodes: [{ id: 'a', type: 'action', action: 'notify_team', params: { message }, next: null }],
});

describe('looking at automations before they run', () => {
  it('goes by who may do what', async () => {
    const { ok, call, base, ctx } = await owner();
    const admin = await teammate(ctx, base, 'admin');
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('setAutomationChecks', { on: true })).toBe(403);
    await ok('setAutomationChecks', { on: true });
    const wf = await ok<{ id: string }>('createWorkflow', { name: 'Hi', definition: says('one') });
    expect((await call('setWorkflowStatus', { id: wf.id, status: 'active' })).status).toBe(409);
    await ok('requestWorkflowCheck', { id: wf.id, note: 'Look' });
    expect(await ok('automationChecks')).toMatchObject({ on: true, items: [{ name: 'Hi' }] });
    const yes = { id: wf.id, version: 1, approved: true };
    expect((await call('decideWorkflowCheck', yes)).status).toBe(403);
    expect(await staff('decideWorkflowCheck', yes)).toBe(403);
    expect(await admin('decideWorkflowCheck', { ...yes, answer: 'Good' })).toBe(200);
    expect(await ok('workflowCheck', { id: wf.id })).toMatchObject({
      status: 'approved',
      decidedBy: 'admin',
      before: null,
    });
    await ok('setWorkflowStatus', { id: wf.id, status: 'active' });
    expect(await ok('workflowVersion', { id: wf.id, version: 1 })).toEqual(says('one'));
    expect(await ok('eventDetails', { eventType: 'page.viewed' })).toContain('url');
  });

  it('moves an automation out of the practice copy as the person themselves', async () => {
    const real = makeCtx();
    const { ok, ctx, call } = await owner();
    expect((await call('practiceMoves')).status).toBe(409);
    expect(ctx).toBeDefined();
    // Inside a practice copy, sign-in is the real one's: both sides use one test workspace.
    const inside = await owner({ practiceOf: real });
    const wf = await inside.ok<{ id: string }>('createWorkflow', {
      name: 'New idea',
      definition: says('one'),
    });
    expect(
      (await inside.ok<{ id: string; state: string }[]>('practiceMoves')).find(
        (m) => m.id === wf.id,
      )?.state,
    ).toBe('new');
    await inside.ok('moveToReal', { id: wf.id });
    expect(getWorkflow(real, wf.id)).toMatchObject({ name: 'New idea', status: 'draft' });
    expect(
      real.db
        .prepare("SELECT actor_name FROM audit_log WHERE action = 'automation.moved'")
        .pluck()
        .get(),
    ).toBe('Sam');
    expect(listWorkflows(real)).toHaveLength(1);
    await ok('me');
  });

  it('keeps people who see only part of the records out', () => {
    for (const name of ['requestWorkflowCheck', 'decideWorkflowCheck', 'moveToReal']) {
      const op = OPERATIONS[name];
      if (op === undefined) throw new Error(name);
      expect(op.permission).toBe('automate');
    }
  });

  it('keeps accounts, bots and live links for people who set up connections', async () => {
    const said: string[] = [];
    const { ok, call, base, ctx } = await owner({
      fetch: (url) => {
        said.push(url as string);
        return Promise.resolve(Response.json({ id: '1', name: 'help' }));
      },
    });
    const staff = await teammate(ctx, base, 'staff');
    const account = {
      app: 'slack',
      name: 'Leeds',
      settings: { webhookUrl: 'https://hooks.slack.com/services/hush' },
    };
    const link = {
      name: 'Orders',
      secretUrl: 'wss://live.example.com/?key=hush',
      authorization: 'hush',
      firstMessage: 'hush',
      emailField: 'email',
    };
    const token = 'hush'.repeat(10);
    const channel = '222222222222222222';
    for (const [op, args] of [
      ['addAppAccount', account],
      ['saveDiscordBot', { token }],
      ['addDiscordChannel', { channel }],
      ['addLiveLink', { link }],
      ['liveLinks', {}],
      ['discordInbox', {}],
    ] as const) {
      expect(await staff(op, args)).toBe(403);
    }
    const added = await ok<{ id: string }>('addAppAccount', account);
    await ok('saveDiscordBot', { token });
    await ok('addDiscordChannel', { channel });
    const live = await ok<{ id: string }>('addLiveLink', { link });
    await ok('switchLiveLink', { id: live.id, on: true });
    expect(said).toHaveLength(2);
    const shown = await Promise.all(
      ['appAccounts', 'discordInbox', 'liveLinks', 'secretStatus'].map(async (op) =>
        JSON.stringify((await call(op)).body),
      ),
    );
    expect(shown.join()).not.toContain('hush');
    // Nor does the activity log keep them.
    const log = ctx.db.prepare('SELECT details FROM audit_log').pluck().all().join();
    expect(log).toContain('Orders');
    expect(log).not.toContain('hush');
    await ok('removeAppAccount', { id: added.id });
    await ok('removeDiscordChannel', { id: channel });
    await ok('removeDiscordBot');
    await ok('removeLiveLink', { id: live.id });
    expect(await ok('liveLinks')).toEqual([]);
  });

  it('lets an automation builder make PDF layouts, and explains when there is no AI', async () => {
    const { ok, call, base, ctx } = await owner({ model: null });
    const staff = await teammate(ctx, base, 'staff');
    const layout = { name: 'Letter', heading: 'Hi {{firstName}}', body: 'Hello' };
    const made = await ok<{ id: string }>('savePdfLayout', { layout });
    expect(await staff('savePdfLayout', { layout })).toBe(403);
    expect(await staff('proposeFix', { id: 'x' })).toBe(403);
    expect((await call('proposeFix', { id: 'x' })).status).toBeGreaterThanOrEqual(400);
    await ok('savePdfLayout', { id: made.id, layout: { ...layout, footer: 'Bye' } });
    expect(await ok('pdfLayouts')).toMatchObject([{ name: 'Letter', footer: 'Bye' }]);
    await ok('deletePdfLayout', { id: made.id });
  });

  it('connects nothing from inside the practice copy', () => {
    for (const name of [
      'addAppAccount',
      'removeAppAccount',
      'saveDiscordBot',
      'addDiscordChannel',
      'addLiveLink',
      'switchLiveLink',
    ]) {
      expect(NOT_IN_PRACTICE.has(name)).toBe(true);
    }
  });
});
