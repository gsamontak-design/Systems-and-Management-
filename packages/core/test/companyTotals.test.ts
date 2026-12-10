import { describe, expect, it } from 'vitest';
import { createCompany } from '../src/crm/companies.js';
import { companyTotals } from '../src/crm/companyTotals.js';
import { createContact, setContactArchived } from '../src/crm/contacts.js';
import { createDeal, moveDeal, setDealArchived } from '../src/crm/deals.js';
import { exportCsv } from '../src/crm/export.js';
import { ensureDefaultPipeline } from '../src/crm/pipelines.js';
import { recordEvent } from '../src/events/events.js';
import { createTicket, updateTicket } from '../src/service/tickets.js';
import { makeCtx } from './helpers.js';

describe('companyTotals', () => {
  it('adds up people, open and won deals per currency, open tickets and last activity', () => {
    const ctx = makeCtx();
    const sales = ensureDefaultPipeline(ctx);
    const won = sales.stages.find((s) => s.outcome === 'won')?.id ?? '';
    const co = createCompany(ctx, { name: 'Lee Studio' });
    const other = createCompany(ctx, { name: 'Empty Ltd' });
    const ann = createContact(ctx, { email: 'ann@lee.example', companyId: co.id });
    const gone = createContact(ctx, { email: 'gone@lee.example', companyId: co.id });
    setContactArchived(ctx, gone.id, true);
    createDeal(ctx, { name: 'A', amount: 100, companyId: co.id });
    createDeal(ctx, { name: 'B', amount: 50.5, companyId: co.id });
    createDeal(ctx, { name: 'C', amount: 20, currency: 'EUR', companyId: co.id });
    const big = createDeal(ctx, { name: 'D', amount: 1000, companyId: co.id });
    moveDeal(ctx, big.id, won);
    const old = createDeal(ctx, { name: 'E', amount: 999, companyId: co.id });
    setDealArchived(ctx, old.id, true);
    createTicket(ctx, { subject: 'Help', companyId: co.id, contactId: ann.id });
    const solved = createTicket(ctx, { subject: 'Done', companyId: co.id });
    updateTicket(ctx, solved.id, { status: 'solved' });
    ctx.advance(60_000);
    recordEvent(ctx, { type: 'page.viewed', contactId: ann.id });

    const totals = companyTotals(ctx, [co.id, other.id, 'nope']);
    expect(Object.keys(totals).sort()).toEqual([co.id, other.id].sort());
    expect(totals[co.id]).toEqual({
      contacts: 1,
      openDealCents: { EUR: 2000, USD: 15050 },
      wonCents: { USD: 100000 },
      openTickets: 1,
      lastActivityAt: '2026-12-03T00:01:00.000Z',
    });
    expect(totals[other.id]).toEqual({
      contacts: 0,
      openDealCents: {},
      wonCents: {},
      openTickets: 0,
      // Adding the company is its first activity.
      lastActivityAt: '2026-12-03T00:00:00.000Z',
    });

    const csv = exportCsv(ctx, 'companies').csv;
    expect(csv.split('\n')[0]).toContain('Contacts,Open deals,Won,Open tickets,Last activity');
    expect(csv).toContain('EUR 20.00; USD 150.50');
    expect(csv).toContain('USD 1000.00');
  });

  it('takes no ids and refuses bad input', () => {
    const ctx = makeCtx();
    expect(companyTotals(ctx, [])).toEqual({});
    expect(() => companyTotals(ctx, [''])).toThrow(/company ids/);
    expect(() => companyTotals(ctx, 'x' as unknown as string[])).toThrow(/company ids/);
  });
});
