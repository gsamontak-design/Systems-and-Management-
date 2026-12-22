import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ChatModel, ChatReply } from '@sam/core';
import { createBackground } from '../src/connections.js';
import { owner, teammate } from './kit.js';

const call = (name: string, args: unknown): ChatReply => ({
  content: '',
  toolCalls: [{ id: name, name, arguments: args }],
});
function scripted(...replies: ChatReply[]): ChatModel {
  return {
    name: 'fake',
    chat: () => Promise.resolve(replies.shift() ?? { content: 'Finished.', toolCalls: [] }),
  };
}
const agent = {
  name: 'Greeter',
  goal: 'Say hello to everyone who is new this week.',
  tools: { create_task: 'ask' },
};
const shop = fileURLToPath(new URL('../../core/test/batch2Agents.fakeApp.ts', import.meta.url));

interface Run {
  id: string;
  status: string;
  steps: { changeId?: string }[];
}

describe('AI agents over the app API', () => {
  it('makes, runs, reads and deletes an agent', async () => {
    const { ok } = await owner({ model: scripted(call('create_task', { title: 'Say hello' })) });
    expect(await ok<unknown[]>('readyAgents')).toHaveLength(4);
    const { id } = await ok<{ id: string }>('saveAiAgent', { agent });
    await ok('saveAiAgent', { id, agent: { ...agent, name: 'Host' } });
    await ok('saveAiAgentNotes', { id, notes: 'Be brief' });
    const run = await ok<Run>('runAiAgent', { id });
    expect(run.status).toBe('running');
    await expect
      .poll(async () => (await ok<Run>('aiAgentRun', { id: run.id })).status)
      .toBe('done');
    const seen = await ok<{ agent: { memory: string }; runs: Run[] }>('aiAgent', { id });
    expect(seen.agent.memory).toBe('Be brief');
    const changeId = seen.runs[0]?.steps[0]?.changeId;
    expect(await ok('decideChange', { id: changeId, approve: true })).toMatchObject({
      status: 'applied',
    });
    expect(await ok<unknown[]>('aiAgents')).toHaveLength(1);
    await ok('deleteAiAgent', { id });
    expect(await ok('aiAgents')).toEqual([]);
  });

  it('keeps skills and rules', async () => {
    const { ok, call: ask } = await owner();
    const skill = await ok<{ id: string }>('saveAiSkill', {
      skill: { name: 'Refunds', useWhen: 'someone wants a refund', instructions: 'Swap it first.' },
    });
    expect(await ok<unknown[]>('aiSkills')).toHaveLength(1);
    await ok('deleteAiSkill', { id: skill.id });
    await ok('setAiToolRule', { tool: 'create_task', rule: 'never' });
    const rules = await ok<{ key: string; rule: string }[]>('aiToolRules');
    expect(rules.find((r) => r.key === 'create_task')?.rule).toBe('never');
    expect((await ask('setAiToolRule', { tool: 'create_invoice', rule: 'allow' })).status).toBe(
      400,
    );
    // Without an AI on this computer there is nothing to run.
    const { id } = await ok<{ id: string }>('saveAiAgent', { agent });
    expect((await ask('runAiAgent', { id })).status).toBe(409);
  });

  it('connects other apps, for the owner only, and keeps the token out of the log', async () => {
    const {
      ok,
      call: ask,
      ctx,
      base,
    } = await owner({
      fetch: () => Promise.resolve(new Response('', { status: 401 })),
    });
    const admin = await teammate(ctx, base, 'admin');
    const staff = await teammate(ctx, base, 'staff');
    const app = { name: 'Shop', command: process.execPath, args: [shop, 'stdio'], confirmed: true };
    expect(await admin('connectedApps')).toBe(403);
    expect(await admin('connectApp', { app })).toBe(403);
    expect(await admin('aiAgents')).toBe(200);
    expect(await staff('aiAgents')).toBe(403);
    expect(await staff('aiToolRules')).toBe(403);
    const refused = await ask('connectApp', {
      app: { name: 'Web', url: 'http://localhost:9/mcp', token: 'very-hidden' },
    });
    expect(refused.body.error?.message).toContain('refused the access token');
    const { id } = await ok<{ id: string }>('connectApp', { app });
    expect(await ok('refreshConnectedApp', { id })).toMatchObject({ error: null });
    expect(await ok<unknown[]>('connectedApps')).toHaveLength(1);
    await ok('removeConnectedApp', { id });
    expect(await ok('connectedApps')).toEqual([]);
    const log = ctx.db.prepare('SELECT summary, details FROM audit_log').all();
    expect(JSON.stringify(log)).not.toContain('very-hidden');
  });

  it('runs scheduled agents in the background', async () => {
    const { ctx, ok } = await owner();
    const { id } = await ok<{ id: string }>('saveAiAgent', {
      agent: { ...agent, schedule: { every: 'hour', at: '00:00' } },
    });
    const background = createBackground(ctx, { model: null, chatModel: scripted() });
    ctx.advance(3_600_000);
    await background.runJob('agents');
    expect(await ok('aiAgent', { id })).toMatchObject({ runs: [{ startedBy: 'schedule' }] });
  });
});
