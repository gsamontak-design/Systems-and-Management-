import { describe, expect, it } from 'vitest';
import { createCompany } from '../src/crm/companies.js';
import { createContact } from '../src/crm/contacts.js';
import {
  customerHealth,
  healthScore,
  listCustomerHealth,
  type HealthFacts,
} from '../src/crm/customerHealth.js';
import { recordEvent } from '../src/events/events.js';
import { createInvoice, issueInvoice } from '../src/revenue/invoices.js';
import { createContract } from '../src/service/contracts.js';
import { checkServiceTargets, createTicket } from '../src/service/tickets.js';
import { makeCtx } from './helpers.js';

const nothing: HealthFacts = {
  openTickets: 0,
  lateTickets: 0,
  satisfaction: null,
  overdueInvoices: 0,
  quietDays: null,
  renewsOn: null,
  renewsInDays: null,
};
const points = (f: Partial<HealthFacts>) => 100 - healthScore({ ...nothing, ...f }).score;

describe('health score', () => {
  it('never counts what is not known against a customer', () => {
    expect(healthScore(nothing)).toMatchObject({ score: 100, level: 'good', reasons: [] });
    expect(healthScore(nothing).unknown).toHaveLength(3);
  });

  it('takes points for each known problem and says why, the biggest first', () => {
    const h = healthScore({
      openTickets: 3,
      lateTickets: 1,
      satisfaction: 0.4,
      overdueInvoices: 1,
      quietDays: 1,
      renewsOn: '2026-12-20',
      renewsInDays: 17,
    });
    expect(h).toMatchObject({ score: 35, level: 'at_risk', unknown: [] });
    expect(h.reasons).toEqual([
      { points: 25, text: 'Unhappy survey answers (40%)' },
      { points: 15, text: '1 overdue invoice' },
      { points: 10, text: '1 ticket past the target time' },
      { points: 10, text: 'Contract runs until 20 Dec 2026' },
      { points: 5, text: '3 open tickets' },
      { points: 0, text: 'Last in touch 1 day ago' },
    ]);
  });

  it('has limits for each part and never goes below zero', () => {
    expect(points({ openTickets: 1 })).toBe(0);
    expect(points({ openTickets: 9 })).toBe(10);
    expect(points({ lateTickets: 9 })).toBe(30);
    expect(points({ satisfaction: 0.6 })).toBe(10);
    expect(points({ satisfaction: 1 })).toBe(0);
    expect(points({ overdueInvoices: 9 })).toBe(25);
    expect(points({ quietDays: 0 })).toBe(0);
    expect(points({ quietDays: 100 })).toBe(10);
    expect(points({ quietDays: 200 })).toBe(20);
    expect(points({ renewsOn: '2027-12-20', renewsInDays: 300 })).toBe(0);
    expect(points({ renewsOn: '2026-01-20', renewsInDays: -3 })).toBe(20);
    expect(healthScore({ ...nothing, satisfaction: 0, quietDays: 100 }).level).toBe('watch');
    expect(
      points({
        openTickets: 9,
        lateTickets: 9,
        satisfaction: 0,
        overdueInvoices: 9,
        quietDays: 999,
        renewsOn: '2026-01-20',
        renewsInDays: -3,
      }),
    ).toBe(100);
  });
});

describe('customer health', () => {
  it('gathers facts for companies (with their people) and for people, worst first', () => {
    const ctx = makeCtx();
    const acme = createCompany(ctx, { name: 'Acme' });
    const ann = createContact(ctx, { email: 'ann@acme.example', companyId: acme.id });
    const bob = createContact(ctx, { firstName: 'Bob', lifecycleStage: 'customer' });
    createContact(ctx, { email: 'lead@mail.example' });
    createTicket(ctx, { subject: 'Help', contactId: ann.id, priority: 'urgent' });
    const invoice = createInvoice(ctx, {
      companyId: acme.id,
      lines: [{ name: 'Work', quantity: 1, unitPrice: 10 }],
      dueDays: 1,
    });
    issueInvoice(ctx, invoice.id);
    createContract(ctx, {
      name: 'Plan',
      companyId: acme.id,
      unit: 'hours',
      included: 1,
      endsOn: '2026-12-10',
    });
    const answer = ctx.db.prepare(
      `INSERT INTO survey_responses (id, message_id, survey, contact_id, score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    answer.run('a', 'a', 'csat', ann.id, 5, '2026-12-01', '2026-12-01');
    answer.run('b', 'b', 'nps', ann.id, 0, '2026-12-01', '2026-12-01');
    answer.run('c', 'c', 'nps', ann.id, 10, '2020-12-01', '2020-12-01'); // Too long ago.
    ctx.advance(3 * 86_400_000);
    checkServiceTargets(ctx);
    const list = listCustomerHealth(ctx);
    expect(list.map((h) => h.name)).toEqual(['Acme', 'Bob']);
    expect(list[0]?.reasons.map((r) => r.text)).toEqual([
      '1 overdue invoice',
      '1 ticket past the target time',
      'Mixed survey answers (50%)',
      'Contract runs until 10 Dec 2026',
      '1 open ticket',
      'Last in touch 3 days ago',
    ]);
    expect(list[1]).toMatchObject({ type: 'contact', id: bob.id, score: 100 });
    // A second contract with no end: nothing to renew.
    createContract(ctx, { name: 'Always', companyId: acme.id, unit: 'hours', included: 1 });
    expect(customerHealth(ctx, 'company', acme.id).unknown[0]).toMatch(/^Renewal/);
    recordEvent(ctx, { type: 'call.logged', contactId: bob.id });
    expect(customerHealth(ctx, 'contact', bob.id).reasons[0]?.text).toBe('In touch today');
    expect(customerHealth(ctx, 'contact', ann.id).name).toBe('ann@acme.example');
    expect(() => customerHealth(ctx, 'deal' as 'contact', 'x')).toThrow(/company or a person/);
    expect(() => customerHealth(ctx, 'company', 'x')).toThrow(/not found/);
  });
});
