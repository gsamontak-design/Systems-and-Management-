import { describe, expect, it } from 'vitest';
import { createTask } from '../src/crm/activities.js';
import { createCompany, setCompanyArchived } from '../src/crm/companies.js';
import { createContact, setContactArchived } from '../src/crm/contacts.js';
import { createDeal } from '../src/crm/deals.js';
import { searchRecords } from '../src/crm/search.js';
import { createArticle } from '../src/service/knowledge.js';
import { createTicket } from '../src/service/tickets.js';
import { makeCtx } from './helpers.js';

const titles = (groups: ReturnType<typeof searchRecords>, kind: string) =>
  groups.find((g) => g.kind === kind)?.hits.map((h) => h.title) ?? [];

describe('searchRecords', () => {
  it('finds every kind of record, grouped, best matches first', () => {
    const ctx = makeCtx();
    const rose = createCompany(ctx, { name: 'Rose & Co', domain: 'rose.example' });
    createCompany(ctx, { name: 'Primrose' });
    createCompany(ctx, { name: 'Roses' });
    createCompany(ctx, { name: 'Rose' });
    const ann = createContact(ctx, {
      firstName: 'Ann',
      lastName: 'Lee',
      email: 'ann@rose.example',
      companyId: rose.id,
    });
    createContact(ctx, { phone: '+15550001111' });
    createDeal(ctx, { name: 'Rose wedding', contactId: ann.id });
    const ticket = createTicket(ctx, { subject: 'Wilted roses', contactId: ann.id });
    createTask(ctx, { title: 'Call about roses' });
    createArticle(ctx, { title: 'Caring for roses', body: 'Water them.' });

    const groups = searchRecords(ctx, 'ROSE');
    expect(groups.map((g) => g.kind)).toEqual([
      'contact',
      'company',
      'deal',
      'ticket',
      'task',
      'article',
    ]);
    expect(titles(groups, 'company')).toEqual(['Rose', 'Rose & Co', 'Roses', 'Primrose']);
    expect(groups[0]?.hits[0]).toEqual({
      id: ann.id,
      title: 'Ann Lee',
      detail: 'ann@rose.example',
    });
    expect(titles(groups, 'deal')).toEqual(['Rose wedding']);
    expect(groups.find((g) => g.kind === 'deal')?.hits[0]?.detail).toBe('New');
    expect(titles(searchRecords(ctx, 'ann lee'), 'contact')).toEqual(['Ann Lee']);
    expect(titles(searchRecords(ctx, '5550001'), 'contact')).toEqual(['+15550001111']);
    expect(titles(searchRecords(ctx, String(ticket.number)), 'ticket')).toEqual([
      `#${String(ticket.number)} Wilted roses`,
    ]);
    expect(titles(searchRecords(ctx, 'rose.example'), 'company')).toEqual(['Rose & Co']);
  });

  it('keeps to the limit, and leaves out archived records unless asked', () => {
    const ctx = makeCtx();
    for (let i = 0; i < 8; i++) createCompany(ctx, { name: `Shop ${String(i)}` });
    const gone = createContact(ctx, { firstName: 'Shopper' });
    setContactArchived(ctx, gone.id, true);
    const old = createCompany(ctx, { name: 'Shop old' });
    setCompanyArchived(ctx, old.id, true);
    expect(titles(searchRecords(ctx, 'shop'), 'company')).toHaveLength(5);
    expect(titles(searchRecords(ctx, 'shop', 20), 'company')).toHaveLength(8);
    expect(titles(searchRecords(ctx, 'shop'), 'contact')).toEqual([]);
    const all = searchRecords(ctx, 'shop', 20, { includeArchived: true });
    expect(titles(all, 'contact')).toEqual(['Shopper']);
    expect(titles(all, 'company')).toContain('Shop old');
  });

  it('treats % and _ as plain text and needs two characters', () => {
    const ctx = makeCtx();
    createCompany(ctx, { name: '100% Organic' });
    createCompany(ctx, { name: 'Organic_Farm' });
    createCompany(ctx, { name: 'Organic Farm' });
    expect(titles(searchRecords(ctx, '%'), 'company')).toEqual([]);
    expect(titles(searchRecords(ctx, '0%'), 'company')).toEqual(['100% Organic']);
    expect(titles(searchRecords(ctx, 'c_f'), 'company')).toEqual(['Organic_Farm']);
    expect(searchRecords(ctx, ' a ')).toEqual([]);
    expect(searchRecords(ctx, 'zzz')).toEqual([]);
  });

  it('rejects bad input', () => {
    const ctx = makeCtx();
    expect(() => searchRecords(ctx, 'x'.repeat(201))).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
    expect(() => searchRecords(ctx, 'ab', 0)).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
    expect(() => searchRecords(ctx, 'ab', 5, { nope: true } as never)).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });
});
