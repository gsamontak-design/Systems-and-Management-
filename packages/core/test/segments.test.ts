import { describe, expect, it } from 'vitest';
import { createCompany } from '../src/crm/companies.js';
import { createContact, setContactArchived } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { createDeal } from '../src/crm/deals.js';
import { compileFilter } from '../src/crm/filters.js';
import { ensureDefaultPipeline } from '../src/crm/pipelines.js';
import {
  countContacts,
  createSegment,
  deleteSegment,
  getSegment,
  isInSegment,
  listSegments,
  queryContacts,
  segmentMembers,
  segmentSize,
  updateSegment,
} from '../src/crm/segments.js';
import { makeCtx, type TestCtx } from './helpers.js';

function seed(): TestCtx {
  const ctx = makeCtx();
  defineCustomField(ctx, { objectType: 'contact', key: 'score', label: 'Score', type: 'number' });
  defineCustomField(ctx, { objectType: 'contact', key: 'vip', label: 'VIP', type: 'boolean' });
  defineCustomField(ctx, {
    objectType: 'contact',
    key: 'plan',
    label: 'Plan',
    type: 'select',
    options: ['free', 'pro'],
  });
  defineCustomField(ctx, { objectType: 'contact', key: 'renews', label: 'Renews', type: 'date' });
  const acme = createCompany(ctx, { name: 'Acme Corp', domain: 'acme.io', industry: 'Retail' });
  const sales = ensureDefaultPipeline(ctx);
  const won = sales.stages.find((s) => s.outcome === 'won')?.id ?? '';
  createContact(ctx, {
    email: 'ann@acme.io',
    firstName: 'Ann',
    lifecycleStage: 'customer',
    custom: { score: 90, vip: true, plan: 'pro', renews: '2027-01-15' },
  });
  ctx.advance(86_400_000 * 10);
  const bob = createContact(ctx, {
    email: 'bob@gmail.com',
    firstName: 'Bob',
    lifecycleStage: 'lead',
    source: 'Webinar',
    custom: { score: 40, vip: false, plan: 'free' },
  });
  ctx.advance(86_400_000 * 10);
  createContact(ctx, {
    phone: '4155550100',
    firstName: 'Cy',
    lifecycleStage: 'lead',
    companyId: acme.id,
  });
  const archived = createContact(ctx, { email: 'old@acme.io', lifecycleStage: 'lead' });
  setContactArchived(ctx, archived.id, true);
  createDeal(ctx, { name: 'Big', amount: 5000, contactId: bob.id, stageId: won });
  createDeal(ctx, { name: 'Small', amount: 50, contactId: bob.id });
  return ctx;
}

const names = (ctx: TestCtx, filter: unknown) =>
  queryContacts(ctx, filter).items.map((c) => c.firstName);

describe('contact filters', () => {
  it.each([
    [{ field: 'lifecycleStage', op: 'eq', value: 'lead' }, ['Bob', 'Cy']],
    [{ field: 'lifecycleStage', op: 'neq', value: 'lead' }, ['Ann']],
    [{ field: 'lifecycleStage', op: 'in', value: ['customer', 'evangelist'] }, ['Ann']],
    [{ field: 'email', op: 'eq', value: 'ANN@acme.io' }, ['Ann']],
    [{ field: 'email', op: 'ends_with', value: '@acme.io' }, ['Ann']],
    [{ field: 'email', op: 'starts_with', value: 'b' }, ['Bob']],
    [{ field: 'email', op: 'contains', value: 'GMAIL' }, ['Bob']],
    [{ field: 'email', op: 'not_contains', value: 'gmail' }, ['Ann', 'Cy']],
    [{ field: 'email', op: 'is_empty' }, ['Cy']],
    [{ field: 'email', op: 'is_not_empty' }, ['Ann', 'Bob']],
    [{ field: 'source', op: 'neq', value: 'webinar' }, ['Ann', 'Cy']],
    [{ field: 'email', op: 'in', value: ['bob@gmail.com', 'x@y.z'] }, ['Bob']],
    [{ field: 'company.name', op: 'contains', value: 'acme' }, ['Ann', 'Cy']],
    [{ field: 'company.industry', op: 'eq', value: 'retail' }, ['Ann', 'Cy']],
    [{ field: 'company.domain', op: 'is_empty' }, ['Bob']],
    [{ field: 'companyId', op: 'is_not_empty' }, ['Ann', 'Cy']],
    [{ field: 'custom.score', op: 'gte', value: 40 }, ['Ann', 'Bob']],
    [{ field: 'custom.score', op: 'gt', value: 40 }, ['Ann']],
    [{ field: 'custom.score', op: 'lt', value: 90 }, ['Bob']],
    [{ field: 'custom.score', op: 'lte', value: 90 }, ['Ann', 'Bob']],
    [{ field: 'custom.score', op: 'eq', value: 40 }, ['Bob']],
    [{ field: 'custom.score', op: 'neq', value: 40 }, ['Ann', 'Cy']],
    [{ field: 'custom.score', op: 'is_empty' }, ['Cy']],
    [{ field: 'custom.vip', op: 'eq', value: true }, ['Ann']],
    [{ field: 'custom.vip', op: 'eq', value: false }, ['Bob']],
    [{ field: 'custom.plan', op: 'in', value: ['pro'] }, ['Ann']],
    [{ field: 'custom.renews', op: 'before', value: '2027-02-01' }, ['Ann']],
    [{ field: 'custom.renews', op: 'after', value: '2027-02-01' }, []],
    [{ field: 'custom.renews', op: 'eq', value: '2027-01-15' }, ['Ann']],
    [{ field: 'createdAt', op: 'within_last_days', value: 15 }, ['Bob', 'Cy']],
    [{ field: 'createdAt', op: 'before', value: '2026-12-05T00:00:00Z' }, ['Ann']],
    [{ field: 'createdAt', op: 'after', value: '2026-12-15' }, ['Cy']],
    [{ hasDeal: {} }, ['Bob']],
    [{ hasDeal: { outcome: 'won', minAmount: 1000 } }, ['Bob']],
    [{ hasDeal: { outcome: 'lost' } }, []],
    [
      {
        all: [
          { field: 'lifecycleStage', op: 'eq', value: 'lead' },
          { any: [{ field: 'phone', op: 'is_not_empty' }, { hasDeal: { outcome: 'won' } }] },
        ],
      },
      ['Bob', 'Cy'],
    ],
    [{ not: { field: 'lifecycleStage', op: 'eq', value: 'lead' } }, ['Ann']],
  ])('%j', (filter, expected) => {
    const ctx = seed();
    expect(names(ctx, filter)).toEqual(expected);
    expect(countContacts(ctx, filter)).toBe(expected.length);
  });

  it('checks custom date within the last N days against the date part', () => {
    const ctx = seed();
    ctx.advance(86_400_000 * 400);
    expect(names(ctx, { field: 'custom.renews', op: 'within_last_days', value: 400 })).toEqual([
      'Ann',
    ]);
  });

  it.each([
    ['an unknown field', { field: 'favouriteColour', op: 'eq', value: 'x' }],
    ['an unknown custom field', { field: 'custom.nope', op: 'eq', value: 'x' }],
    ['an op the field does not support', { field: 'lifecycleStage', op: 'contains', value: 'x' }],
    ['a bad enum value', { field: 'lifecycleStage', op: 'eq', value: 'vip' }],
    ['a bad select value', { field: 'custom.plan', op: 'eq', value: 'gold' }],
    ['a number as text', { field: 'custom.score', op: 'gt', value: '5' }],
    ['a number eq with text', { field: 'custom.score', op: 'eq', value: '5' }],
    ['a boolean as text', { field: 'custom.vip', op: 'eq', value: 'yes' }],
    ['an empty text value', { field: 'email', op: 'eq', value: '' }],
    ['an empty contains', { field: 'email', op: 'contains', value: '' }],
    ['an empty list', { field: 'email', op: 'in', value: [] }],
    ['a list that is not a list', { field: 'email', op: 'in', value: 'a' }],
    ['a bad date', { field: 'createdAt', op: 'before', value: 'yesterday' }],
    ['a bad custom date', { field: 'custom.renews', op: 'before', value: '2027-1-1' }],
    ['negative days', { field: 'createdAt', op: 'within_last_days', value: -1 }],
    ['fractional days', { field: 'createdAt', op: 'within_last_days', value: 1.5 }],
    ['an empty group', { all: [] }],
    ['an unknown op', { field: 'email', op: 'regex', value: '.*' }],
    ['extra keys', { field: 'email', op: 'is_empty', sql: 'DROP TABLE contacts' }],
    ['a bad hasDeal', { hasDeal: { outcome: 'pending' } }],
    ['not an object', 'DROP TABLE contacts'],
  ])('rejects %s', (_label, filter) => {
    const ctx = seed();
    expect(() => compileFilter(ctx, filter)).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });

  it('limits nesting depth and condition count', () => {
    const ctx = seed();
    let deep: unknown = { field: 'email', op: 'is_empty' };
    for (let i = 0; i < 6; i++) deep = { not: deep };
    expect(() => compileFilter(ctx, deep)).toThrow(expect.objectContaining({ code: 'VALIDATION' }));
    const many = Array.from({ length: 51 }, () => ({ field: 'email', op: 'is_empty' }));
    expect(() => compileFilter(ctx, { all: [{ all: many }, { all: many }] })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });

  it('never puts values into SQL text', () => {
    const ctx = seed();
    const evil = "x'); DROP TABLE contacts; --";
    const { sql, params } = compileFilter(ctx, {
      any: [
        { field: 'email', op: 'eq', value: evil },
        { field: 'email', op: 'contains', value: evil },
        { field: 'email', op: 'in', value: [evil] },
      ],
    });
    expect(sql).not.toContain('DROP');
    expect(params).toContain(evil.toLowerCase());
    expect(names(ctx, { field: 'email', op: 'contains', value: evil })).toEqual([]);
    expect(countContacts(ctx, { field: 'email', op: 'is_not_empty' })).toBe(2);
  });

  it('treats % and _ in search text literally', () => {
    const ctx = seed();
    createContact(ctx, { email: 'a_b@x.io', firstName: 'Under' });
    expect(names(ctx, { field: 'email', op: 'contains', value: '_' })).toEqual(['Under']);
    expect(names(ctx, { field: 'email', op: 'contains', value: '%' })).toEqual([]);
  });

  it('pages results', () => {
    const ctx = seed();
    const filter = { field: 'firstName', op: 'is_not_empty' };
    const p1 = queryContacts(ctx, filter, { limit: 2 });
    expect(p1.items.map((c) => c.firstName)).toEqual(['Ann', 'Bob']);
    const p2 = queryContacts(ctx, filter, { limit: 2, after: p1.nextCursor ?? '' });
    expect(p2).toMatchObject({ nextCursor: null });
    expect(p2.items.map((c) => c.firstName)).toEqual(['Cy']);
    expect(() => queryContacts(ctx, filter, { limit: 0 })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });
});

describe('segments', () => {
  it('saves, lists, reads live membership, updates and deletes', () => {
    const ctx = seed();
    const s = createSegment(ctx, {
      name: 'Leads',
      filter: { field: 'lifecycleStage', op: 'eq', value: 'lead' },
    });
    expect(getSegment(ctx, s.id)).toEqual(s);
    expect(segmentSize(ctx, s.id)).toBe(2);
    expect(segmentMembers(ctx, s.id).items.map((c) => c.firstName)).toEqual(['Bob', 'Cy']);
    const dee = createContact(ctx, { firstName: 'Dee', lifecycleStage: 'lead' });
    expect(segmentSize(ctx, s.id)).toBe(3);
    expect(isInSegment(ctx, s.id, dee.id)).toBe(true);
    setContactArchived(ctx, dee.id, true);
    expect(isInSegment(ctx, s.id, dee.id)).toBe(false);

    createSegment(ctx, { name: 'All', filter: { field: 'firstName', op: 'is_not_empty' } });
    expect(listSegments(ctx).map((x) => x.name)).toEqual(['All', 'Leads']);

    ctx.advance(1000);
    const u = updateSegment(ctx, s.id, {
      filter: { field: 'lifecycleStage', op: 'eq', value: 'customer' },
    });
    expect(u.name).toBe('Leads');
    expect(u.updatedAt).not.toBe(s.updatedAt);
    expect(segmentSize(ctx, s.id)).toBe(1);
    expect(updateSegment(ctx, s.id, { name: 'Customers' }).filter).toEqual(u.filter);

    deleteSegment(ctx, s.id);
    expect(() => getSegment(ctx, s.id)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(() => {
      deleteSegment(ctx, s.id);
    }).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
  });

  it('rejects bad filters, blank or duplicate names', () => {
    const ctx = seed();
    const filter = { field: 'email', op: 'is_empty' };
    const s = createSegment(ctx, { name: 'A', filter });
    createSegment(ctx, { name: 'B', filter });
    expect(() => createSegment(ctx, { name: 'A', filter })).toThrow(
      expect.objectContaining({ code: 'CONFLICT' }),
    );
    expect(() => createSegment(ctx, { name: ' ', filter })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
    expect(() =>
      createSegment(ctx, { name: 'C', filter: { field: 'nope', op: 'eq', value: 1 } }),
    ).toThrow(expect.objectContaining({ code: 'VALIDATION' }));
    expect(() => updateSegment(ctx, s.id, { name: 'B' })).toThrow(
      expect.objectContaining({ code: 'CONFLICT' }),
    );
    expect(() => updateSegment(ctx, s.id, { filter: { bad: true } })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
    expect(updateSegment(ctx, s.id, { name: 'A' }).name).toBe('A');
  });

  it('counts 10k contacts by a segment quickly', () => {
    const ctx = seed();
    ctx.db.transaction(() => {
      for (let i = 0; i < 10_000; i++) {
        createContact(ctx, {
          email: `u${i}@x.io`,
          lifecycleStage: i % 2 === 0 ? 'lead' : 'customer',
        });
      }
    })();
    const start = performance.now();
    expect(countContacts(ctx, { field: 'lifecycleStage', op: 'eq', value: 'lead' })).toBe(5002);
    expect(performance.now() - start).toBeLessThan(200);
  });
});
