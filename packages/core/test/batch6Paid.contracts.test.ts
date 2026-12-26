import { describe, expect, it } from 'vitest';
import {
  contractIncome,
  contractPauses,
  createContact,
  createContract,
  createFirstOwner,
  createRecurringInvoice,
  createTicket,
  deleteContract,
  endContractPause,
  getContract,
  logTime,
  pauseContract,
  saveSettings,
  tellContractPause,
  ticketCoverage,
  updateContract,
  type OutgoingEmail,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

const DAY = 86_400_000;
function setup() {
  const ctx = makeCtx(); // Thursday 3 December 2026
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High Street',
    defaultCurrency: 'EUR',
  });
  const sam = createFirstOwner(ctx, {
    email: 'sam@bloom.example',
    name: 'Sam',
    password: 'correct horse battery',
  });
  const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
  return { ctx, sam, ann };
}
const hours = { unit: 'hours' as const, included: 5 };

describe('pausing a contract', () => {
  it('counts nothing on paused days and moves the end only when asked', () => {
    const { ctx, ann } = setup();
    const c = createContract(ctx, { name: 'Care', contactId: ann.id, startsOn: '2026-11-01', endsOn: '2026-12-31', unit: 'tickets', included: 3 }); // prettier-ignore
    const t = createTicket(ctx, { subject: 'Help', contactId: ann.id });
    expect(getContract(ctx, c.id).current?.used).toBe(1);
    const p = pauseContract(ctx, c.id, { from: '2026-12-01', until: '2026-12-10', moveEnd: true });
    expect(p.movedEnd).toBe(10);
    expect(getContract(ctx, c.id)).toMatchObject({ status: 'paused', current: null, endsOn: '2027-01-10' }); // prettier-ignore
    expect(ticketCoverage(ctx, t).state).not.toBe('covered');
    // Ended today, so two of the ten days were paused.
    endContractPause(ctx, p.id);
    expect(getContract(ctx, c.id)).toMatchObject({ status: 'running', endsOn: '2027-01-02' });
    expect(contractPauses(ctx, c.id)[0]).toMatchObject({ until: '2026-12-02', movedEnd: 2 });
    expect(() => {
      endContractPause(ctx, p.id);
    }).toThrow('over already');
    // One that has not begun goes away altogether.
    const later = pauseContract(ctx, c.id, { from: '2026-12-20', until: '2026-12-21', moveEnd: true }); // prettier-ignore
    endContractPause(ctx, later.id);
    expect(getContract(ctx, c.id).endsOn).toBe('2027-01-02');
    expect(contractPauses(ctx, c.id)).toHaveLength(1);
  });

  it('gives time on paused days back to be billed', () => {
    const { ctx, sam, ann } = setup();
    const c = createContract(ctx, { name: 'Care', contactId: ann.id, startsOn: '2026-12-01', ...hours }); // prettier-ignore
    const t = createTicket(ctx, { subject: 'Help', contactId: ann.id });
    logTime(ctx, sam.id, { ticketId: t.id, minutes: 60 });
    expect(getContract(ctx, c.id).current?.used).toBe(60);
    const p = pauseContract(ctx, c.id, { from: '2026-12-03', until: '2026-12-03', moveEnd: true });
    expect(p.movedEnd).toBe(0);
    ctx.advance(DAY);
    expect(getContract(ctx, c.id).current?.used).toBe(0);
  });

  it('refuses days that make no sense', () => {
    const { ctx, ann } = setup();
    const c = createContract(ctx, { name: 'Care', contactId: ann.id, startsOn: '2026-12-01', endsOn: '2026-12-31', ...hours }); // prettier-ignore
    const pause =
      (from: string, until: string, moveEnd = false) =>
      () =>
        pauseContract(ctx, c.id, { from, until, moveEnd });
    expect(pause('2026-12-09', '2026-12-08')).toThrow('ends before it starts');
    expect(pause('2026-11-09', '2026-12-08')).toThrow('while the contract runs');
    expect(pause('2027-01-09', '2027-01-10')).toThrow('while the contract runs');
    expect(pause('2026-12-30', '2027-01-10')).toThrow('Move its end too');
    pause('2026-12-10', '2026-12-12')();
    expect(pause('2026-12-12', '2026-12-13')).toThrow('already paused');
    expect(() => {
      endContractPause(ctx, 'x');
    }).toThrow('not found');
  });

  it('tells the customer once', async () => {
    const { ctx, ann } = setup();
    const c = createContract(ctx, { name: 'Care', contactId: ann.id, startsOn: '2026-12-01', endsOn: '2026-12-31', ...hours }); // prettier-ignore
    const p = pauseContract(ctx, c.id, { from: '2026-12-10', until: '2026-12-12', moveEnd: true });
    const sent: OutgoingEmail[] = [];
    const mail = {
      send: (m: OutgoingEmail) => {
        sent.push(m);
        return Promise.resolve({ providerMessageId: 'p' });
      },
    };
    await tellContractPause(ctx, mail, p.id);
    expect(sent[0]?.text).toContain('3 days later');
    await expect(tellContractPause(ctx, mail, p.id)).rejects.toThrow('told already');
    expect(sent).toHaveLength(1);
  });
});

describe('what contracts bring in', () => {
  it('tells new, renewed, paused and lost apart, and counts shared money once', () => {
    const { ctx, ann } = setup();
    const bob = createContact(ctx, { email: 'bob@mail.example' });
    const made = (name: string, startsOn: string, endsOn: string | null, more = {}) =>
      createContract(ctx, { name, contactId: ann.id, startsOn, endsOn, ...hours, monthly: 100, ...more }); // prettier-ignore
    made('Old', '2025-12-01', '2026-10-31');
    made('Next', '2026-11-01', null);
    made('Gone', '2026-01-01', '2026-11-15', { contactId: bob.id, monthly: 30 });
    made('Pounds', '2026-12-02', null, { monthly: 7, monthlyCurrency: 'GBP' });
    const none = made('No value', '2026-12-02', null, { monthly: null });
    const r = contractIncome(ctx, 3);
    expect(r.noValue).toBe(1);
    const row = (month: string, currency = 'EUR') =>
      r.rows.find((x) => x.month === month && x.currency === currency);
    expect(r.rows).toHaveLength(6);
    expect(row('2026-10')?.running).toEqual({ count: 2, cents: 13000 });
    expect(row('2026-11')).toMatchObject({
      signed: { count: 0 }, renewed: { count: 1, cents: 10000 }, lost: { count: 1, cents: 3000 }, running: { count: 1, cents: 10000 },
    }); // prettier-ignore
    expect(row('2026-12', 'GBP')).toMatchObject({ signed: { count: 1, cents: 700 } });

    // Two contracts paid with one repeat invoice bring in its money once.
    const repeat = createRecurringInvoice(ctx, {
      name: 'Plan', contactId: ann.id, currency: 'EUR', unit: 'month', every: 1, startDate: '2026-12-10',
      lines: [{ name: 'Care', quantity: 1, unitPrice: 50 }],
    }); // prettier-ignore
    updateContract(ctx, none.id, { recurringInvoiceId: repeat.id });
    made('Shared', '2026-12-02', '2026-12-20', { recurringInvoiceId: repeat.id });
    const now = () => contractIncome(ctx, 1).rows.find((x) => x.currency === 'EUR');
    expect(now()?.running).toEqual({ count: 3, cents: 15000 });
    // A later end is a renewal; a pause that moves the end is not.
    const shared = made('Longer', '2026-02-01', '2026-12-31', { contactId: bob.id });
    pauseContract(ctx, shared.id, { from: '2026-12-01', until: '2026-12-05', moveEnd: true });
    expect(now()).toMatchObject({ renewed: { count: 0 }, paused: { count: 1, cents: 10000 }, running: { count: 3 } }); // prettier-ignore
    updateContract(ctx, shared.id, { endsOn: '2027-12-31', monthly: 120 });
    expect(now()?.renewed).toEqual({ count: 1, cents: 12000 });
    deleteContract(ctx, shared.id);
    expect(now()?.paused.count).toBe(0);
  });
});
