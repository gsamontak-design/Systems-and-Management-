import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import { createDeal, moveDeal, setDealArchived } from '../src/crm/deals.js';
import { createPipeline } from '../src/crm/pipelines.js';
import { checkStuckDeals, getStuckDays, saveStuckDays, stuckDeals } from '../src/crm/stuckDeals.js';
import { listNotifications } from '../src/team/notifications.js';
import { createFirstOwner } from '../src/team/users.js';
import { makeCtx } from './helpers.js';

const DAY = 86_400_000;

describe('deals stuck in a stage', () => {
  it('shows deals past their stage limit and tells the team once', () => {
    const ctx = makeCtx();
    const sam = createFirstOwner(ctx, {
      email: 'sam@bloom.example',
      name: 'Sam',
      password: 'correct horse battery',
    });
    const p = createPipeline(ctx, {
      name: 'Weddings',
      stages: [
        { name: 'New' },
        { name: 'Proposal' },
        { name: 'Booked', outcome: 'won' },
        { name: 'Lost', outcome: 'lost' },
      ],
    });
    const id = (n: string) => p.stages.find((s) => s.name === n)?.id ?? '';
    expect(stuckDeals(ctx)).toEqual([]);
    expect(() => saveStuckDays(ctx, { [id('Booked')]: 5 })).toThrow('Only open stages');
    expect(() => saveStuckDays(ctx, { [id('New')]: 0 })).toThrow();
    saveStuckDays(ctx, { [id('New')]: 7, [id('Proposal')]: 3 });
    expect(getStuckDays(ctx)).toEqual({ [id('New')]: 7, [id('Proposal')]: 3 });

    const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
    const a = createDeal(ctx, { name: 'Ann wedding', pipelineId: p.id, contactId: ann.id });
    const b = createDeal(ctx, { name: 'Bo party', pipelineId: p.id });
    ctx.advance(6 * DAY);
    expect(stuckDeals(ctx)).toEqual([]);
    moveDeal(ctx, b.id, id('Proposal'));
    ctx.advance(DAY);
    expect(stuckDeals(ctx).map((d) => [d.name, d.days, d.limit])).toEqual([['Ann wedding', 7, 7]]);
    expect(checkStuckDeals(ctx)).toBe(1);
    expect(checkStuckDeals(ctx)).toBe(0); // once
    expect(listNotifications(ctx, sam.id).items[0]?.text).toBe(
      '“Ann wedding” has been in New for 7 days',
    );

    ctx.advance(2 * DAY);
    expect(stuckDeals(ctx).map((d) => d.name)).toEqual(['Ann wedding', 'Bo party']);
    expect(checkStuckDeals(ctx)).toBe(1);

    // Moving it on clears it; coming back starts the count again.
    moveDeal(ctx, a.id, id('Proposal'));
    expect(stuckDeals(ctx).map((d) => d.name)).toEqual(['Bo party']);
    moveDeal(ctx, b.id, id('Booked'));
    setDealArchived(ctx, a.id, true);
    ctx.advance(10 * DAY);
    expect(stuckDeals(ctx)).toEqual([]);
  });
});
