import { expect, it } from 'vitest';
import { describeRecipe, recipeToWorkflow } from '../src/ai/recipes.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { builtInActions } from '../src/workflows/actions.js';
import { makeCtx } from './helpers.js';

it('drafts "wait until a date" steps', () => {
  const ctx = makeCtx();
  defineCustomField(ctx, { objectType: 'contact', key: 'renewal', label: 'Renewal', type: 'date' });
  const recipe = {
    name: 'Renewals',
    startWhen: 'manual',
    steps: [
      { waitUntil: 'custom.renewal', offsetDays: -3, at: '09:00', ifPassed: 'leave' as const },
      { waitUntil: '2027-01-31' },
      { waitUntil: '2027-02-01', offsetDays: 1 },
    ],
  };
  const definition = recipeToWorkflow(ctx, recipe, builtInActions());
  expect(definition.nodes).toMatchObject([
    { type: 'wait_until', field: 'custom.renewal', offsetDays: -3, at: '09:00', ifPassed: 'leave' },
    { type: 'wait_until', date: '2027-01-31', ifPassed: 'continue' },
    { type: 'wait_until', date: '2027-02-01', offsetDays: 1 },
  ]);
  const words = JSON.stringify(describeRecipe(recipe, builtInActions()));
  expect(words).toContain('wait until 3 days before their renewal');
  expect(words).toContain('wait until 2027-01-31');
  expect(words).toContain('1 day after 2027-02-01');
});
