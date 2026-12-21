import { describe, expect, it } from 'vitest';
import {
  copyLastGoals,
  createDeal,
  createUser,
  deleteGoal,
  ensureDefaultPipeline,
  moveDeal,
  salesGoals,
  saveGoal,
  setDealArchived,
  setExchangeRate,
  setUserDisabled,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

// The test clock starts on 2026-12-03; the home currency is USD.
function setup() {
  const ctx = makeCtx();
  const person = (name: string) =>
    createUser(ctx, {
      email: `${name.toLowerCase()}@x.com`,
      name,
      role: 'owner',
      password: 'correct horse battery',
    }).id;
  const stages = ensureDefaultPipeline(ctx).stages;
  const stage = (outcome: string) => {
    const s = stages.find((x) => x.outcome === outcome);
    if (s === undefined) throw new Error(`no ${outcome} stage`);
    return s;
  };
  return { ctx, ana: person('Ana'), bo: person('Bo'), open: stage('open'), won: stage('won') };
}

describe('sales goals', () => {
  it('credits won deals to their owner and weighs the open ones', () => {
    const { ctx, ana, bo, open, won } = setup();
    setExchangeRate(ctx, { currency: 'EUR', rate: 0.5, day: '2026-01-01' });
    saveGoal(ctx, { userId: null, month: '2026-12', amount: 1000 });
    saveGoal(ctx, { userId: ana, month: '2026-12', amount: 500 });
    saveGoal(ctx, { userId: ana, month: '2026-12', amount: 400 });
    const win = (name: string, o: object) =>
      moveDeal(ctx, createDeal(ctx, { name, ...o }).id, won.id);
    win('today', { amount: 100, ownerId: ana });
    win('euros', { amount: 100, currency: 'EUR', closeDate: '2026-12-20', ownerId: ana });
    win('nobody', { amount: 50 });
    win('november', { amount: 900, closeDate: '2026-11-30', ownerId: ana });
    win('no rate', { amount: 10, currency: 'JPY', ownerId: ana });
    const gone = win('archived', { amount: 900, ownerId: ana });
    setDealArchived(ctx, gone.id, true);
    createDeal(ctx, { name: 'open', amount: 200, closeDate: '2026-12-31', ownerId: bo });
    createDeal(ctx, { name: 'later', amount: 200, closeDate: '2027-01-01', ownerId: bo });

    const r = salesGoals(ctx);
    expect(r).toMatchObject({ month: '2026-12', currency: 'USD', unconverted: 1 });
    expect(r.team).toMatchObject({
      name: 'Whole team',
      goalCents: 100_000,
      wonCents: 35_000,
      percent: 35,
      neededCents: 65_000,
      openDeals: 1,
      weightedCents: Math.round(20_000 * open.probability),
    });
    expect(r.people.map((p) => p.name)).toEqual(['Ana', 'Bo']);
    expect(r.people[0]).toMatchObject({ goalCents: 40_000, wonCents: 30_000, percent: 75 });
    expect(r.people[1]).toMatchObject({
      goalId: null,
      goalCents: null,
      percent: null,
      neededCents: null,
      wonCents: 0,
      openDeals: 1,
    });

    saveGoal(ctx, { userId: ana, month: '2026-12', amount: 200 });
    expect(salesGoals(ctx).people[0]).toMatchObject({ percent: 150, neededCents: 0 });
    expect(salesGoals(ctx, '2026-11').people[0]).toMatchObject({ wonCents: 90_000 });
  });

  it('copies last month, keeping goals already set and leaving out people who left', () => {
    const { ctx, ana, bo } = setup();
    expect(() => copyLastGoals(ctx, '2027-01')).toThrow(/no goals last month/);
    for (const userId of [null, ana, bo]) saveGoal(ctx, { userId, month: '2026-12', amount: 100 });
    saveGoal(ctx, { userId: ana, month: '2027-01', amount: 300 });
    setUserDisabled(ctx, bo, true);
    expect(copyLastGoals(ctx, '2027-01')).toEqual({ copied: 1 });
    const jan = salesGoals(ctx, '2027-01');
    expect(jan.team.goalCents).toBe(10_000);
    expect(jan.people.map((p) => [p.name, p.goalCents])).toEqual([['Ana', 30_000]]);
    // Bo left but had a goal in December, so that month still shows it.
    expect(salesGoals(ctx, '2026-12').people).toHaveLength(2);
  });

  it('deletes goals and refuses bad ones', () => {
    const { ctx } = setup();
    saveGoal(ctx, { userId: null, month: '2026-12', amount: 100 });
    deleteGoal(ctx, salesGoals(ctx).team.goalId ?? '');
    expect(salesGoals(ctx).team.goalCents).toBeNull();
    expect(() => {
      deleteGoal(ctx, 'nope');
    }).toThrow(/Goal/);
    expect(() => {
      saveGoal(ctx, { userId: 'nope', month: '2026-12', amount: 1 });
    }).toThrow(/someone on the team/);
    expect(() => {
      saveGoal(ctx, { userId: null, month: '2026-13', amount: 1 });
    }).toThrow(/YYYY-MM/);
    expect(() => salesGoals(ctx, 'soon')).toThrow(/YYYY-MM/);
  });
});
