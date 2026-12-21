import { describe, expect, it } from 'vitest';
import { createCompany } from '../src/crm/companies.js';
import { createContact } from '../src/crm/contacts.js';
import { mergeCompanies, mergeContacts } from '../src/crm/duplicates.js';
import { eraseContact, exportContactData } from '../src/crm/privacy.js';
import { createProduct } from '../src/revenue/products.js';
import { createRecurringInvoice } from '../src/revenue/recurring.js';
import { contractPeriod } from '../src/service/contractUse.js';
import {
  checkContracts,
  createContract,
  deleteContract,
  getContract,
  listContracts,
  ticketCoverage,
  updateContract,
} from '../src/service/contracts.js';
import { createTicket, getTicket } from '../src/service/tickets.js';
import {
  addHourBlock,
  billTime,
  deleteTimeEntry,
  getTimeEntry,
  hourBalances,
  logTime,
  saveHourlyRate,
  updateTimeEntry,
} from '../src/service/time.js';
import { listNotifications } from '../src/team/notifications.js';
import { createFirstOwner } from '../src/team/users.js';
import { makeCtx } from './helpers.js';

const DAY = 86_400_000;

function setup() {
  const ctx = makeCtx(); // Thursday 3 December 2026
  const sam = createFirstOwner(ctx, {
    email: 'sam@bloom.example',
    name: 'Sam',
    password: 'correct horse battery',
  });
  const acme = createCompany(ctx, { name: 'Acme' });
  const ann = createContact(ctx, {
    email: 'ann@acme.example',
    firstName: 'Ann',
    companyId: acme.id,
  });
  const bob = createContact(ctx, { email: 'bob@mail.example', firstName: 'Bob' });
  return { ctx, sam, acme, ann, bob };
}

describe('contract periods', () => {
  it('follow the start date, month ends included, and stop at the end date', () => {
    const monthly = { starts_on: '2027-01-31', ends_on: '2027-04-15', period: 'month' as const };
    expect(contractPeriod(monthly, '2027-01-30')).toBeNull();
    expect(contractPeriod(monthly, '2027-02-27')).toEqual({
      start: '2027-01-31',
      end: '2027-02-27',
    });
    expect(contractPeriod(monthly, '2027-02-28')).toEqual({
      start: '2027-02-28',
      end: '2027-03-30',
    });
    expect(contractPeriod(monthly, '2027-04-01')?.end).toBe('2027-04-15');
    expect(contractPeriod(monthly, '2027-04-16')).toBeNull();
    const open = { starts_on: '2026-01-01', ends_on: null };
    expect(contractPeriod({ ...open, period: 'quarter' }, '2026-05-02')).toEqual({
      start: '2026-04-01',
      end: '2026-06-30',
    });
    expect(contractPeriod({ ...open, period: 'year' }, '2028-05-02')?.start).toBe('2028-01-01');
    expect(contractPeriod({ ...open, period: 'whole' }, '2030-01-01')).toEqual({
      start: '2026-01-01',
      end: null,
    });
  });
});

describe('service contracts', () => {
  it('pay for logged billable time first, then prepaid hours, and only the rest is billed', () => {
    const { ctx, sam, acme, ann } = setup();
    saveHourlyRate(ctx, 60);
    const c = createContract(ctx, {
      name: 'Care plan',
      companyId: acme.id,
      unit: 'hours',
      included: 2,
      startsOn: '2026-12-01',
    });
    expect(c).toMatchObject({ covers: 'company', included: 120, status: 'running' });
    addHourBlock(ctx, { companyId: acme.id, hours: 0.5, startsOn: '2026-12-01' });
    const ticket = createTicket(ctx, { subject: 'Printer', contactId: ann.id });
    const e1 = logTime(ctx, sam.id, { ticketId: ticket.id, minutes: 90 });
    logTime(ctx, sam.id, { ticketId: ticket.id, minutes: 500, billable: false });
    const e2 = logTime(ctx, sam.id, { companyId: acme.id, minutes: 100 });
    expect(getTimeEntry(ctx, e1.id).prepaidMinutes).toBe(90);
    // 30 minutes from the contract, 30 from the prepaid hours, 40 left to bill.
    expect(getTimeEntry(ctx, e2.id).prepaidMinutes).toBe(60);
    expect(hourBalances(ctx, acme.id)[0]).toMatchObject({ usedMinutes: 30, unbilledMinutes: 40 });
    expect(getContract(ctx, c.id)).toMatchObject({
      nearlyUsed: true,
      current: { used: 120, left: 0, start: '2026-12-01', end: '2026-12-31' },
    });
    expect(billTime(ctx, acme.id).totalCents).toBe(4000);
    // What is on an invoice keeps what it had, even when the contract grows.
    updateContract(ctx, c.id, { included: 10 });
    expect(getTimeEntry(ctx, e2.id).prepaidMinutes).toBe(60);
    expect(getTimeEntry(ctx, e1.id).prepaidMinutes).toBe(90);
    // Next month starts fresh.
    ctx.advance(30 * DAY);
    expect(getContract(ctx, c.id).current).toMatchObject({ start: '2027-01-01', used: 0 });
  });

  it('are worked out again when time, or the contract, changes', () => {
    const { ctx, sam, acme } = setup();
    const e = logTime(ctx, sam.id, { companyId: acme.id, minutes: 60 });
    const c = createContract(ctx, {
      name: 'Plan',
      companyId: acme.id,
      unit: 'hours',
      included: 1.5,
    });
    const used = () => getContract(ctx, c.id).current?.used;
    expect(used()).toBe(60);
    updateTimeEntry(ctx, e.id, { minutes: 80 }, sam);
    expect(used()).toBe(80);
    updateTimeEntry(ctx, e.id, { billable: false }, sam);
    expect(used()).toBe(0);
    updateTimeEntry(ctx, e.id, { billable: true, workDate: '2026-11-01' }, sam);
    expect(used()).toBe(0);
    updateTimeEntry(ctx, e.id, { workDate: '2026-12-03' }, sam);
    deleteTimeEntry(ctx, e.id, sam);
    expect(used()).toBe(0);
    const again = logTime(ctx, sam.id, { companyId: acme.id, minutes: 60 });
    deleteContract(ctx, c.id);
    expect(getTimeEntry(ctx, again.id).prepaidMinutes).toBe(0);
    expect(() => getContract(ctx, c.id)).toThrow(/not found/);
  });

  it('count tickets, and say on each ticket whether it is covered', () => {
    const { ctx, sam, bob, ann } = setup();
    const c = createContract(ctx, {
      name: 'Two a month',
      contactId: bob.id,
      unit: 'tickets',
      included: 2,
    });
    expect(c.covers).toBe('person');
    const open = () => createTicket(ctx, { subject: 'Help', contactId: bob.id });
    const [one, , three] = [open(), open(), open()];
    expect(ticketCoverage(ctx, one)).toMatchObject({ state: 'covered', contract: { id: c.id } });
    expect(ticketCoverage(ctx, three)).toMatchObject({
      state: 'used_up',
      contract: { current: { used: 3, left: 0 } },
    });
    expect(ticketCoverage(ctx, createTicket(ctx, { subject: 'x', contactId: ann.id }))).toEqual({
      state: 'none',
      contract: null,
    });
    // Work on an included ticket is paid for; work on the third one is not.
    const paid = logTime(ctx, sam.id, { ticketId: one.id, minutes: 30 });
    const extra = logTime(ctx, sam.id, { ticketId: three.id, minutes: 30 });
    expect(getTimeEntry(ctx, paid.id).prepaidMinutes).toBe(30);
    expect(getTimeEntry(ctx, extra.id).prepaidMinutes).toBe(0);
    updateContract(ctx, c.id, { endsOn: '2026-12-04' });
    ctx.advance(5 * DAY);
    expect(getContract(ctx, c.id)).toMatchObject({ status: 'ended', current: null });
    expect(ticketCoverage(ctx, open()).state).toBe('ended');
  });

  it('cover a ticket while an hours contract has time left', () => {
    const { ctx, sam, acme, ann } = setup();
    const t = createTicket(ctx, { subject: 'Help', contactId: ann.id });
    createContract(ctx, {
      name: 'Later',
      companyId: acme.id,
      unit: 'hours',
      included: 5,
      startsOn: '2027-02-01',
    });
    expect(ticketCoverage(ctx, t).state).toBe('none');
    createContract(ctx, { name: 'Now', companyId: acme.id, unit: 'hours', included: 1 });
    expect(ticketCoverage(ctx, getTicket(ctx, t.id)).state).toBe('covered');
    logTime(ctx, sam.id, { ticketId: t.id, minutes: 60 });
    expect(ticketCoverage(ctx, t).state).toBe('used_up');
    expect(listContracts(ctx, { companyId: acme.id }).map((c) => c.status)).toEqual([
      'running',
      'upcoming',
    ]);
  });

  it('warn once when nearly used and once when about to end', () => {
    const { ctx, sam, acme, bob } = setup();
    createContract(ctx, {
      name: 'Care plan',
      companyId: acme.id,
      unit: 'hours',
      included: 1,
      endsOn: '2026-12-20',
    });
    createContract(ctx, { name: 'Small', contactId: bob.id, unit: 'tickets', included: 1 });
    expect(checkContracts(ctx)).toBe(1);
    logTime(ctx, sam.id, { companyId: acme.id, minutes: 50 });
    createTicket(ctx, { subject: 'Hi', contactId: bob.id });
    expect(checkContracts(ctx)).toBe(2);
    expect(checkContracts(ctx)).toBe(0);
    const texts = listNotifications(ctx, sam.id).items.map((n) => n.text);
    expect(texts).toContain('“Care plan” for Acme ends on 2026-12-20');
    expect(texts).toContain('“Care plan” for Acme has 10m left for now');
    expect(texts).toContain('“Small” for Bob has 0 tickets left for now');
  });

  it('link to a repeat invoice and a product, and check what is given', () => {
    const { ctx, acme, ann } = setup();
    const product = createProduct(ctx, { name: 'Support', unitPrice: 99 });
    const repeat = createRecurringInvoice(ctx, {
      name: 'Monthly support',
      contactId: ann.id,
      unit: 'month',
      lines: [{ productId: product.id, quantity: 1 }],
    });
    const base = { name: 'Plan', unit: 'tickets' as const, included: 3 };
    const c = createContract(ctx, {
      ...base,
      companyId: acme.id,
      contactId: ann.id,
      productId: product.id,
      recurringInvoiceId: repeat.id,
      notes: 'Ask Ann',
    });
    expect(c).toMatchObject({
      productName: 'Support',
      recurringInvoiceName: 'Monthly support',
      contactName: 'Ann',
    });
    expect(() => createContract(ctx, base)).toThrow(/who the contract is for/);
    expect(() => createContract(ctx, { ...base, companyId: 'nope' })).toThrow(/not found/);
    expect(() => createContract(ctx, { ...base, companyId: acme.id, included: 1.5 })).toThrow(
      /whole tickets/,
    );
    expect(() => updateContract(ctx, c.id, { endsOn: '2020-01-01' })).toThrow(/before it starts/);
    expect(() => updateContract(ctx, c.id, { unit: 'hours' })).toThrow(/how much is included/);
    expect(updateContract(ctx, c.id, { unit: 'hours', included: 2 }).included).toBe(120);
  });

  it('survive merging and erasing the customer', () => {
    const { ctx, acme, ann, bob } = setup();
    const c = createContract(ctx, {
      name: 'Plan',
      contactId: bob.id,
      unit: 'tickets',
      included: 3,
      notes: 'Bob is on holiday in May',
    });
    const twin = createCompany(ctx, { name: 'Acme Ltd' });
    const co = createContract(ctx, { name: 'Co', companyId: twin.id, unit: 'hours', included: 3 });
    mergeCompanies(ctx, acme.id, twin.id);
    expect(getContract(ctx, co.id).companyId).toBe(acme.id);
    mergeContacts(ctx, ann.id, bob.id);
    expect(getContract(ctx, c.id).contactId).toBe(ann.id);
    expect(exportContactData(ctx, ann.id).serviceContracts).toHaveLength(1);
    eraseContact(ctx, ann.id, 'ann@acme.example');
    expect(getContract(ctx, c.id)).toMatchObject({ contactId: null, notes: null });
    expect(checkContracts(ctx)).toBe(0);
  });
});
