import { describe, expect, it } from 'vitest';
import {
  createCompany,
  companyBranches,
  findCompanyByDomain,
  getCompany,
  listCompanies,
  setCompanyArchived,
  updateCompany,
} from '../src/crm/companies.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { makeCtx } from './helpers.js';

describe('companies', () => {
  it('creates a company with a normalized domain', () => {
    const ctx = makeCtx();
    const c = createCompany(ctx, { name: ' Acme ', domain: 'https://www.ACME.io/home' });
    expect(c).toMatchObject({
      name: 'Acme',
      domain: 'acme.io',
      industry: null,
      custom: {},
      createdAt: '2026-12-03T00:00:00.000Z',
      archivedAt: null,
    });
    expect(getCompany(ctx, c.id)).toEqual(c);
    expect(findCompanyByDomain(ctx, 'acme.io')?.id).toBe(c.id);
    expect(findCompanyByDomain(ctx, 'other.io')).toBeNull();
    expect(findCompanyByDomain(ctx, 'not a domain')).toBeNull();
  });

  it('treats a blank domain as none', () => {
    const ctx = makeCtx();
    expect(createCompany(ctx, { name: 'A', domain: '  ' }).domain).toBeNull();
    expect(createCompany(ctx, { name: 'B', domain: null }).domain).toBeNull();
  });

  it('rejects invalid input', () => {
    const ctx = makeCtx();
    expect(() => createCompany(ctx, { name: '' })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
    expect(() => createCompany(ctx, { name: 'A', domain: 'nope' })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
    expect(() => createCompany(ctx, { name: 'A', custom: { missing: 1 } })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });

  it('rejects a duplicate domain with the existing id', () => {
    const ctx = makeCtx();
    const a = createCompany(ctx, { name: 'A', domain: 'acme.io' });
    expect(() => createCompany(ctx, { name: 'B', domain: 'www.acme.io' })).toThrow(
      expect.objectContaining({ code: 'CONFLICT', details: { existingId: a.id, field: 'domain' } }),
    );
  });

  it('updates fields, keeps what is not mentioned, and stamps updatedAt', () => {
    const ctx = makeCtx();
    defineCustomField(ctx, { objectType: 'company', key: 'seats', label: 'Seats', type: 'number' });
    const c = createCompany(ctx, {
      name: 'A',
      domain: 'a.io',
      industry: 'Retail',
      custom: { seats: 5 },
    });
    ctx.advance(1000);
    const u = updateCompany(ctx, c.id, { name: 'A2', custom: { seats: 6 } });
    expect(u).toMatchObject({
      name: 'A2',
      domain: 'a.io',
      industry: 'Retail',
      custom: { seats: 6 },
    });
    expect(u.updatedAt).toBe('2026-12-03T00:00:01.000Z');
    expect(updateCompany(ctx, c.id, { domain: 'b.io', industry: null })).toMatchObject({
      domain: 'b.io',
      industry: null,
    });
    expect(updateCompany(ctx, c.id, { domain: 'b.io' }).domain).toBe('b.io');
  });

  it('refuses to update to another company domain, or a missing company', () => {
    const ctx = makeCtx();
    createCompany(ctx, { name: 'A', domain: 'a.io' });
    const b = createCompany(ctx, { name: 'B', domain: 'b.io' });
    expect(() => updateCompany(ctx, b.id, { domain: 'a.io' })).toThrow(
      expect.objectContaining({ code: 'CONFLICT' }),
    );
    expect(() => updateCompany(ctx, 'nope', { name: 'x' })).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(() => updateCompany(ctx, b.id, { bogus: 1 } as never)).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });

  it('archives and restores', () => {
    const ctx = makeCtx();
    const c = createCompany(ctx, { name: 'A' });
    expect(setCompanyArchived(ctx, c.id, true).archivedAt).toBe('2026-12-03T00:00:00.000Z');
    expect(listCompanies(ctx).items).toEqual([]);
    expect(listCompanies(ctx, { includeArchived: true }).items).toHaveLength(1);
    expect(setCompanyArchived(ctx, c.id, false).archivedAt).toBeNull();
    expect(() => setCompanyArchived(ctx, 'nope', true)).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
  });

  it('pages through companies in creation order and searches safely', () => {
    const ctx = makeCtx();
    const names = ['Alpha', 'Beta', 'Gamma', '100% Juice', 'Under_score'];
    for (const n of names) createCompany(ctx, { name: n });
    const first = listCompanies(ctx, { limit: 2 });
    expect(first.items.map((c) => c.name)).toEqual(['Alpha', 'Beta']);
    const second = listCompanies(ctx, { limit: 2, after: first.nextCursor ?? '' });
    expect(second.items.map((c) => c.name)).toEqual(['Gamma', '100% Juice']);
    const third = listCompanies(ctx, { limit: 2, after: second.nextCursor ?? '' });
    expect(third).toMatchObject({ nextCursor: null });
    expect(third.items.map((c) => c.name)).toEqual(['Under_score']);
    expect(listCompanies(ctx, { search: '%' }).items.map((c) => c.name)).toEqual(['100% Juice']);
    expect(listCompanies(ctx, { search: '_' }).items.map((c) => c.name)).toEqual(['Under_score']);
    expect(listCompanies(ctx, { search: 'amm' }).items.map((c) => c.name)).toEqual(['Gamma']);
    expect(() => listCompanies(ctx, { limit: 0 })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });
});

describe('company groups', () => {
  it('links branches to a parent, and refuses loops', () => {
    const ctx = makeCtx();
    const group = createCompany(ctx, { name: 'Bloom Group' });
    const north = createCompany(ctx, { name: 'Bloom North', parentId: group.id });
    const south = createCompany(ctx, { name: 'Bloom South' });
    expect(north.parentId).toBe(group.id);
    expect(() => createCompany(ctx, { name: 'X', parentId: 'nope' })).toThrow('not found');
    expect(updateCompany(ctx, south.id, { parentId: group.id }).parentId).toBe(group.id);
    expect(companyBranches(ctx, group.id).map((c) => c.name)).toEqual([
      'Bloom North',
      'Bloom South',
    ]);
    expect(() => updateCompany(ctx, group.id, { parentId: north.id })).toThrow('cannot belong');
    expect(() => updateCompany(ctx, group.id, { parentId: group.id })).toThrow('cannot belong');
    // Other changes keep the parent; null takes it away.
    expect(updateCompany(ctx, north.id, { industry: 'Florist' }).parentId).toBe(group.id);
    expect(updateCompany(ctx, north.id, { parentId: null }).parentId).toBeNull();
    setCompanyArchived(ctx, south.id, true);
    expect(companyBranches(ctx, group.id)).toEqual([]);
  });
});
