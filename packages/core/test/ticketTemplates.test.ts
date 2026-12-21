import { describe, expect, it } from 'vitest';
import { createCompany } from '../src/crm/companies.js';
import { createContact } from '../src/crm/contacts.js';
import { mergeCompanies, mergeContacts } from '../src/crm/duplicates.js';
import { eraseContact, exportContactData } from '../src/crm/privacy.js';
import { listTickets, mergeTickets, createTicket, ticketMessages } from '../src/service/tickets.js';
import {
  addTicketStep,
  createRecurringTicket,
  createTicketTemplate,
  deleteRecurringTicket,
  deleteTicketTemplate,
  getTicketTemplate,
  listRecurringTickets,
  listTicketTemplates,
  nextTicketDate,
  openRecurringTickets,
  removeTicketStep,
  setRecurringTicketPaused,
  setTicketStepDone,
  ticketFromTemplate,
  ticketSteps,
  updateTicketTemplate,
} from '../src/service/ticketTemplates.js';
import { saveSettings } from '../src/settings/settings.js';
import { makeCtx } from './helpers.js';

const DAY = 86_400_000;
const visit = {
  name: 'Boiler visit',
  subject: 'Yearly boiler check',
  body: 'Time for the yearly check.',
  priority: 'high' as const,
  assignee: 'Pat',
  tags: ['boiler'],
  steps: ['Call first', 'Check pressure'],
};

describe('ticket templates', () => {
  it('are saved, changed, listed and deleted', () => {
    const ctx = makeCtx();
    const t = createTicketTemplate(ctx, visit);
    expect(t).toMatchObject(visit);
    const plain = createTicketTemplate(ctx, { name: 'Any', subject: 'Hello' });
    expect(plain).toMatchObject({ body: null, priority: 'normal', assignee: null, steps: [] });
    expect(listTicketTemplates(ctx).map((x) => x.name)).toEqual(['Any', 'Boiler visit']);
    expect(() => createTicketTemplate(ctx, { name: 'Any', subject: 'x' })).toThrow(/already/);
    expect(() => updateTicketTemplate(ctx, t.id, { name: 'Any' })).toThrow(/already/);
    expect(() => createTicketTemplate(ctx, { name: 'x', subject: '' })).toThrow(/template/);
    expect(updateTicketTemplate(ctx, t.id, { body: null, steps: ['One'] })).toMatchObject({
      name: 'Boiler visit',
      body: null,
      steps: ['One'],
    });
    deleteTicketTemplate(ctx, t.id);
    expect(() => getTicketTemplate(ctx, t.id)).toThrow(/template/);
  });

  it('start a ticket with their checklist; what is typed wins', () => {
    const ctx = makeCtx();
    const t = createTicketTemplate(ctx, visit);
    const ticket = ticketFromTemplate(ctx, t.id, { subject: 'Check at Ann’s' });
    expect(ticket).toMatchObject({
      subject: 'Check at Ann’s',
      priority: 'high',
      assignee: 'Pat',
      tags: ['boiler'],
    });
    expect(ticketMessages(ctx, ticket.id)[0]?.body).toBe(visit.body);
    expect(ticketSteps(ctx, ticket.id).map((s) => s.text)).toEqual(visit.steps);
    const bare = createTicketTemplate(ctx, { name: 'Bare', subject: 'Bare' });
    expect(ticketMessages(ctx, ticketFromTemplate(ctx, bare.id).id)).toEqual([]);
  });
});

describe('ticket checklists', () => {
  it('add, tick, untick and remove steps', () => {
    const ctx = makeCtx();
    const { id } = createTicket(ctx, { subject: 'Broken' });
    const a = addTicketStep(ctx, id, ' Look ');
    const b = addTicketStep(ctx, id, 'Fix');
    expect(a.text).toBe('Look');
    expect(setTicketStepDone(ctx, a.id, true, 'Pat')).toMatchObject({ doneBy: 'Pat' });
    // Ticking twice keeps the first name.
    expect(setTicketStepDone(ctx, a.id, true, 'Kim').doneBy).toBe('Pat');
    expect(setTicketStepDone(ctx, a.id, false, 'Kim')).toMatchObject({
      doneAt: null,
      doneBy: null,
    });
    removeTicketStep(ctx, a.id);
    expect(ticketSteps(ctx, id).map((s) => s.id)).toEqual([b.id]);
    expect(() => {
      removeTicketStep(ctx, a.id);
    }).toThrow(/Step/);
    expect(() => addTicketStep(ctx, id, ' ')).toThrow(/step/);
    expect(() => addTicketStep(ctx, 'nope', 'x')).toThrow(/Ticket/);
    for (let i = 1; i < 100; i++) addTicketStep(ctx, id, `Step ${String(i)}`);
    expect(() => addTicketStep(ctx, id, 'One more')).toThrow(/at most 100/);
  });

  it('move with a merge, after the kept ticket’s own steps', () => {
    const ctx = makeCtx();
    const keep = createTicket(ctx, { subject: 'Keep' });
    const dup = createTicket(ctx, { subject: 'Dup' });
    for (const s of ['c', 'd']) addTicketStep(ctx, dup.id, s);
    for (const s of ['a', 'b']) addTicketStep(ctx, keep.id, s);
    mergeTickets(ctx, keep.id, dup.id);
    expect(ticketSteps(ctx, keep.id).map((s) => s.text)).toEqual(['a', 'b', 'c', 'd']);
    expect(ticketSteps(ctx, dup.id)).toEqual([]);
  });
});

describe('repeating tickets', () => {
  it('finds the next date, keeping month ends', () => {
    const next = (on: string, every: 'week' | 'month' | 'quarter' | 'year', from: string) =>
      nextTicketDate(on, every, 31, from);
    expect(next('2026-01-31', 'month', '2026-02-01')).toBe('2026-02-28');
    expect(next('2026-02-28', 'month', '2026-03-01')).toBe('2026-03-31');
    expect(next('2026-01-31', 'quarter', '2026-02-01')).toBe('2026-04-30');
    expect(next('2026-12-31', 'year', '2027-01-01')).toBe('2027-12-31');
    expect(next('2026-12-01', 'week', '2026-12-20')).toBe('2026-12-22');
    expect(next('2026-12-25', 'week', '2026-12-20')).toBe('2026-12-25');
    expect(nextTicketDate('2024-02-29', 'year', 29, '2028-01-01')).toBe('2028-02-29');
  });

  it('opens each due ticket once and catches up with one', () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@x.example' });
    const co = createCompany(ctx, { name: 'Acme' });
    const t = createTicketTemplate(ctx, visit);
    const r = createRecurringTicket(ctx, {
      templateId: t.id,
      contactId: ann.id,
      companyId: co.id,
      every: 'month',
      nextOn: '2026-12-31',
    });
    expect(r).toMatchObject({ templateName: 'Boiler visit', contactName: 'ann@x.example' });
    expect(openRecurringTickets(ctx)).toEqual([]);
    ctx.advance(28 * DAY); // 31 December
    const [first] = openRecurringTickets(ctx);
    expect(first).toMatchObject({ contactId: ann.id, companyId: co.id });
    expect(ticketSteps(ctx, first?.id ?? '')).toHaveLength(2);
    expect(openRecurringTickets(ctx)).toEqual([]);
    expect(listRecurringTickets(ctx)[0]?.nextOn).toBe('2027-01-31');
    // SAM was closed for over three months: one ticket, then the next date still to come.
    ctx.advance(100 * DAY); // 10 April
    expect(openRecurringTickets(ctx)).toHaveLength(1);
    expect(listRecurringTickets(ctx)[0]?.nextOn).toBe('2027-04-30');
    // Stopped after opening but before moving on: the same date does not open again.
    ctx.db.prepare("UPDATE recurring_tickets SET next_on = '2027-01-31'").run();
    expect(openRecurringTickets(ctx)).toEqual([]);
    expect(listTickets(ctx).items).toHaveLength(2);
    expect(listRecurringTickets(ctx)[0]?.nextOn).toBe('2027-04-30');
  });

  it('pause skips missed dates; delete keeps the tickets', () => {
    const ctx = makeCtx();
    const t = createTicketTemplate(ctx, visit);
    const r = createRecurringTicket(ctx, {
      templateId: t.id,
      every: 'week',
      nextOn: '2026-12-03',
    });
    expect(openRecurringTickets(ctx)).toHaveLength(1);
    setRecurringTicketPaused(ctx, r.id, true);
    ctx.advance(20 * DAY); // 23 December
    expect(openRecurringTickets(ctx)).toEqual([]);
    expect(setRecurringTicketPaused(ctx, r.id, false)).toMatchObject({
      paused: false,
      nextOn: '2026-12-24',
    });
    deleteRecurringTicket(ctx, r.id);
    expect(() => {
      deleteRecurringTicket(ctx, r.id);
    }).toThrow(/Repeating ticket/);
    expect(listTickets(ctx).items).toHaveLength(1);
    expect(() =>
      createRecurringTicket(ctx, { templateId: t.id, every: 'week', nextOn: '2026-12-01' }),
    ).toThrow(/in the past/);
  });

  it('goes by the date where the business is', () => {
    const ctx = makeCtx(); // midnight UTC on 3 December: the 2nd in New York
    saveSettings(ctx, {
      businessName: 'B',
      fromName: 'B',
      fromEmail: 'b@b.example',
      postalAddress: '1 Market St',
      timezone: 'America/New_York',
    });
    const t = createTicketTemplate(ctx, visit);
    createRecurringTicket(ctx, { templateId: t.id, every: 'year', nextOn: '2026-12-03' });
    expect(openRecurringTickets(ctx)).toEqual([]);
    ctx.advance(5 * 3_600_000);
    expect(openRecurringTickets(ctx)).toHaveLength(1);
  });

  it('follow merges, exports and erasing', () => {
    const ctx = makeCtx();
    const a = createContact(ctx, { email: 'a@x.example' });
    const b = createContact(ctx, { email: 'b@x.example' });
    const c1 = createCompany(ctx, { name: 'One' });
    const c2 = createCompany(ctx, { name: 'Two' });
    const t = createTicketTemplate(ctx, visit);
    createRecurringTicket(ctx, {
      templateId: t.id,
      contactId: b.id,
      companyId: c2.id,
      every: 'month',
      nextOn: '2026-12-03',
    });
    const [ticket] = openRecurringTickets(ctx);
    mergeContacts(ctx, a.id, b.id);
    mergeCompanies(ctx, c1.id, c2.id);
    expect(listRecurringTickets(ctx)[0]).toMatchObject({ contactId: a.id, companyId: c1.id });
    const data = exportContactData(ctx, a.id);
    expect(data.repeatTickets).toHaveLength(1);
    expect(data.ticketSteps).toHaveLength(2);
    eraseContact(ctx, a.id, 'a@x.example');
    expect(listRecurringTickets(ctx)).toEqual([]);
    expect(ticketSteps(ctx, ticket?.id ?? '')).toEqual([]);
  });
});
