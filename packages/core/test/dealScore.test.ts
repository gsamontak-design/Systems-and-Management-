import { describe, expect, it } from 'vitest';
import {
  createContact,
  createDeal,
  addNote,
  createTask,
  dealScore,
  ensureDefaultPipeline,
  moveDeal,
  recordEvent,
  scoreDeal,
  type FinishedDeal,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

const base = { stages: ['new'], days: 10, active: true, cents: 1000, nextStep: true };
const many = (n: number, o: Partial<FinishedDeal>): FinishedDeal[] =>
  Array.from({ length: n }, () => ({ ...base, won: true, ...o }));
const stage = { id: 'new', name: 'New' };

describe('deal score', () => {
  it('gives no score without enough finished deals', () => {
    expect(scoreDeal(many(19, {}), base, stage)).toEqual({
      score: null,
      reasons: [],
      won: 19,
      lost: 0,
    });
    const nearly = [...many(16, {}), ...many(4, { won: false })];
    expect(scoreDeal(nearly, base, stage).score).toBeNull();
  });

  it('follows how alike deals ended, and says why', () => {
    const history = [
      ...many(12, { stages: ['new', 'offer'], cents: 5000 }),
      ...many(12, { won: false, active: false, nextStep: false, days: 60, cents: 100 }),
    ];
    const good = scoreDeal(
      history,
      { ...base, stages: ['new', 'offer'], cents: 5000 },
      {
        id: 'offer',
        name: 'Offer',
      },
    );
    const bad = scoreDeal(history, { ...base, active: false, nextStep: false, days: 40 }, stage);
    expect(good.score).toBeGreaterThan(90);
    expect(bad.score).toBeLessThan(10);
    expect(good.reasons[0]).toEqual({
      about: 'stage',
      text: 'Deals that reached Offer: 100% won (12 of 12); usually 50%',
      effect: 'up',
    });
    expect(bad.reasons.find((r) => r.about === 'age')).toMatchObject({ effect: 'down' });
    expect(bad.reasons.find((r) => r.about === 'stage')?.effect).toBe('same');
  });

  it('leaves out comparisons with hardly any deals behind them', () => {
    const history = [...many(10, {}), ...many(10, { won: false })];
    const r = scoreDeal(history, { ...base, days: 1, active: false, cents: null }, stage);
    expect(r.reasons.map((x) => x.about)).toEqual(['stage', 'age', 'nextStep']);
    expect(r.reasons[1]?.text).toContain('after 1 day:');
    expect(r.score).toBe(50);
  });

  it('reads the facts from the business’s own deals', () => {
    const ctx = makeCtx();
    const stages = ensureDefaultPipeline(ctx).stages;
    const id = (o: string) => stages.find((s) => s.outcome === o)?.id ?? '';
    for (let i = 0; i < 24; i += 1) {
      const c = createContact(ctx, { email: `c${String(i)}@x.example` });
      const d = createDeal(ctx, { name: `D${String(i)}`, amount: 10 + i, contactId: c.id });
      if (i % 2 === 0) {
        recordEvent(ctx, { type: 'email.replied', contactId: c.id });
        createTask(ctx, { title: 'Call', dealId: d.id });
      }
      moveDeal(ctx, d.id, id(i % 2 === 0 ? 'won' : 'lost'));
    }
    const open = createDeal(ctx, { name: 'Open', amount: 20 });
    const quiet = dealScore(ctx, open.id);
    expect(quiet).toMatchObject({ won: 12, lost: 12 });
    expect(quiet?.reasons.map((r) => r.about)).toEqual([
      'stage',
      'age',
      'activity',
      'size',
      'nextStep',
    ]);
    createTask(ctx, { title: 'Call', dealId: open.id });
    addNote(ctx, { body: 'Spoke', dealId: open.id });
    const busy = dealScore(ctx, open.id);
    expect(busy?.score ?? 0).toBeGreaterThan(quiet?.score ?? 100);
    moveDeal(ctx, open.id, id('won'));
    expect(dealScore(ctx, open.id)).toBeNull();
  });
});
