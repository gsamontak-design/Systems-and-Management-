import { describe, expect, it } from 'vitest';
import { createDeal, getDeal, moveDeal, NO_REASON, setDealArchived } from '../src/crm/deals.js';
import {
  DEFAULT_LOST_REASONS,
  getLostReasons,
  lostReasonReport,
  saveLostReasons,
} from '../src/crm/dealReasons.js';
import { createPipeline } from '../src/crm/pipelines.js';
import { saveStageRules } from '../src/crm/stageRules.js';
import { dealTimeline } from '../src/events/events.js';
import { makeCtx } from './helpers.js';

const DAY = 86_400_000;

function setup() {
  const ctx = makeCtx();
  const p = createPipeline(ctx, {
    name: 'Weddings',
    stages: [
      { name: 'New' },
      { name: 'Booked', outcome: 'won' },
      { name: 'Lost', outcome: 'lost' },
    ],
  });
  const id = (n: string) => p.stages.find((s) => s.name === n)?.id ?? '';
  return { ctx, p, id };
}

describe('won and lost reasons', () => {
  it('keeps the reason on the deal and its event, and clears it when reopened', () => {
    const { ctx, p, id } = setup();
    const d = createDeal(ctx, { name: 'Ann', pipelineId: p.id, amount: 500 });
    expect(d.reason).toBeNull();
    const lost = moveDeal(ctx, d.id, id('Lost'), '  Price ');
    expect(lost.reason).toBe('Price');
    expect(dealTimeline(ctx, d.id).items[0]).toMatchObject({
      type: 'deal.lost',
      properties: { amountCents: 50000, currency: 'USD', reason: 'Price' },
    });
    expect(moveDeal(ctx, d.id, id('New')).reason).toBeNull();
    expect(moveDeal(ctx, d.id, id('Booked'), 'Great reviews').reason).toBe('Great reviews');
    expect(dealTimeline(ctx, d.id).items[0]?.properties).toMatchObject({ reason: 'Great reviews' });
  });

  it('gives a lost deal "No reason given" when none is passed; won stays empty', () => {
    const { ctx, p, id } = setup();
    const d = createDeal(ctx, { name: 'Bo', pipelineId: p.id });
    expect(moveDeal(ctx, d.id, id('Booked')).reason).toBeNull();
    expect(dealTimeline(ctx, d.id).items[0]?.properties).toEqual({
      amountCents: null,
      currency: 'USD',
    });
    expect(moveDeal(ctx, d.id, id('Lost')).reason).toBe(NO_REASON);
    const made = createDeal(ctx, { name: 'Cy', pipelineId: p.id, stageId: id('Lost') });
    expect(getDeal(ctx, made.id).reason).toBe(NO_REASON);
  });

  it('refuses a bad reason and still respects stage rules', () => {
    const { ctx, p, id } = setup();
    const d = createDeal(ctx, { name: 'Di', pipelineId: p.id });
    expect(() => moveDeal(ctx, d.id, id('Lost'), '')).toThrow();
    expect(() => moveDeal(ctx, d.id, id('Lost'), 'x'.repeat(201))).toThrow();
    saveStageRules(ctx, { [id('Lost')]: ['amount'] });
    expect(() => moveDeal(ctx, d.id, id('Lost'), 'Price')).toThrow('fill in: amount');
    expect(getDeal(ctx, d.id).reason).toBeNull();
  });

  it('keeps a list of reasons to pick from, with sensible defaults', () => {
    const { ctx } = setup();
    expect(getLostReasons(ctx)).toEqual(DEFAULT_LOST_REASONS);
    expect(saveLostReasons(ctx, ['Price', ' Too far ', 'Price'])).toEqual(['Price', 'Too far']);
    expect(getLostReasons(ctx)).toEqual(['Price', 'Too far']);
    expect(() => saveLostReasons(ctx, [])).toThrow();
    expect(() => saveLostReasons(ctx, [''])).toThrow();
    expect(() => saveLostReasons(ctx, 'Price')).toThrow();
  });

  it('reports why deals are lost: count and value per reason over a period', () => {
    const { ctx, p, id } = setup();
    const make = (name: string, amount: number, currency = 'USD') =>
      createDeal(ctx, { name, pipelineId: p.id, amount, currency });
    const old = make('Old', 1);
    moveDeal(ctx, old.id, id('Lost'), 'Price');
    ctx.advance(60 * DAY);
    moveDeal(ctx, make('A', 100).id, id('Lost'), 'Price');
    moveDeal(ctx, make('B', 50).id, id('Lost'), 'Price');
    moveDeal(ctx, make('C', 20, 'EUR').id, id('Lost'), 'Price');
    moveDeal(ctx, make('D', 10).id, id('Lost'));
    moveDeal(ctx, make('E', 5).id, id('Booked'));
    const hidden = make('F', 7);
    moveDeal(ctx, hidden.id, id('Lost'), 'No reply');
    setDealArchived(ctx, hidden.id, true);

    const r = lostReasonReport(ctx, { period: 'last_30_days' });
    expect(r.period.label).toBe('last 30 days');
    expect(r.rows).toEqual([
      { reason: 'Price', count: 3, amountCents: { EUR: 2000, USD: 15000 } },
      { reason: NO_REASON, count: 1, amountCents: { USD: 1000 } },
    ]);
    expect(lostReasonReport(ctx, { period: 'all_time' }).rows[0]?.count).toBe(4);
    expect(lostReasonReport(ctx).rows).toHaveLength(2);
    expect(() => lostReasonReport(ctx, { period: 'someday' as never })).toThrow();
  });
});
