import { describe, expect, it } from 'vitest';
import { recipeToWorkflow } from '../src/ai/recipes.js';
import { registerEmailActions } from '../src/channels/actions.js';
import { builtInActions } from '../src/workflows/actions.js';
import { registerAiActions } from '../src/workflows/aiSteps.js';
import { READY_MADE, readyMade } from '../src/workflows/library.js';
import { createWorkflow } from '../src/workflows/store.js';
import { makeCtx } from './helpers.js';

describe('ready-made automations', () => {
  it('all make valid automations, and say what they need', () => {
    const ctx = makeCtx();
    const registry = registerAiActions(
      registerEmailActions(builtInActions(), {
        send: () => Promise.resolve({ providerMessageId: 'x' }),
      }),
      () => null,
    );
    const ids = new Set(READY_MADE.map((r) => r.id));
    expect(ids.size).toBe(READY_MADE.length);
    for (const r of READY_MADE) {
      const definition = recipeToWorkflow(ctx, r.recipe, registry);
      expect(() =>
        createWorkflow(ctx, registry, { name: r.recipe.name, definition }),
      ).not.toThrow();
    }
    const list = readyMade(ctx, registry);
    expect(list).toHaveLength(READY_MADE.length);
    expect(list.find((r) => r.id === 'sort-chats')).toMatchObject({
      area: 'Service',
      needs: ['Turn on the local AI in Settings > Connections'],
    });
    expect(list.find((r) => r.id === 'welcome-leads')?.says).toBe(
      'When form.submitted: Update contact, then Give the contact an owner, then Create a task',
    );
    // Without the AI and email steps, the ones that use them are left out.
    const basic = readyMade(ctx, builtInActions()).map((r) => r.id);
    expect(basic).toContain('welcome-leads');
    expect(basic).not.toContain('sort-chats');
    expect(basic).not.toContain('overdue-invoices');
  });
});
