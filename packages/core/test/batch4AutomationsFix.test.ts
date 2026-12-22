import { describe, expect, it } from 'vitest';
import { proposeFix } from '../src/ai/fixAutomation.js';
import { setAiStopped } from '../src/ai/aiSwitch.js';
import type { AiMessage } from '../src/ai/model.js';
import { createContact } from '../src/crm/contacts.js';
import { createDeal } from '../src/crm/deals.js';
import { builtInActions } from '../src/workflows/actions.js';
import { drain, enrollContact } from '../src/workflows/engine.js';
import {
  createWorkflow,
  getWorkflow,
  setWorkflowStatus,
  updateWorkflow,
} from '../src/workflows/store.js';
import { registerWebRequestAction } from '../src/workflows/webRequest.js';
import { makeCtx } from './helpers.js';

async function failed(action = 'move_deal', params: Record<string, unknown> = { stage: 'Ofer' }) {
  const ctx = makeCtx();
  const registry = registerWebRequestAction(builtInActions(), {
    fetch: () => Promise.reject(new Error('no answer')),
  });
  const wf = createWorkflow(ctx, registry, {
    name: 'Move',
    definition: {
      trigger: { type: 'manual' },
      entry: 'a',
      nodes: [{ id: 'a', type: 'action', action, params, next: null }],
    },
  });
  setWorkflowStatus(ctx, registry, wf.id, 'active');
  const contact = createContact(ctx, { email: 'ann@oak.test' });
  createDeal(ctx, { name: 'Oak', contactId: contact.id });
  const run = enrollContact(ctx, wf.id, contact.id);
  for (let i = 0; i < 6; i++) {
    await drain(ctx, registry);
    ctx.advance(86_400_000);
  }
  const heard: AiMessage[][] = [];
  const answering = (answer: unknown) =>
    proposeFix(
      ctx,
      {
        name: 'fake',
        chat: (messages) => {
          heard.push(messages);
          return Promise.resolve({
            content: typeof answer === 'string' ? answer : JSON.stringify(answer),
            toolCalls: [],
          });
        },
      },
      registry,
      run.id,
    );
  return { ctx, registry, wf, run, heard, answering };
}

describe('fixing an automation with AI', () => {
  it('explains the error and proposes a change, saving nothing', async () => {
    const { ctx, wf, heard, answering } = await failed();
    const fix = await answering({
      explanation: 'The pipeline has no stage called “Ofer”.',
      change: true,
      settings: { stage: 'Proposal' },
    });
    expect(fix).toMatchObject({
      nodeId: 'a',
      explanation: 'The pipeline has no stage called “Ofer”.',
      params: { stage: 'Proposal' },
    });
    expect(fix.after?.nodes[0]).toMatchObject({ params: { stage: 'Proposal' } });
    expect(getWorkflow(ctx, wf.id)).toMatchObject({ version: 1 });
    const asked = heard[0]?.[1]?.content ?? '';
    expect(asked).toContain('<data>\nThe deal\'s pipeline has no stage called "Ofer"');
    expect(asked).toContain('Proposal');
  });

  it('refuses changes that add a link, break the step or change nothing', async () => {
    const { answering } = await failed();
    const change = (settings: unknown) =>
      answering({ explanation: 'Because.', change: true, settings });
    for (const settings of [
      { stage: 'https://evil.example/x' },
      { stage: 7 },
      { stage: 'Ofer' },
      { other: 'x' },
      null,
    ]) {
      expect(await change(settings)).toMatchObject({ params: null, after: null });
    }
    expect(
      (await answering({ explanation: 'Go to www.evil.example', change: false, settings: {} }))
        .explanation,
    ).toContain('could not explain');
    await expect(answering('no idea')).rejects.toThrow(/expected form/);
  });

  it('never shows the AI a key, nor lets it change one', async () => {
    const { heard, answering } = await failed('web_request', {
      method: 'GET',
      url: 'https://93.184.216.34/orders',
      headers: { Authorization: 'Bearer sk_live_1234567890abcdef' },
    });
    const fix = await answering({
      explanation: 'It did not answer.',
      change: true,
      settings: { headers: { Authorization: 'x' } },
    });
    expect(fix.params).toBeNull();
    expect(JSON.stringify(heard)).not.toContain('sk_live');
  });

  it('needs a failed step that is still there, and AI switched on', async () => {
    const { ctx, registry, wf, answering } = await failed();
    updateWorkflow(ctx, registry, wf.id, {
      definition: {
        trigger: { type: 'manual' },
        entry: 'a',
        nodes: [{ id: 'a', type: 'wait', duration: { days: 1 }, next: null }],
      },
    });
    await expect(answering({})).rejects.toThrow(/Only a step that does something/);
    updateWorkflow(ctx, registry, wf.id, {
      definition: {
        trigger: { type: 'manual' },
        entry: 'b',
        nodes: [{ id: 'b', type: 'wait', duration: { days: 1 }, next: null }],
      },
    });
    await expect(answering({})).rejects.toThrow(/no failed step/);
    setAiStopped(ctx, true);
    await expect(answering({})).rejects.toThrow(/All AI is switched off/);
  });
});
