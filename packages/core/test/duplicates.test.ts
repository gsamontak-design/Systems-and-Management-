import { describe, expect, it } from 'vitest';
import { addNote, createTask, listNotes, listTasks } from '../src/crm/activities.js';
import { createCompany } from '../src/crm/companies.js';
import { createContact, getContact, setContactArchived } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { createDeal, getDeal } from '../src/crm/deals.js';
import {
  contactMergeHistory,
  emailIdentity,
  findDuplicateContacts,
  mergeContacts,
  phoneIdentity,
} from '../src/crm/duplicates.js';
import { makeCtx } from './helpers.js';

describe('identities', () => {
  it('collapses Gmail dots and +tags', () => {
    expect(emailIdentity('jane.doe+news@googlemail.com')).toBe('janedoe@gmail.com');
    expect(emailIdentity('jane.doe+x@acme.io')).toBe('jane.doe@acme.io');
  });

  it('compares phones by their last 10 digits', () => {
    expect(phoneIdentity('+14155550100')).toBe('4155550100');
    expect(phoneIdentity('5550100')).toBe('5550100');
  });
});

describe('findDuplicateContacts', () => {
  it('groups by phone, email alias, and name at the same company', () => {
    const ctx = makeCtx();
    const acme = createCompany(ctx, { name: 'Acme' });
    const a1 = createContact(ctx, { email: 'jane.doe@gmail.com', phone: '+1 415 555 0100' });
    const a2 = createContact(ctx, { email: 'janedoe+promo@gmail.com' });
    const a3 = createContact(ctx, { phone: '(415) 555-0100', firstName: 'J' });
    const b1 = createContact(ctx, { firstName: 'Sam', lastName: 'Lee', companyId: acme.id });
    const b2 = createContact(ctx, {
      firstName: 'sam',
      lastName: ' Lee',
      companyId: acme.id,
      email: 'sam@acme.io',
    });
    createContact(ctx, { firstName: 'Sam', lastName: 'Lee' });
    createContact(ctx, { email: 'unique@x.io' });
    const archived = createContact(ctx, { phone: '4155550100', firstName: 'Old' });
    setContactArchived(ctx, archived.id, true);

    const groups = findDuplicateContacts(ctx);
    expect(groups).toEqual([
      { contactIds: [a1.id, a2.id, a3.id], reasons: ['same_email_alias', 'same_phone'] },
      { contactIds: [b1.id, b2.id], reasons: ['same_name_and_company'] },
    ]);
  });

  it('finds nothing in a clean database', () => {
    const ctx = makeCtx();
    createContact(ctx, { email: 'a@b.co' });
    expect(findDuplicateContacts(ctx)).toEqual([]);
  });

  it('chains links through several contacts', () => {
    const ctx = makeCtx();
    const a = createContact(ctx, { email: 'x@gmail.com', phone: '111 222 3333' });
    const b = createContact(ctx, { phone: '1112223333', email: 'y@corp.io' });
    const c = createContact(ctx, { email: 'y+1@corp.io' });
    expect(findDuplicateContacts(ctx)).toEqual([
      { contactIds: [a.id, b.id, c.id], reasons: ['same_email_alias', 'same_phone'] },
    ]);
  });
});

describe('mergeContacts', () => {
  it('fills gaps from the duplicate, keeps the primary, moves deals and records the merge', () => {
    const ctx = makeCtx();
    defineCustomField(ctx, { objectType: 'contact', key: 'a', label: 'A', type: 'text' });
    defineCustomField(ctx, { objectType: 'contact', key: 'b', label: 'B', type: 'text' });
    const company = createCompany(ctx, { name: 'Acme' });
    const primary = createContact(ctx, {
      firstName: 'Jane',
      phone: '4155550100',
      custom: { a: 'p' },
    });
    const dup = createContact(ctx, {
      email: 'jane@acme.io',
      firstName: 'Janet',
      lastName: 'Doe',
      companyId: company.id,
      lifecycleStage: 'customer',
      source: 'import',
      custom: { a: 'd', b: 'd' },
    });
    const deal = createDeal(ctx, { name: 'Deal', contactId: dup.id });
    ctx.advance(1000);
    const merged = mergeContacts(ctx, primary.id, dup.id);
    expect(merged).toMatchObject({
      id: primary.id,
      email: 'jane@acme.io',
      firstName: 'Jane',
      lastName: 'Doe',
      phone: '4155550100',
      companyId: company.id,
      lifecycleStage: 'customer',
      source: 'import',
      custom: { a: 'p', b: 'd' },
      updatedAt: '2026-12-03T00:00:01.000Z',
    });
    expect(() => getContact(ctx, dup.id)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(getDeal(ctx, deal.id).contactId).toBe(primary.id);
    const history = contactMergeHistory(ctx, primary.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ mergedId: dup.id, merged: { email: 'jane@acme.io' } });
  });

  it("moves the duplicate's notes and tasks instead of losing them", () => {
    const ctx = makeCtx();
    const p = createContact(ctx, { firstName: 'Kept' });
    const d = createContact(ctx, { firstName: 'Twin' });
    addNote(ctx, { contactId: d.id, body: 'Likes tulips' });
    createTask(ctx, { title: 'Call back', contactId: d.id });
    mergeContacts(ctx, p.id, d.id);
    expect(listNotes(ctx, { contactId: p.id }).map((n) => n.body)).toEqual(['Likes tulips']);
    expect(listTasks(ctx, { contactId: p.id }).items.map((t) => t.title)).toEqual(['Call back']);
  });

  it('keeps the primary stage when it is further along, and treats "other" as lowest', () => {
    const ctx = makeCtx();
    const p = createContact(ctx, { firstName: 'A', lifecycleStage: 'opportunity' });
    const d = createContact(ctx, { firstName: 'B', lifecycleStage: 'lead' });
    expect(mergeContacts(ctx, p.id, d.id).lifecycleStage).toBe('opportunity');
    const p2 = createContact(ctx, { firstName: 'C', lifecycleStage: 'other' });
    const d2 = createContact(ctx, { firstName: 'D', lifecycleStage: 'subscriber' });
    expect(mergeContacts(ctx, p2.id, d2.id).lifecycleStage).toBe('subscriber');
  });

  it('rejects merging a contact into itself or a missing contact, changing nothing', () => {
    const ctx = makeCtx();
    const a = createContact(ctx, { email: 'a@b.co' });
    expect(() => mergeContacts(ctx, a.id, a.id)).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
    expect(() => mergeContacts(ctx, a.id, 'missing')).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(() => mergeContacts(ctx, 'missing', a.id)).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(getContact(ctx, a.id)).toEqual(a);
    expect(contactMergeHistory(ctx, a.id)).toEqual([]);
  });
});
