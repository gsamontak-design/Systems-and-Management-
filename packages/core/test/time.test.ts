import { describe, expect, it } from 'vitest';
import { createCompany } from '../src/crm/companies.js';
import { createContact } from '../src/crm/contacts.js';
import type { Ctx } from '../src/crm/context.js';
import { mergeCompanies } from '../src/crm/duplicates.js';
import { eraseContact } from '../src/crm/privacy.js';
import { isSamError, type SamError } from '../src/errors.js';
import { deleteInvoice, getInvoice } from '../src/revenue/invoices.js';
import { createTicket } from '../src/service/tickets.js';
import {
  addHourBlock,
  billTime,
  deleteTimeEntry,
  formatMinutes,
  getHourlyRate,
  hourBalances,
  listTimeEntries,
  logTime,
  saveHourlyRate,
  timesheet,
  updateTimeEntry,
} from '../src/service/time.js';
import { listNotifications } from '../src/team/notifications.js';
import { actorFor, createFirstOwner, createUser } from '../src/team/users.js';
import { makeCtx } from './helpers.js';

const PW = 'correct horse battery';

function err(fn: () => unknown): SamError {
  try {
    fn();
  } catch (e) {
    if (isSamError(e)) return e;
    throw e;
  }
  throw new Error('expected a SamError');
}

function setup() {
  const ctx = makeCtx();
  const sam = createFirstOwner(ctx, { email: 'sam@bloom.example', name: 'Sam', password: PW });
  const asSam: Ctx = { ...ctx, actor: actorFor(sam) };
  const kim = createUser(asSam, {
    email: 'kim@bloom.example',
    name: 'Kim',
    role: 'staff',
    password: PW,
  });
  const acme = createCompany(ctx, { name: 'Acme' });
  const ann = createContact(ctx, { email: 'ann@acme.example', firstName: 'Ann' });
  const ticket = createTicket(ctx, {
    subject: 'Printer broken',
    contactId: ann.id,
    companyId: acme.id,
  });
  return { ctx, sam, kim, acme, ann, ticket };
}

describe('time tracking', () => {
  it('logs time, takes the company from the ticket, and totals a week', () => {
    const { ctx, kim, acme, ticket } = setup();
    // The test clock is Thursday 3 Dec 2026; the week starts Monday 30 Nov.
    const e = logTime(ctx, kim.id, { ticketId: ticket.id, minutes: 90, note: 'Swapped toner' });
    expect(e).toMatchObject({ companyId: acme.id, workDate: '2026-12-03', billable: true });
    expect(e.label).toBe(`#${String(ticket.number)} Printer broken`);
    logTime(ctx, kim.id, {
      companyId: acme.id,
      minutes: 30,
      billable: false,
      workDate: '2026-11-30',
    });
    logTime(ctx, kim.id, { companyId: acme.id, minutes: 15, workDate: '2026-11-29' });
    const week = timesheet(ctx, kim.id);
    expect(week.weekStart).toBe('2026-11-30');
    expect(week.days).toHaveLength(7);
    expect(week.days[0]).toEqual({ date: '2026-11-30', billableMinutes: 0, otherMinutes: 30 });
    expect(week.days[3]).toEqual({ date: '2026-12-03', billableMinutes: 90, otherMinutes: 0 });
    expect([week.billableMinutes, week.otherMinutes, week.entries.length]).toEqual([90, 30, 2]);
    expect(timesheet(ctx, kim.id, '2026-11-29').billableMinutes).toBe(15);
    expect(listTimeEntries(ctx, { ticketId: ticket.id })).toHaveLength(1);
    expect(listTimeEntries(ctx, { from: '2026-12-01' })).toHaveLength(1);
    expect(err(() => logTime(ctx, kim.id, { minutes: 10 })).code).toBe('VALIDATION');
    expect(err(() => logTime(ctx, kim.id, { companyId: acme.id, minutes: 0 })).code).toBe(
      'VALIDATION',
    );
    expect(formatMinutes(90)).toBe('1h 30m');
  });

  it('draws billable time from the oldest prepaid hours first', () => {
    const { ctx, kim, acme } = setup();
    const old = addHourBlock(ctx, { companyId: acme.id, hours: 1, startsOn: '2026-11-01' });
    const fresh = addHourBlock(ctx, { companyId: acme.id, hours: 2, startsOn: '2026-12-01' });
    const e = logTime(ctx, kim.id, { companyId: acme.id, minutes: 90 });
    expect(e.prepaidMinutes).toBe(90);
    logTime(ctx, kim.id, { companyId: acme.id, minutes: 30, billable: false });
    const [b] = hourBalances(ctx);
    expect(b).toMatchObject({
      boughtMinutes: 180,
      usedMinutes: 90,
      leftMinutes: 90,
      unbilledMinutes: 0,
    });
    expect(b?.blocks.map((x) => [x.id, x.usedMinutes])).toEqual([
      [old.id, 60],
      [fresh.id, 30],
    ]);
    // Time before a block starts doesn't come out of it.
    const early = logTime(ctx, kim.id, { companyId: acme.id, minutes: 20, workDate: '2026-10-01' });
    expect(early.prepaidMinutes).toBe(0);
    // Deleting time gives the hours back.
    deleteTimeEntry(ctx, e.id, kim);
    expect(hourBalances(ctx, acme.id)[0]).toMatchObject({ leftMinutes: 180, unbilledMinutes: 20 });
  });

  it('records a low-balance alert once, and again only after new hours are added', () => {
    const { ctx, sam, kim, acme } = setup();
    addHourBlock(ctx, { companyId: acme.id, hours: 10 });
    logTime(ctx, kim.id, { companyId: acme.id, minutes: 500 });
    const lows = () => listNotifications(ctx, sam.id).items.filter((n) => n.type === 'hours.low');
    expect(lows()).toHaveLength(0);
    logTime(ctx, kim.id, { companyId: acme.id, minutes: 60 });
    expect(lows().map((n) => n.text)).toEqual(['Acme has 40m of prepaid hours left']);
    logTime(ctx, kim.id, { companyId: acme.id, minutes: 60 });
    expect(lows()).toHaveLength(1);
    addHourBlock(ctx, { companyId: acme.id, hours: 0.5 });
    expect(lows()).toHaveLength(2);
  });

  it('bills uncovered time once, on a draft invoice', () => {
    const { ctx, kim, sam, acme, ticket } = setup();
    expect(err(() => billTime(ctx, acme.id)).message).toContain('hourly rate');
    expect(saveHourlyRate(ctx, 90)).toEqual({ rateCents: 9000, currency: 'USD' });
    addHourBlock(ctx, { companyId: acme.id, hours: 1 });
    const a = logTime(ctx, kim.id, { ticketId: ticket.id, minutes: 90, note: 'Fixed it' });
    const b = logTime(ctx, kim.id, { companyId: acme.id, minutes: 20 });
    logTime(ctx, kim.id, { companyId: acme.id, minutes: 45, billable: false });
    expect(hourBalances(ctx, acme.id)[0]?.unbilledMinutes).toBe(50);
    const inv = billTime(ctx, acme.id);
    expect(inv).toMatchObject({ status: 'draft', companyId: acme.id, totalCents: 7500 });
    expect(inv.lines.map((l) => [l.unitPriceCents, l.description])).toEqual([
      [4500, 'Fixed it'],
      [3000, null],
    ]);
    expect(inv.lines[0]?.name).toContain('Printer broken (30m, 3 Dec 2026)');
    expect(
      listTimeEntries(ctx, { companyId: acme.id }).filter((e) => e.invoiceId === inv.id),
    ).toHaveLength(2);
    // Nothing is billed twice.
    expect(err(() => billTime(ctx, acme.id)).code).toBe('CONFLICT');
    expect(getInvoice(ctx, inv.id).totalCents).toBe(7500);
    // Billed time is locked, and keeps the prepaid hours it took.
    expect(err(() => updateTimeEntry(ctx, a.id, { minutes: 10 }, sam)).code).toBe('CONFLICT');
    expect(
      err(() => {
        deleteTimeEntry(ctx, b.id, sam);
      }).code,
    ).toBe('CONFLICT');
    expect(hourBalances(ctx, acme.id)[0]).toMatchObject({ leftMinutes: 0, unbilledMinutes: 0 });
    // Deleting the draft makes the time unbilled again.
    deleteInvoice(ctx, inv.id);
    expect(hourBalances(ctx, acme.id)[0]?.unbilledMinutes).toBe(50);
    expect(billTime(ctx, acme.id).totalCents).toBe(7500);
    expect(getHourlyRate(ctx).rateCents).toBe(9000);
  });

  it('lets only the person who logged it, or an admin, change time', () => {
    const { ctx, sam, kim, acme } = setup();
    const asSam: Ctx = { ...ctx, actor: actorFor(sam) };
    const lee = createUser(asSam, {
      email: 'lee@bloom.example',
      name: 'Lee',
      role: 'staff',
      password: PW,
    });
    const e = logTime(ctx, kim.id, { companyId: acme.id, minutes: 30 });
    expect(err(() => updateTimeEntry(ctx, e.id, { minutes: 40 }, lee)).code).toBe('FORBIDDEN');
    expect(updateTimeEntry(ctx, e.id, { minutes: 40, note: 'Call' }, kim)).toMatchObject({
      minutes: 40,
      note: 'Call',
    });
    expect(updateTimeEntry(ctx, e.id, { billable: false }, sam).billable).toBe(false);
    expect(
      err(() => {
        deleteTimeEntry(ctx, e.id, lee);
      }).code,
    ).toBe('FORBIDDEN');
  });

  it('moves time and prepaid hours on company merge, and erases notes with the person', () => {
    const { ctx, kim, acme, ann, ticket } = setup();
    const dup = createCompany(ctx, { name: 'Acme Ltd' });
    addHourBlock(ctx, { companyId: dup.id, hours: 2 });
    logTime(ctx, kim.id, { companyId: dup.id, minutes: 30 });
    logTime(ctx, kim.id, { ticketId: ticket.id, minutes: 10, note: 'Ann said hi' });
    mergeCompanies(ctx, acme.id, dup.id);
    expect(hourBalances(ctx).map((b) => b.companyName)).toEqual(['Acme']);
    expect(listTimeEntries(ctx, { companyId: acme.id })).toHaveLength(2);
    eraseContact(ctx, ann.id, 'ann@acme.example');
    expect(listTimeEntries(ctx, { ticketId: ticket.id })[0]?.note).toBeNull();
  });
});
