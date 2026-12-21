import { describe, expect, it } from 'vitest';
import {
  createDeal,
  createUser,
  ensureDefaultPipeline,
  getDealSplit,
  moveDeal,
  runReport,
  salesGoals,
  saveDealSplit,
  setUserDisabled,
  shareOfCents,
  updateDeal,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

function setup() {
  const ctx = makeCtx();
  const person = (name: string) =>
    createUser(ctx, {
      email: `${name.toLowerCase()}@x.com`,
      name,
      role: 'owner',
      password: 'correct horse battery',
    }).id;
  const [ana, bo, cy] = [person('Ana'), person('Bo'), person('Cy')];
  const won = ensureDefaultPipeline(ctx).stages.find((s) => s.outcome === 'won')?.id ?? '';
  const deal = createDeal(ctx, { name: 'Gala', amount: 100.01, ownerId: ana });
  return { ctx, ana, bo, cy, won, deal };
}

describe('shared deal credit', () => {
  it('shares goals and reports by the split, without counting a deal twice overall', () => {
    const { ctx, ana, bo, cy, won, deal } = setup();
    expect(getDealSplit(ctx, deal.id)).toEqual([]);
    const set = saveDealSplit(ctx, deal.id, [
      { userId: bo, percent: 30 },
      { userId: ana, percent: 70 },
    ]);
    expect(set.map((s) => [s.name, s.percent])).toEqual([
      ['Ana', 70],
      ['Bo', 30],
    ]);
    moveDeal(ctx, deal.id, won);
    moveDeal(ctx, createDeal(ctx, { name: 'Own', amount: 10, ownerId: bo }).id, won);
    createDeal(ctx, { name: 'Nobody', amount: 1 });
    const goals = salesGoals(ctx, '2026-12');
    expect(goals.team.wonCents).toBe(11_001);
    expect(goals.people.map((p) => p.wonCents)).toEqual([7001, 4000, 0]);

    const amount = { object: 'deals', measure: 'sum', field: 'amount' } as const;
    const by = runReport(ctx, { ...amount, groupBy: 'owner' });
    expect(by.rows.map((r) => [r.key, r.value])).toEqual([
      ['Ana', 7001],
      ['Bo', 4000],
      ['nobody', 100],
    ]);
    expect(by.total).toBe(11_101);
    const count = runReport(ctx, { object: 'deals', groupBy: 'owner' });
    expect([count.total, count.rows.find((r) => r.key === 'Bo')?.value]).toEqual([3, 2]);
    const bos = runReport(ctx, { ...amount, where: { owner: 'Bo' }, groupBy: 'outcome' });
    expect([bos.total, bos.rows[0]?.value]).toEqual([4000, 4000]);

    // All of it to the owner is no split at all, and follows a change of owner.
    expect(saveDealSplit(ctx, deal.id, [{ userId: ana, percent: 100 }])).toEqual([]);
    updateDeal(ctx, deal.id, { ownerId: cy });
    expect(salesGoals(ctx, '2026-12').people.map((p) => p.wonCents)).toEqual([0, 1000, 10_001]);
  });

  it('refuses shares that do not add up, twice the same person, or someone who left', () => {
    const { ctx, ana, bo, cy, deal } = setup();
    const save = (...s: [string, number][]) =>
      saveDealSplit(
        ctx,
        deal.id,
        s.map(([userId, percent]) => ({ userId, percent })),
      );
    expect(() => save([ana, 60], [bo, 30])).toThrow('add up to 100');
    expect(() => save([ana, 50], [ana, 50])).toThrow('there twice');
    expect(() => save([bo, 100])).toThrow('make them the owner');
    save([ana, 50], [bo, 50]);
    setUserDisabled(ctx, bo, true);
    setUserDisabled(ctx, cy, true);
    expect(save([ana, 40], [bo, 60])).toHaveLength(2);
    expect(() => save([ana, 40], [cy, 60])).toThrow('who can sign in');
    expect(save()).toEqual([]);
  });

  it('gives every cent to someone', () => {
    const shares = [
      { userId: 'a', percent: 34 },
      { userId: 'b', percent: 33 },
      { userId: 'c', percent: 33 },
    ];
    const parts = ['a', 'b', 'c'].map((u) => shareOfCents(101, shares, u));
    expect(parts).toEqual([35, 33, 33]);
    expect(shareOfCents(101, shares, 'd')).toBe(0);
  });
});
