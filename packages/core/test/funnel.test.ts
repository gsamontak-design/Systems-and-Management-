import { describe, expect, it } from 'vitest';
import {
  createContact,
  createDeal,
  ensureDefaultPipeline,
  funnelReport,
  identify,
  median,
  recordEvent,
  FUNNEL_STEPS,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

const at = (day: number, hour = 0) => new Date(Date.UTC(2026, 10, day, hour)).toISOString();

describe('funnel report', () => {
  it('follows each person through the steps in order', () => {
    const ctx = makeCtx();
    const visit = (anonymousId: string, day: number) =>
      recordEvent(ctx, { type: 'page.viewed', anonymousId, occurredAt: at(day) });
    visit('a', 1);
    visit('a', 5);
    visit('b', 2);
    visit('c', 3);
    visit('early', 1);
    const [a, b] = ['a', 'b'].map((n) => {
      const c = createContact(ctx, { email: `${n}@x.example` });
      identify(ctx, n, c.id);
      return c.id;
    });
    recordEvent(ctx, { type: 'form.submitted', contactId: a ?? '', occurredAt: at(1, 10) });
    recordEvent(ctx, { type: 'form.submitted', contactId: b ?? '', occurredAt: at(2, 20) });
    // Before the visit, so not a step forward for this visitor.
    recordEvent(ctx, { type: 'form.submitted', anonymousId: 'c', occurredAt: at(2) });
    recordEvent(ctx, { type: 'booking.created', contactId: a ?? '', occurredAt: at(3) });
    const won = ensureDefaultPipeline(ctx).stages.find((s) => s.outcome === 'won');
    createDeal(ctx, { name: 'Won', contactId: a ?? '', stageId: won?.id ?? '' });

    const r = funnelReport(ctx, {
      steps: ['visit', 'form', 'meeting', 'won'],
      period: { from: '2026-11-01', to: '2026-11-30' },
    });
    expect(r.rows).toMatchObject([
      { step: 'visit', people: 4, fromPrevious: null, fromStart: 100, medianHours: null },
      { step: 'form', people: 2, fromPrevious: 50, fromStart: 50, medianHours: 15 },
      { step: 'meeting', people: 1, fromPrevious: 50, fromStart: 25, medianHours: 38 },
      { step: 'won', people: 1, fromPrevious: 100, fromStart: 25 },
    ]);
    // Only people who started in the period are followed.
    const late = funnelReport(ctx, {
      steps: ['visit', 'form'],
      period: { from: '2026-11-04', to: '2026-11-06' },
    });
    expect(late.rows.map((x) => x.people)).toEqual([1, 0]);
    expect(late.rows[1]).toMatchObject({ fromPrevious: 0, medianHours: null });
  });

  it('counts a form and the contact it made as in order', () => {
    const ctx = makeCtx();
    const c = createContact(ctx, { email: 'a@x.example' });
    recordEvent(ctx, { type: 'form.submitted', contactId: c.id });
    const r = funnelReport(ctx, { steps: ['form', 'contact'] });
    expect(r.rows[1]).toMatchObject({ people: 1, medianHours: 0 });
  });

  it('works with no events and refuses bad steps', () => {
    const ctx = makeCtx();
    const r = funnelReport(ctx, { steps: [...FUNNEL_STEPS] });
    expect(r.rows.map((x) => [x.people, x.fromStart])).toEqual(FUNNEL_STEPS.map(() => [0, null]));
    expect(() => funnelReport(ctx, { steps: ['visit'] })).toThrow('Invalid funnel');
    expect(() => funnelReport(ctx, { steps: ['visit', 'visit'] })).toThrow('there twice');
    expect(median([])).toBeNull();
    expect([median([3, 1, 2]), median([4, 1, 2, 3])]).toEqual([2, 2.5]);
  });
});
