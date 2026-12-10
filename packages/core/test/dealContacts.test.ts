import { describe, expect, it } from 'vitest';
import { createContact, setContactArchived } from '../src/crm/contacts.js';
import { createCompany } from '../src/crm/companies.js';
import {
  addDealContact,
  contactDeals,
  dealContacts,
  removeDealContact,
  setDealContactRole,
} from '../src/crm/dealContacts.js';
import { createDeal, setDealArchived } from '../src/crm/deals.js';
import { mergeContacts } from '../src/crm/duplicates.js';
import { contactTimeline, dealTimeline } from '../src/events/events.js';
import { makeCtx } from './helpers.js';

function setup() {
  const ctx = makeCtx();
  const acme = createCompany(ctx, { name: 'Acme' });
  const ann = createContact(ctx, { email: 'ann@acme.example', firstName: 'Ann' });
  const bo = createContact(ctx, { email: 'bo@acme.example', firstName: 'Bo' });
  const cy = createContact(ctx, { email: 'cy@acme.example', firstName: 'Cy' });
  const deal = createDeal(ctx, { name: 'Big order', contactId: ann.id, companyId: acme.id });
  return { ctx, acme, ann, bo, cy, deal };
}

const people = (list: { contact: { firstName: string | null }; role: string | null }[]) =>
  list.map((x) => [x.contact.firstName, x.role]);

describe('several people on one deal', () => {
  it('adds, re-roles and removes people, main contact first, with timeline events', () => {
    const { ctx, ann, bo, cy, deal } = setup();
    expect(people(dealContacts(ctx, deal.id))).toEqual([['Ann', null]]);
    addDealContact(ctx, deal.id, bo.id, 'champion');
    ctx.advance(1000);
    addDealContact(ctx, deal.id, cy.id);
    expect(people(dealContacts(ctx, deal.id))).toEqual([
      ['Ann', null],
      ['Bo', 'champion'],
      ['Cy', 'other'],
    ]);
    // The main contact can be given a role too, and stays first.
    addDealContact(ctx, deal.id, ann.id, 'decision_maker');
    expect(dealContacts(ctx, deal.id)[0]).toMatchObject({ main: true, role: 'decision_maker' });
    expect(setDealContactRole(ctx, deal.id, cy.id, 'billing')[2]?.role).toBe('billing');
    expect(people(removeDealContact(ctx, deal.id, bo.id))).toEqual([
      ['Ann', 'decision_maker'],
      ['Cy', 'billing'],
    ]);
    const types = dealTimeline(ctx, deal.id).items.map((e) => e.type);
    expect(types.filter((t) => t === 'deal.contact_added')).toHaveLength(3);
    expect(types).toContain('deal.contact_removed');
    expect(contactTimeline(ctx, bo.id).items[0]).toMatchObject({
      type: 'deal.contact_removed',
      dealId: deal.id,
    });
  });

  it('refuses bad roles, doubles, archived people and taking off the main contact', () => {
    const { ctx, ann, bo, cy, deal } = setup();
    expect(() => addDealContact(ctx, deal.id, bo.id, 'boss')).toThrow();
    addDealContact(ctx, deal.id, bo.id, 'user');
    expect(() => addDealContact(ctx, deal.id, bo.id, 'user')).toThrow('already on this deal');
    setContactArchived(ctx, cy.id, true);
    expect(() => addDealContact(ctx, deal.id, cy.id)).toThrow('archived');
    expect(() => removeDealContact(ctx, deal.id, ann.id)).toThrow('main contact');
    expect(() => removeDealContact(ctx, deal.id, cy.id)).toThrow('not found');
    expect(() => addDealContact(ctx, 'nope', bo.id)).toThrow('not found');
    expect(() => addDealContact(ctx, deal.id, 'nope')).toThrow('not found');
    // Changing the role of someone not yet on the deal puts them on it.
    expect(setDealContactRole(ctx, deal.id, ann.id, 'champion')[0]?.role).toBe('champion');
    // Someone archived after being added still shows, marked archived.
    setContactArchived(ctx, bo.id, true);
    expect(dealContacts(ctx, deal.id)[1]?.contact.archivedAt).not.toBeNull();
  });

  it("lists a person's deals, including those they are on with a role", () => {
    const { ctx, ann, bo, deal } = setup();
    const other = createDeal(ctx, { name: 'Small order', contactId: bo.id });
    const gone = createDeal(ctx, { name: 'Old order' });
    addDealContact(ctx, deal.id, bo.id, 'influencer');
    addDealContact(ctx, gone.id, bo.id, 'user');
    setDealArchived(ctx, gone.id, true);
    expect(contactDeals(ctx, bo.id).map((d) => [d.name, d.main, d.role])).toEqual([
      ['Big order', false, 'influencer'],
      ['Small order', true, null],
    ]);
    expect(contactDeals(ctx, ann.id).map((d) => d.id)).toEqual([deal.id]);
    expect(other.contactId).toBe(bo.id);
    expect(() => contactDeals(ctx, 'nope')).toThrow('not found');
  });

  it('moves deal roles when contacts are merged, without clashes', () => {
    const { ctx, bo, cy, deal } = setup();
    const second = createDeal(ctx, { name: 'Second' });
    addDealContact(ctx, deal.id, bo.id, 'champion');
    addDealContact(ctx, deal.id, cy.id, 'billing');
    addDealContact(ctx, second.id, cy.id, 'user');
    mergeContacts(ctx, bo.id, cy.id);
    expect(people(dealContacts(ctx, deal.id))).toEqual([
      ['Ann', null],
      ['Bo', 'champion'],
    ]);
    expect(people(dealContacts(ctx, second.id))).toEqual([['Bo', 'user']]);
  });
});
