import { describe, expect, it } from 'vitest';
import {
  createDeal,
  createPipeline,
  createUser,
  dealChanges,
  deleteSavedView,
  ensureDefaultPipeline,
  listDeals,
  listSavedViews,
  moveDeal,
  pipelineSummary,
  saveView,
  setDealArchived,
  setExchangeRate,
  updateDeal,
  type DealListOptions,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

const DAY = 86_400_000;

describe('deal filters', () => {
  it('narrows the list and the board totals the same way', () => {
    const ctx = makeCtx();
    setExchangeRate(ctx, { currency: 'EUR', rate: 0.5, day: '2026-01-01' });
    const pipelineId = ensureDefaultPipeline(ctx).id;
    const ownerId = createUser(ctx, {
      email: 'a@x.com',
      name: 'Ana',
      role: 'owner',
      password: 'correct horse battery',
    }).id;
    createDeal(ctx, { name: 'small', amount: 10, closeDate: '2026-12-31', ownerId });
    createDeal(ctx, { name: 'euro', amount: 100, currency: 'EUR', closeDate: '2027-01-05' });
    createDeal(ctx, { name: 'big', amount: 150, closeDate: '2026-12-01' });
    createDeal(ctx, { name: 'empty' });
    const names = (o: DealListOptions) => listDeals(ctx, o).items.map((d) => d.name);
    expect(names({ amountMin: 150 })).toEqual(['euro', 'big']);
    expect(names({ amountMin: 10, amountMax: 150 })).toEqual(['small', 'big']);
    expect(names({ closeFrom: '2026-12-31', closeTo: '2027-01-05' })).toEqual(['small', 'euro']);
    expect(names({ closing: 'this_month' })).toEqual(['small', 'big']);
    expect(names({ ownerId })).toEqual(['small']);
    expect(names({ ownerId: 'none', closing: 'this_month' })).toEqual(['big']);
    expect(names({ sort: 'amount' })).toEqual(['euro', 'big', 'small', 'empty']);
    expect(names({ sort: 'close_date' })).toEqual(['big', 'small', 'euro', 'empty']);
    const first = listDeals(ctx, { sort: 'amount', limit: 1 });
    expect([first.items[0]?.name, first.nextCursor]).toEqual(['euro', null]);
    expect(() => listDeals(ctx, { sort: 'amount', after: 'x' })).toThrow(/no next page/);

    const total = (o: Parameters<typeof pipelineSummary>[2]) =>
      pipelineSummary(ctx, pipelineId, o).reduce((n, s) => n + s.home.amountCents, 0);
    expect(total({})).toBe(36_000);
    expect(total({ closing: 'this_month' })).toBe(16_000);
    expect(total({ ownerId: 'none', amountMin: 160 })).toBe(20_000);
    expect(() => total({ amountMin: -1 })).toThrow(/deal filters/);
  });
});

describe('saved views', () => {
  const ana = { id: 'ana', role: 'staff' } as const;
  const bo = { id: 'bo', role: 'staff' } as const;
  const boss = { id: 'boss', role: 'admin' } as const;

  function setup() {
    const ctx = makeCtx();
    for (const id of ['ana', 'bo', 'boss']) {
      const u = createUser(ctx, {
        email: `${id}@x.com`,
        name: id,
        role: 'owner',
        password: 'correct horse battery',
      });
      ctx.db.prepare('UPDATE users SET id = ? WHERE id = ?').run(id, u.id);
    }
    return ctx;
  }

  it('keeps private views private and shares the rest', () => {
    const ctx = setup();
    const settings = { closing: 'this_month', sort: 'amount', amountMin: 5 } as const;
    const mine = saveView(ctx, { screen: 'deals', name: 'Mine', settings }, ana);
    expect(mine).toMatchObject({ name: 'Mine', settings, shared: false, canDelete: true });
    expect(mine.settings).not.toHaveProperty('madeBy');
    const ours = saveView(ctx, { screen: 'deals', name: 'Ours', settings, shared: true }, ana);
    expect(listSavedViews(ctx, 'deals', ana)).toEqual([mine, ours]);
    expect(listSavedViews(ctx, 'deals', bo)).toEqual([{ ...ours, canDelete: false }]);
    expect(listSavedViews(ctx, 'deals', boss)).toEqual([ours]);

    expect(() => saveView(ctx, { screen: 'deals', name: 'ours', settings: {} }, bo)).toThrow(
      /already a view/,
    );
    expect(saveView(ctx, { screen: 'deals', name: 'Mine', settings: {} }, bo).name).toBe('Mine');
    expect(() => {
      deleteSavedView(ctx, mine.id, boss);
    }).toThrow(/View/);
    expect(() => {
      deleteSavedView(ctx, ours.id, bo);
    }).toThrow(/Only the person who made/);
    deleteSavedView(ctx, mine.id, ana);
    deleteSavedView(ctx, ours.id, boss);
    expect(listSavedViews(ctx, 'deals', ana)).toEqual([]);
    const again = saveView(ctx, { screen: 'deals', name: 'Ours', settings, shared: true }, ana);
    deleteSavedView(ctx, again.id, ana);
    expect(listSavedViews(ctx, 'deals', ana)).toEqual([]);
  });

  it('checks what is saved', () => {
    const ctx = setup();
    expect(() => saveView(ctx, { screen: 'deals', name: ' ', settings: {} }, ana)).toThrow(/view/);
    expect(() =>
      saveView(ctx, { screen: 'deals', name: 'X', settings: { stage: 1 } as never }, ana),
    ).toThrow(/view/);
  });
});

describe('what changed', () => {
  it("counts each deal's net change in the period", () => {
    const ctx = makeCtx();
    setExchangeRate(ctx, { currency: 'EUR', rate: 0.5, day: '2026-01-01' });
    const p = ensureDefaultPipeline(ctx);
    const opens = p.stages.filter((s) => s.outcome === 'open').map((s) => s.id);
    const [s0 = '', s1 = '', s2 = ''] = opens;
    const won = p.stages.find((s) => s.outcome === 'won')?.id ?? '';
    const lost = p.stages.find((s) => s.outcome === 'lost')?.id ?? '';
    const other = createPipeline(ctx, {
      name: 'Other',
      stages: [
        { name: 'Sure', outcome: 'open', probability: 0.99 },
        { name: 'W', outcome: 'won' },
        { name: 'L', outcome: 'lost' },
      ],
    });
    const make = (name: string, stageId = s1) =>
      createDeal(ctx, { name, stageId, amount: 100, closeDate: '2026-12-20' }).id;
    const ids = Object.fromEntries(
      [
        'fwd',
        'back',
        'round',
        'won',
        'lost',
        'later',
        'sooner',
        'amount',
        'euro',
        'other',
        'gone',
      ].map((n) => [n, make(n)]),
    ) as Record<string, string>;
    const id = (n: string) => ids[n] ?? '';
    const revived = make('revived', lost);
    const reopened = make('reopened', won);
    ctx.advance(10 * DAY);

    moveDeal(ctx, id('fwd'), s2);
    moveDeal(ctx, id('back'), s0);
    moveDeal(ctx, id('round'), s2);
    ctx.advance(1000);
    moveDeal(ctx, id('round'), s1);
    moveDeal(ctx, id('won'), won);
    moveDeal(ctx, id('lost'), lost);
    moveDeal(ctx, id('other'), other.stages[0]?.id ?? '');
    moveDeal(ctx, revived, s0);
    moveDeal(ctx, reopened, s1);
    updateDeal(ctx, id('later'), { closeDate: '2027-01-20' });
    updateDeal(ctx, id('sooner'), { closeDate: '2026-12-15' });
    updateDeal(ctx, id('amount'), { amount: 70 });
    updateDeal(ctx, id('euro'), { currency: 'EUR' });
    moveDeal(ctx, id('gone'), won);
    setDealArchived(ctx, id('gone'), true);
    const fresh = createDeal(ctx, { name: 'fresh', stageId: won, amount: 5 }).id;
    createDeal(ctx, { name: 'yen', amount: 5, currency: 'JPY' });

    const r = dealChanges(ctx);
    const seen = Object.fromEntries(
      r.groups.map((g) => [g.change, [g.deals.map((d) => d.name).sort(), g.count, g.totalCents]]),
    );
    expect(seen).toEqual({
      created: [['fresh', 'yen'], 2, 500],
      forward: [['fwd', 'other', 'revived'], 3, 30_000],
      back: [['back', 'reopened'], 2, 20_000],
      won: [['fresh', 'won'], 2, 10_500],
      lost: [['lost'], 1, 10_000],
      postponed: [['later'], 1, 10_000],
      amount: [['amount', 'euro'], 2, 7_000],
    });
    expect(r).toMatchObject({ currency: 'USD', unconverted: 1 });
    expect(r.groups.find((g) => g.change === 'won')?.deals.map((d) => d.id)).toContain(fresh);
    ctx.advance(8 * DAY);
    expect(dealChanges(ctx).groups.every((g) => g.count === 0)).toBe(true);
    expect(dealChanges(ctx, 30).groups[0]?.count).toBe(14);
    expect(() => dealChanges(ctx, 0)).toThrow(/days/);
  });
});
