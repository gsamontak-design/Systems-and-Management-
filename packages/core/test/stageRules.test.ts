import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { createDeal, moveDeal, updateDeal } from '../src/crm/deals.js';
import { createPipeline } from '../src/crm/pipelines.js';
import { getStageRules, saveStageRules } from '../src/crm/stageRules.js';
import { makeCtx } from './helpers.js';

describe('what a deal needs before a stage', () => {
  it('blocks moves until the needed details are filled in', () => {
    const ctx = makeCtx();
    defineCustomField(ctx, { objectType: 'deal', key: 'venue', label: 'Venue', type: 'text' });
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
    expect(getStageRules(ctx)).toEqual({});
    expect(() => saveStageRules(ctx, { nope: ['amount'] })).toThrow('not found');
    expect(() => saveStageRules(ctx, { [id('New')]: ['custom.size'] })).toThrow(
      'no deal field called size',
    );
    expect(() => saveStageRules(ctx, { [id('New')]: ['colour'] })).toThrow();
    expect(
      saveStageRules(ctx, {
        [id('New')]: [],
        [id('Proposal')]: ['amount', 'closeDate', 'amount'],
        [id('Booked')]: ['contactId', 'custom.venue', 'ownerId', 'companyId'],
      }),
    ).toEqual({
      [id('Proposal')]: ['amount', 'closeDate'],
      [id('Booked')]: ['contactId', 'custom.venue', 'ownerId', 'companyId'],
    });

    const d = createDeal(ctx, { name: 'Ann', pipelineId: p.id });
    expect(() => moveDeal(ctx, d.id, id('Proposal'))).toThrow(
      'Before a deal goes into "Proposal", fill in: amount, close date',
    );
    expect(() => createDeal(ctx, { name: 'X', stageId: id('Proposal'), amount: 5 })).toThrow(
      'fill in: close date',
    );
    updateDeal(ctx, d.id, { amount: 900, closeDate: '2027-06-01' });
    expect(moveDeal(ctx, d.id, id('Proposal')).stageId).toBe(id('Proposal'));
    expect(() => moveDeal(ctx, d.id, id('Booked'))).toThrow(
      'fill in: contact, Venue, owner, company',
    );
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    updateDeal(ctx, d.id, { contactId: ann.id, custom: { venue: 'Barn' } });
    expect(() => moveDeal(ctx, d.id, id('Booked'))).toThrow('fill in: owner, company');
    // Lost needs nothing.
    expect(moveDeal(ctx, d.id, id('Lost')).stageId).toBe(id('Lost'));
  });
});
