import { describe, expect, it } from 'vitest';
import { createCompany } from '../src/crm/companies.js';
import {
  createContact,
  findContactByEmail,
  getContact,
  listContacts,
  setContactArchived,
  updateContact,
} from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { makeCtx } from './helpers.js';

describe('contacts', () => {
  it('creates a contact with normalized email and phone and default stage', () => {
    const ctx = makeCtx();
    const c = createContact(ctx, {
      email: ' Jane@Example.com ',
      firstName: ' Jane ',
      lastName: 'Doe',
      phone: '+1 (415) 555-0100',
      source: 'web form',
    });
    expect(c).toMatchObject({
      email: 'jane@example.com',
      firstName: 'Jane',
      lastName: 'Doe',
      phone: '+14155550100',
      lifecycleStage: 'subscriber',
      source: 'web form',
      companyId: null,
      archivedAt: null,
    });
    expect(getContact(ctx, c.id)).toEqual(c);
    expect(findContactByEmail(ctx, 'JANE@example.com')?.id).toBe(c.id);
    expect(findContactByEmail(ctx, 'nobody@example.com')).toBeNull();
    expect(findContactByEmail(ctx, 'bad')).toBeNull();
  });

  it('accepts a contact with only a phone or only a name', () => {
    const ctx = makeCtx();
    expect(createContact(ctx, { phone: '415 555 0100' }).phone).toBe('4155550100');
    expect(createContact(ctx, { firstName: 'Mo' }).firstName).toBe('Mo');
  });

  it('requires an email, phone or name', () => {
    const ctx = makeCtx();
    expect(() => createContact(ctx, {})).toThrow(expect.objectContaining({ code: 'VALIDATION' }));
    expect(() => createContact(ctx, { email: '  ', firstName: ' ' })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });

  it.each([
    [{ email: 'not-an-email' }],
    [{ phone: '12' }],
    [{ firstName: 'x'.repeat(101) }],
    [{ email: 'a@b.co', lifecycleStage: 'vip' }],
    [{ email: 'a@b.co', unknown: 1 }],
    [{ email: 'a@b.co', custom: { nope: 1 } }],
  ])('rejects %j', (input) => {
    const ctx = makeCtx();
    expect(() => createContact(ctx, input as never)).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });

  it('rejects duplicate emails case-insensitively', () => {
    const ctx = makeCtx();
    const a = createContact(ctx, { email: 'a@b.co' });
    expect(() => createContact(ctx, { email: 'A@B.CO' })).toThrow(
      expect.objectContaining({ code: 'CONFLICT', details: { existingId: a.id, field: 'email' } }),
    );
  });

  it('links to a company explicitly, by work-email domain, or not at all', () => {
    const ctx = makeCtx();
    const acme = createCompany(ctx, { name: 'Acme', domain: 'acme.io' });
    const other = createCompany(ctx, { name: 'Other' });
    expect(createContact(ctx, { email: 'a@acme.io' }).companyId).toBe(acme.id);
    expect(createContact(ctx, { email: 'b@acme.io', companyId: other.id }).companyId).toBe(
      other.id,
    );
    expect(
      createContact(ctx, { email: 'c@acme.io' }, { autoAssociateCompany: false }).companyId,
    ).toBeNull();
    expect(createContact(ctx, { email: 'd@gmail.com' }).companyId).toBeNull();
    expect(createContact(ctx, { email: 'e@unknown.io' }).companyId).toBeNull();
    expect(() => createContact(ctx, { email: 'f@x.io', companyId: 'missing' })).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
  });

  it('unlinks contacts when their company is deleted', () => {
    const ctx = makeCtx();
    const acme = createCompany(ctx, { name: 'Acme', domain: 'acme.io' });
    const c = createContact(ctx, { email: 'a@acme.io' });
    ctx.db.prepare('DELETE FROM companies WHERE id = ?').run(acme.id);
    expect(getContact(ctx, c.id).companyId).toBeNull();
  });

  it('updates only the fields given', () => {
    const ctx = makeCtx();
    defineCustomField(ctx, { objectType: 'contact', key: 'score', label: 'Score', type: 'number' });
    const company = createCompany(ctx, { name: 'Acme' });
    const c = createContact(ctx, { email: 'a@b.co', firstName: 'A', custom: { score: 1 } });
    ctx.advance(5000);
    const u = updateContact(ctx, c.id, {
      lastName: 'Z',
      lifecycleStage: 'lead',
      companyId: company.id,
      custom: { score: 2 },
    });
    expect(u).toMatchObject({
      email: 'a@b.co',
      firstName: 'A',
      lastName: 'Z',
      lifecycleStage: 'lead',
      companyId: company.id,
      custom: { score: 2 },
      updatedAt: '2026-12-03T00:00:05.000Z',
      createdAt: '2026-12-03T00:00:00.000Z',
    });
    const cleared = updateContact(ctx, c.id, { phone: '4155550100', companyId: null, source: 'x' });
    expect(cleared).toMatchObject({ phone: '4155550100', companyId: null, source: 'x' });
    expect(updateContact(ctx, c.id, { email: 'NEW@b.co' }).email).toBe('new@b.co');
    expect(updateContact(ctx, c.id, { email: 'new@b.co' }).email).toBe('new@b.co');
  });

  it('rejects bad updates', () => {
    const ctx = makeCtx();
    const a = createContact(ctx, { email: 'a@b.co' });
    const b = createContact(ctx, { email: 'b@b.co' });
    expect(() => updateContact(ctx, b.id, { email: 'a@b.co' })).toThrow(
      expect.objectContaining({ code: 'CONFLICT' }),
    );
    expect(() => updateContact(ctx, b.id, { email: null })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
    expect(() => updateContact(ctx, b.id, { phone: 'nope' })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
    expect(() => updateContact(ctx, b.id, { companyId: 'missing' })).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(() => updateContact(ctx, 'missing', { firstName: 'x' })).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(getContact(ctx, a.id).email).toBe('a@b.co');
  });

  it('archives and restores', () => {
    const ctx = makeCtx();
    const c = createContact(ctx, { email: 'a@b.co' });
    setContactArchived(ctx, c.id, true);
    expect(listContacts(ctx).items).toEqual([]);
    expect(listContacts(ctx, { includeArchived: true }).items).toHaveLength(1);
    expect(setContactArchived(ctx, c.id, false).archivedAt).toBeNull();
    expect(() => setContactArchived(ctx, 'missing', true)).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
  });

  it('filters, searches and pages', () => {
    const ctx = makeCtx();
    const acme = createCompany(ctx, { name: 'Acme', domain: 'acme.io' });
    createContact(ctx, {
      email: 'jane@acme.io',
      firstName: 'Jane',
      lastName: 'Doe',
      lifecycleStage: 'lead',
    });
    createContact(ctx, { email: 'john@other.io', firstName: 'John', lastName: 'Roe' });
    createContact(ctx, { phone: '+44 20 7946 0958', firstName: 'Ann' });
    expect(listContacts(ctx, { lifecycleStage: 'lead' }).items.map((c) => c.firstName)).toEqual([
      'Jane',
    ]);
    expect(listContacts(ctx, { companyId: acme.id }).items).toHaveLength(1);
    expect(listContacts(ctx, { search: 'jane doe' }).items).toHaveLength(1);
    expect(listContacts(ctx, { search: 'OTHER.IO' }).items.map((c) => c.firstName)).toEqual([
      'John',
    ]);
    expect(listContacts(ctx, { search: '7946' }).items.map((c) => c.firstName)).toEqual(['Ann']);
    const p1 = listContacts(ctx, { limit: 2 });
    expect(p1.items).toHaveLength(2);
    const p2 = listContacts(ctx, { limit: 2, after: p1.nextCursor ?? '' });
    expect(p2).toMatchObject({ nextCursor: null });
    expect(p2.items.map((c) => c.firstName)).toEqual(['Ann']);
  });

  it('lists 10k contacts quickly', () => {
    const ctx = makeCtx();
    const insert = ctx.db.transaction(() => {
      for (let i = 0; i < 10_000; i++) createContact(ctx, { email: `user${i}@example.com` });
    });
    insert();
    const start = performance.now();
    const page = listContacts(ctx, { search: 'user9999@', limit: 10 });
    expect(page.items).toHaveLength(1);
    expect(performance.now() - start).toBeLessThan(200);
  }, 60_000);
});
