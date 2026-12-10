import { describe, expect, it } from 'vitest';
import {
  companyBranches,
  createCompany,
  getCompany,
  setCompanyArchived,
  updateCompany,
} from '../src/crm/companies.js';
import { createContact, getContact } from '../src/crm/contacts.js';
import { addNote, createTask, listTasks } from '../src/crm/activities.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { createDeal, getDeal } from '../src/crm/deals.js';
import { findDuplicateCompanies, mergeCompanies } from '../src/crm/duplicates.js';
import { normalizeCompanyName } from '../src/crm/normalize.js';
import { companyTimeline } from '../src/events/events.js';
import { createTicket, getTicket } from '../src/service/tickets.js';
import { makeCtx } from './helpers.js';

describe('normalizeCompanyName', () => {
  it('ignores case, punctuation and legal endings', () => {
    expect(normalizeCompanyName('Bloom & Co., Ltd.')).toBe('bloom');
    expect(normalizeCompanyName('  BLOOM ')).toBe('bloom');
    expect(normalizeCompanyName('Acme Corporation')).toBe('acme');
    expect(normalizeCompanyName('Co')).toBe('co');
    expect(normalizeCompanyName('...')).toBe('');
  });
});

describe('findDuplicateCompanies', () => {
  it('groups by website (ignoring www and case) and by name', () => {
    const ctx = makeCtx();
    const a = createCompany(ctx, { name: 'Bloom Florists', domain: 'bloom.example' });
    const b = createCompany(ctx, { name: 'Bloom Florists Ltd' });
    const c = createCompany(ctx, { name: 'Petal Shop', domain: 'petal.example' });
    const d = createCompany(ctx, { name: 'Petals', domain: 'other.example' });
    // Older data can hold a domain as typed; it still matches.
    ctx.db.prepare('UPDATE companies SET domain = ? WHERE id = ?').run('WWW.Petal.example', d.id);
    createCompany(ctx, { name: 'Unique' });
    const gone = createCompany(ctx, { name: 'bloom florists inc' });
    setCompanyArchived(ctx, gone.id, true);
    expect(findDuplicateCompanies(ctx)).toEqual([
      { companyIds: [a.id, b.id], reasons: ['same_name'] },
      { companyIds: [c.id, d.id], reasons: ['same_domain'] },
    ]);
  });

  it('finds nothing in a tidy list', () => {
    const ctx = makeCtx();
    createCompany(ctx, { name: 'One' });
    createCompany(ctx, { name: 'Two' });
    expect(findDuplicateCompanies(ctx)).toEqual([]);
  });
});

describe('mergeCompanies', () => {
  it('moves everything onto the primary, fills gaps and archives the duplicate', () => {
    const ctx = makeCtx();
    defineCustomField(ctx, { objectType: 'company', key: 'size', label: 'Size', type: 'text' });
    const group = createCompany(ctx, { name: 'Group' });
    const p = createCompany(ctx, { name: 'Bloom', custom: { size: 'small' } });
    const d = createCompany(ctx, {
      name: 'Bloom Ltd',
      domain: 'bloom.example',
      industry: 'Flowers',
      parentId: group.id,
    });
    const branch = createCompany(ctx, { name: 'Bloom North', parentId: d.id });
    const ann = createContact(ctx, { email: 'ann@bloom.example', companyId: d.id });
    const deal = createDeal(ctx, { name: 'Order', companyId: d.id });
    const ticket = createTicket(ctx, { subject: 'Help', contactId: ann.id, companyId: d.id });
    createTask(ctx, { title: 'Call', companyId: d.id });
    addNote(ctx, { body: 'Likes roses', companyId: d.id });

    const merged = mergeCompanies(ctx, p.id, d.id);
    expect(merged).toMatchObject({
      name: 'Bloom',
      domain: 'bloom.example',
      industry: 'Flowers',
      parentId: group.id,
      custom: { size: 'small' },
    });
    expect(getCompany(ctx, d.id)).toMatchObject({ domain: null, parentId: null });
    expect(getCompany(ctx, d.id).archivedAt).not.toBeNull();
    expect(getContact(ctx, ann.id).companyId).toBe(p.id);
    expect(getDeal(ctx, deal.id).companyId).toBe(p.id);
    expect(getTicket(ctx, ticket.id).companyId).toBe(p.id);
    expect(listTasks(ctx, { companyId: p.id }).items).toHaveLength(1);
    expect(companyBranches(ctx, p.id).map((c) => c.id)).toEqual([branch.id]);
    const types = companyTimeline(ctx, p.id).items.map((e) => e.type);
    expect(types[0]).toBe('company.merged');
    expect(types.filter((t) => t === 'company.created')).toHaveLength(2);
    expect(findDuplicateCompanies(ctx)).toEqual([]);
  });

  it('refuses merging into itself, into its own branch or into an archived company', () => {
    const ctx = makeCtx();
    const head = createCompany(ctx, { name: 'Head' });
    const branch = createCompany(ctx, { name: 'Branch', parentId: head.id });
    const twig = createCompany(ctx, { name: 'Twig', parentId: branch.id });
    expect(() => mergeCompanies(ctx, head.id, head.id)).toThrow('into itself');
    expect(() => mergeCompanies(ctx, twig.id, head.id)).toThrow('its own branches');
    expect(() => mergeCompanies(ctx, head.id, 'nope')).toThrow('not found');
    const old = createCompany(ctx, { name: 'Old' });
    setCompanyArchived(ctx, old.id, true);
    expect(() => mergeCompanies(ctx, old.id, head.id)).toThrow('archived');
    // Merging a branch into its parent is fine: the branch's own branches move up.
    mergeCompanies(ctx, head.id, branch.id);
    expect(getCompany(ctx, twig.id).parentId).toBe(head.id);
    expect(getCompany(ctx, head.id).parentId).toBeNull();
  });

  it('does not take a parent that would loop back to the primary', () => {
    const ctx = makeCtx();
    const p = createCompany(ctx, { name: 'P' });
    const child = createCompany(ctx, { name: 'Child', parentId: p.id });
    const d = createCompany(ctx, { name: 'D' });
    updateCompany(ctx, d.id, { parentId: child.id });
    expect(mergeCompanies(ctx, p.id, d.id).parentId).toBeNull();
  });
});
