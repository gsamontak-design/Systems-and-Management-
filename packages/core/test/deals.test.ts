import { describe, expect, it } from 'vitest';
import { createCompany } from '../src/crm/companies.js';
import { createContact } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import {
  createDeal,
  dealStageHistory,
  getDeal,
  listDeals,
  moveDeal,
  pipelineSummary,
  setDealArchived,
  updateDeal,
} from '../src/crm/deals.js';
import { createPipeline, ensureDefaultPipeline, type Pipeline } from '../src/crm/pipelines.js';
import { makeCtx, type TestCtx } from './helpers.js';

function stage(p: Pipeline, name: string): string {
  const s = p.stages.find((x) => x.name === name);
  if (s === undefined) throw new Error(`no stage ${name}`);
  return s.id;
}

function setup(): { ctx: TestCtx; sales: Pipeline } {
  const ctx = makeCtx();
  return { ctx, sales: ensureDefaultPipeline(ctx) };
}

describe('deals', () => {
  it('creates a deal in the default pipeline first open stage', () => {
    const ctx = makeCtx();
    const d = createDeal(ctx, { name: 'Website redesign', amount: 1250.5 });
    const sales = ensureDefaultPipeline(ctx);
    expect(d).toMatchObject({
      pipelineId: sales.id,
      stageId: stage(sales, 'New'),
      amountCents: 125050,
      currency: 'USD',
      closedAt: null,
      contactId: null,
    });
    expect(getDeal(ctx, d.id)).toEqual(d);
    expect(dealStageHistory(ctx, d.id)).toEqual([
      expect.objectContaining({ fromStageId: null, toStageId: d.stageId }),
    ]);
  });

  it('links a contact and company, with currency, close date and custom fields', () => {
    const { ctx } = setup();
    defineCustomField(ctx, { objectType: 'deal', key: 'channel', label: 'Channel', type: 'text' });
    const company = createCompany(ctx, { name: 'Acme' });
    const contact = createContact(ctx, { email: 'a@acme.io' });
    const d = createDeal(ctx, {
      name: 'Retainer',
      amount: 0.1 + 0.2,
      currency: 'eur',
      contactId: contact.id,
      companyId: company.id,
      closeDate: '2027-01-31',
      custom: { channel: 'referral' },
    });
    expect(d).toMatchObject({
      amountCents: 30,
      currency: 'EUR',
      contactId: contact.id,
      companyId: company.id,
      closeDate: '2027-01-31',
      custom: { channel: 'referral' },
    });
  });

  it('can start in a given pipeline or stage, closing it if that stage is won', () => {
    const { ctx, sales } = setup();
    const other = createPipeline(ctx, {
      name: 'Partners',
      stages: [
        { name: 'Intro' },
        { name: 'Signed', outcome: 'won' },
        { name: 'Dropped', outcome: 'lost' },
      ],
    });
    expect(createDeal(ctx, { name: 'P', pipelineId: other.id }).stageId).toBe(
      stage(other, 'Intro'),
    );
    const won = createDeal(ctx, { name: 'W', stageId: stage(sales, 'Won') });
    expect(won.closedAt).toBe('2026-12-03T00:00:00.000Z');
    expect(() =>
      createDeal(ctx, { name: 'X', pipelineId: other.id, stageId: stage(sales, 'New') }),
    ).toThrow(expect.objectContaining({ code: 'VALIDATION' }));
  });

  it.each([
    [{ name: '' }],
    [{ name: 'x', amount: -1 }],
    [{ name: 'x', amount: 1.005 }],
    [{ name: 'x', currency: 'US' }],
    [{ name: 'x', closeDate: '2027-02-30' }],
    [{ name: 'x', extra: 1 }],
  ])('rejects %j', (input) => {
    const { ctx } = setup();
    expect(() => createDeal(ctx, input as never)).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });

  it('rejects missing related records', () => {
    const { ctx } = setup();
    for (const input of [
      { name: 'x', contactId: 'missing' },
      { name: 'x', companyId: 'missing' },
      { name: 'x', pipelineId: 'missing' },
      { name: 'x', stageId: 'missing' },
    ]) {
      expect(() => createDeal(ctx, input)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    }
  });

  it('updates fields and keeps the rest', () => {
    const { ctx } = setup();
    const contact = createContact(ctx, { email: 'a@b.co' });
    const company = createCompany(ctx, { name: 'B' });
    const d = createDeal(ctx, { name: 'D', amount: 100 });
    ctx.advance(1000);
    const u = updateDeal(ctx, d.id, {
      amount: 200,
      currency: 'gbp',
      contactId: contact.id,
      companyId: company.id,
      closeDate: '2027-03-01',
    });
    expect(u).toMatchObject({
      name: 'D',
      amountCents: 20000,
      currency: 'GBP',
      contactId: contact.id,
      companyId: company.id,
      updatedAt: '2026-12-03T00:00:01.000Z',
    });
    expect(
      updateDeal(ctx, d.id, { amount: null, contactId: null, closeDate: null, name: 'D2' }),
    ).toMatchObject({
      name: 'D2',
      amountCents: null,
      contactId: null,
      closeDate: null,
      companyId: company.id,
    });
    expect(() => updateDeal(ctx, d.id, { contactId: 'missing' })).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(() => updateDeal(ctx, d.id, { companyId: 'missing' })).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(() => updateDeal(ctx, d.id, { stageId: 'x' } as never)).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
    expect(() => updateDeal(ctx, 'missing', { name: 'x' })).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
  });

  it('moves through stages, closes on won or lost, reopens, and records history', () => {
    const { ctx, sales } = setup();
    const d = createDeal(ctx, { name: 'D' });
    ctx.advance(60_000);
    expect(moveDeal(ctx, d.id, stage(sales, 'Proposal')).closedAt).toBeNull();
    ctx.advance(60_000);
    expect(moveDeal(ctx, d.id, stage(sales, 'Lost')).closedAt).toBe('2026-12-03T00:02:00.000Z');
    ctx.advance(60_000);
    expect(moveDeal(ctx, d.id, stage(sales, 'Negotiation')).closedAt).toBeNull();
    expect(moveDeal(ctx, d.id, stage(sales, 'Negotiation')).stageId).toBe(
      stage(sales, 'Negotiation'),
    );
    expect(dealStageHistory(ctx, d.id).map((h) => [h.fromStageId, h.toStageId])).toEqual([
      [null, stage(sales, 'New')],
      [stage(sales, 'New'), stage(sales, 'Proposal')],
      [stage(sales, 'Proposal'), stage(sales, 'Lost')],
      [stage(sales, 'Lost'), stage(sales, 'Negotiation')],
    ]);
    expect(() => moveDeal(ctx, d.id, 'missing')).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(() => dealStageHistory(ctx, 'missing')).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
  });

  it('moves a deal into another pipeline', () => {
    const { ctx } = setup();
    const other = createPipeline(ctx, {
      name: 'Partners',
      stages: [
        { name: 'Intro' },
        { name: 'Signed', outcome: 'won' },
        { name: 'Dropped', outcome: 'lost' },
      ],
    });
    const d = createDeal(ctx, { name: 'D' });
    expect(moveDeal(ctx, d.id, stage(other, 'Signed'))).toMatchObject({
      pipelineId: other.id,
      closedAt: '2026-12-03T00:00:00.000Z',
    });
  });

  it('the database refuses a stage from another pipeline', () => {
    const { ctx } = setup();
    const other = createPipeline(ctx, {
      name: 'Partners',
      stages: [
        { name: 'Intro' },
        { name: 'Signed', outcome: 'won' },
        { name: 'Dropped', outcome: 'lost' },
      ],
    });
    const d = createDeal(ctx, { name: 'D' });
    expect(() =>
      ctx.db.prepare('UPDATE deals SET stage_id = ? WHERE id = ?').run(stage(other, 'Intro'), d.id),
    ).toThrow(/does not belong/);
  });

  it('archives, lists and filters', () => {
    const { ctx, sales } = setup();
    const contact = createContact(ctx, { email: 'a@b.co' });
    const company = createCompany(ctx, { name: 'B' });
    const a = createDeal(ctx, { name: 'A', contactId: contact.id });
    const b = createDeal(ctx, { name: 'B', companyId: company.id, stageId: stage(sales, 'Won') });
    const c = createDeal(ctx, { name: 'C', stageId: stage(sales, 'Lost') });
    const names = (o: Parameters<typeof listDeals>[1]) =>
      listDeals(ctx, o).items.map((d) => d.name);
    expect(names({})).toEqual(['A', 'B', 'C']);
    expect(names({ outcome: 'open' })).toEqual(['A']);
    expect(names({ outcome: 'won' })).toEqual(['B']);
    expect(names({ contactId: contact.id })).toEqual(['A']);
    expect(names({ companyId: company.id })).toEqual(['B']);
    expect(names({ stageId: stage(sales, 'Lost') })).toEqual(['C']);
    expect(names({ pipelineId: sales.id, limit: 1, after: a.id })).toEqual(['B']);
    setDealArchived(ctx, c.id, true);
    expect(names({})).toEqual(['A', 'B']);
    expect(names({ includeArchived: true })).toEqual(['A', 'B', 'C']);
    expect(setDealArchived(ctx, c.id, false).archivedAt).toBeNull();
    expect(() => setDealArchived(ctx, 'missing', true)).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(b.closedAt).not.toBeNull();
  });

  it('keeps deals and history when the contact or company is deleted', () => {
    const { ctx } = setup();
    const contact = createContact(ctx, { email: 'a@b.co' });
    const d = createDeal(ctx, { name: 'A', contactId: contact.id });
    ctx.db.prepare('DELETE FROM contacts WHERE id = ?').run(contact.id);
    expect(getDeal(ctx, d.id).contactId).toBeNull();
  });

  it('summarizes value and weighted forecast per stage and currency', () => {
    const { ctx, sales } = setup();
    createDeal(ctx, { name: 'A', amount: 1000 });
    createDeal(ctx, { name: 'B', amount: 500 });
    createDeal(ctx, { name: 'C' });
    createDeal(ctx, { name: 'D', amount: 300, currency: 'EUR', stageId: stage(sales, 'Proposal') });
    createDeal(ctx, { name: 'E', amount: 999, stageId: stage(sales, 'Won') });
    const archived = createDeal(ctx, { name: 'F', amount: 1 });
    setDealArchived(ctx, archived.id, true);
    const summary = pipelineSummary(ctx, sales.id);
    expect(summary.map((s) => s.name)).toEqual([
      'New',
      'Qualified',
      'Proposal',
      'Negotiation',
      'Won',
      'Lost',
    ]);
    expect(summary[0]?.totals).toEqual({
      USD: { count: 3, amountCents: 150000, weightedCents: 15000 },
    });
    expect(summary[1]?.totals).toEqual({});
    expect(summary[2]?.totals).toEqual({
      EUR: { count: 1, amountCents: 30000, weightedCents: 18000 },
    });
    expect(summary[4]?.totals).toEqual({
      USD: { count: 1, amountCents: 99900, weightedCents: 99900 },
    });
    expect(() => pipelineSummary(ctx, 'missing')).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
  });
});
