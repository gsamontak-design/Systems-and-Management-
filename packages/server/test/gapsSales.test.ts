import { expect, it } from 'vitest';
import { owner, teammate } from './kit.js';

it('sets sales goals and shows their progress', async () => {
  const { ok, call, ctx, base } = await owner();
  await ok('saveGoal', { goal: { userId: null, month: '2026-12', amount: 500 } });
  const r = await ok<{ team: { goalId: string; goalCents: number } }>('salesGoals');
  expect(r.team.goalCents).toBe(50_000);
  expect(await ok('copyLastGoals', { month: '2027-01' })).toEqual({ copied: 1 });
  expect(await ok('salesGoals', { month: '2027-01' })).toMatchObject({ month: '2027-01' });
  await ok('deleteGoal', { id: r.team.goalId });
  expect((await call('deleteGoal', { id: r.team.goalId })).status).toBe(404);
  const viewer = await teammate(ctx, base, 'viewer');
  expect(await viewer('salesGoals')).toBe(200);
  expect(await viewer('saveGoal')).toBe(403);
});

it('filters deals, their totals and saved views the same way', async () => {
  const { ok, call, ctx, base } = await owner();
  const [pipeline] = await ok<{ id: string }[]>('pipelines');
  const pipelineId = pipeline?.id ?? '';
  await ok('createDeal', { deal: { name: 'Huge', amount: 9_000_000 } });
  const page = await ok<{ items: { name: string }[] }>('deals', { amountMin: 8_000_000 });
  expect(page.items.map((d) => d.name)).toEqual(['Huge']);
  const totals = await ok<{ home: { amountCents: number } }[]>('pipelineSummary', {
    pipelineId,
    amountMin: 8_000_000,
  });
  expect(totals.reduce((n, s) => n + s.home.amountCents, 0)).toBe(900_000_000);

  const view = { screen: 'deals', name: 'Huge ones', settings: { amountMin: 8_000_000 } };
  const saved = await ok<{ id: string }>('saveView', { view: { ...view, shared: true } });
  expect((await call('saveView', { view })).status).toBe(409);
  expect(await ok('savedViews')).toMatchObject([{ name: 'Huge ones', canDelete: true }]);
  const member = await teammate(ctx, base, 'staff');
  expect(await member('savedViews')).toBe(200);
  expect(await member('deleteSavedView', { id: saved.id })).toBe(403);
  await ok('deleteSavedView', { id: saved.id });
  expect(await ok('savedViews')).toEqual([]);
});

it('lists what changed and defines calculated fields', async () => {
  const { ok, call } = await owner();
  await ok('createDeal', { deal: { name: 'New one', amount: 10 } });
  const r = await ok<{ groups: { change: string; deals: { name: string }[] }[] }>('dealChanges', {
    days: 30,
  });
  expect(r.groups[0]?.change).toBe('created');
  expect(r.groups[0]?.deals.map((d) => d.name)).toContain('New one');
  expect(await ok('dealChanges')).toMatchObject({ unconverted: 0 });

  const field = { objectType: 'deal', key: 'fee', label: 'Fee', type: 'number' };
  const bad = await call('defineCustomField', { field: { ...field, formula: '{nope}' } });
  expect(bad.body.error?.message).toMatch(/no deal field called "nope"/);
  await ok('defineCustomField', { field: { ...field, formula: '{amount} * 0.1' } });
  const deal = await ok<{ custom: unknown }>('createDeal', { deal: { name: 'F', amount: 50 } });
  expect(deal.custom).toEqual({ fee: 5 });
});
