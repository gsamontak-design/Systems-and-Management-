import { describe, expect, it } from 'vitest';
import { createCompany } from '../src/crm/companies.js';
import { createContact } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { createDeal, moveDeal } from '../src/crm/deals.js';
import { addToList, createHandPickedList, segmentSize } from '../src/crm/segments.js';
import { rankAlike, saveAsList, similarPeople } from '../src/crm/similar.js';
import { makeCtx } from './helpers.js';

describe('similar people', () => {
  it('counts a trait for as much as it sets the list apart', () => {
    const dental = { industry: 'Dental' };
    expect(
      rankAlike(
        [dental, dental],
        [
          { id: '1', traits: dental },
          { id: '2', traits: { industry: 'Law' } },
        ],
      ),
    ).toEqual([
      {
        id: '1',
        score: 100,
        reasons: [{ trait: 'industry', value: 'Dental', share: 1, usual: 0.5 }],
      },
    ]);
    // Nothing to tell people apart by, nobody to compare.
    expect(rankAlike([dental], [{ id: '1', traits: dental }])).toEqual([]);
    expect(rankAlike([dental], [])).toEqual([]);
    const ranked = rankAlike(
      [
        { a: 'x', b: 'y' },
        { a: 'x', b: 'z' },
      ],
      [
        { id: '3', traits: { b: 'y' } },
        { id: '2', traits: { a: 'x', b: 'y' } },
        { id: '1', traits: { b: 'y' } },
        { id: '4', traits: {} },
        { id: '5', traits: {} },
        { id: '6', traits: {} },
        { id: '7', traits: {} },
        { id: '8', traits: {} },
      ],
    );
    expect(ranked.map((r) => r.id)).toEqual(['2', '1', '3']);
    expect(ranked[0]?.reasons.map((r) => r.trait)).toEqual(['a', 'b']);
  });

  function setup() {
    const ctx = makeCtx();
    defineCustomField(ctx, {
      objectType: 'contact',
      key: 'size',
      label: 'Team size',
      type: 'select',
      options: ['Small', 'Big'],
    });
    const dental = createCompany(ctx, { name: 'Teeth', industry: 'Dental' }).id;
    const law = createCompany(ctx, { name: 'Law', industry: 'Law' }).id;
    const add = (firstName: string, companyId: string, size: string) =>
      createContact(ctx, { firstName, companyId, source: 'ads', custom: { size } });
    const ann = add('Ann', dental, 'Big');
    const bo = add('Bo', dental, 'Big');
    const cy = add('Cy', law, 'Big');
    const dee = add('Dee', law, 'Small');
    createContact(ctx, { email: 'x@mail.example' });
    return { ctx, ann, bo, cy, dee };
  }

  it('ranks everyone else against a list, with reasons', () => {
    const { ctx, ann, bo, cy } = setup();
    ctx.db
      .prepare(
        `INSERT INTO contact_scores (contact_id, score, computed_at)
         SELECT id, CASE first_name WHEN 'Ann' THEN 60 WHEN 'Bo' THEN 55 WHEN 'Cy' THEN 30 WHEN 'Dee' THEN 5 ELSE 0 END, '' FROM contacts`,
      )
      .run();
    const list = createHandPickedList(ctx, { name: 'Best' });
    expect(() => similarPeople(ctx, { listId: list.id })).toThrow('Nobody is on this list');
    addToList(ctx, { id: list.id, contactIds: [ann.id] });
    const r = similarPeople(ctx, { listId: list.id });
    expect(r.basedOn).toBe(1);
    expect(r.people[0]).toMatchObject({ contactId: bo.id, name: 'Bo', email: null, score: 100 });
    expect(r.people[0]?.reasons).toContain('Industry: Dental (100% of them, 25% of others)');
    expect(r.people[0]?.reasons).toContain('Score: 50 or more (100% of them, 25% of others)');
    expect(r.people[1]?.contactId).toBe(cy.id);
    expect(r.people[1]?.reasons).toContain('Team size: Big (100% of them, 50% of others)');
    expect(similarPeople(ctx, { listId: list.id, limit: 1 }).people).toHaveLength(1);
    const saved = saveAsList(ctx, { name: 'Alike', contactIds: r.people.map((p) => p.contactId) });
    expect(segmentSize(ctx, saved.id)).toBe(r.people.length);
    expect(() => saveAsList(ctx, { name: 'Nobody', contactIds: [] })).toThrow();
    expect(ctx.db.prepare("SELECT 1 FROM segments WHERE name = 'Nobody'").get()).toBeUndefined();
  });

  it('starts from won customers when no list is given', () => {
    const { ctx, ann, bo } = setup();
    expect(() => similarPeople(ctx)).toThrow('no won deals');
    const deal = createDeal(ctx, { name: 'Chairs', contactId: ann.id });
    const won = ctx.db
      .prepare("SELECT id FROM pipeline_stages WHERE pipeline_id = ? AND outcome = 'won'")
      .get(deal.pipelineId) as { id: string };
    moveDeal(ctx, deal.id, won.id);
    expect(similarPeople(ctx).people[0]?.contactId).toBe(bo.id);
  });
});
