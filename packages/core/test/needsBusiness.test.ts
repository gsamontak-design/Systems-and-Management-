import { describe, expect, it } from 'vitest';
import {
  addDayOff,
  blockTime,
  NOTIFY_TYPES,
  recordEvent,
  actorFor,
  addDayOff,
  addShift,
  askClockChange,
  askShiftChange,
  blockTime,
  bookSlot,
  availableSlots,
  cashFlow,
  checkOverdueInvoices,
  clockChangesAsked,
  clockedIn,
  copyLastWeek,
  createBill,
  createBookingPage,
  createContact,
  createDeal,
  createExpense,
  createFieldJob,
  createInvoice,
  createProduct,
  createPurchaseOrder,
  createQuote,
  createRecurringInvoice,
  createSupplier,
  createTicket,
  createUser,
  decideClockChange,
  decideQuote,
  decideShiftRequest,
  finishFieldJob,
  firstAnswers,
  getBooking,
  getFieldJob,
  invoiceFromJob,
  issueInvoice,
  jobProfit,
  jobProfits,
  listBills,
  listClock,
  listDaysOff,
  listExpenses,
  listNotifications,
  listShiftRequests,
  listShifts,
  logTime,
  moveOnWeek,
  payBill,
  payroll,
  payrollCsv,
  placePurchaseOrder,
  punch,
  quoteReport,
  receiveChatMessage,
  recordPayment,
  remindClockOut,
  replyToChat,
  replyToTicket,
  saveCashFlow,
  saveMail,
  saveOvertimeRule,
  saveSettings,
  sendQuote,
  setHourCost,
  setJobLines,
  setWaitingAlert,
  teamWeek,
  updateBill,
  updateProduct,
  warnWhoWaits,
  whoWaits,
  worksOn,
  type Ctx,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

/** Monday 7 December 2026, 09:00. */
function setup() {
  let now = new Date('2026-12-07T09:00:00Z');
  const base = makeCtx();
  const ctx: Ctx = { ...base, now: () => now };
  const boss = createUser(ctx, {
    email: 'sam@x.com',
    name: 'Sam',
    role: 'owner',
    password: 'correct horse battery',
  });
  const kim = createUser(ctx, {
    email: 'kim@x.com',
    name: 'Kim',
    role: 'staff',
    password: 'correct horse battery',
  });
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High St',
    defaultCurrency: 'GBP',
    timezone: 'UTC',
  });
  return {
    ctx,
    boss,
    kim,
    asKim: { ...ctx, actor: actorFor(kim) } as Ctx,
    at: (iso: string) => {
      now = new Date(iso);
    },
    pass: (minutes: number) => {
      now = new Date(now.getTime() + minutes * 60_000);
    },
  };
}

describe('who still waits (need 17)', () => {
  it('lists one from each channel, the longest first, and empties as each is answered', () => {
    const { ctx, pass, boss } = setup();
    const ann = createContact(ctx, { firstName: 'Ann', email: 'ann@x.com' });
    saveMail(
      ctx,
      { messageId: '<1@x>', refs: [], from: 'ann@x.com', to: ['hi@bloom.example'], cc: [], subject: 'Hi', text: 'Open today?', at: ctx.now() }, // prettier-ignore
      { sent: false, fresh: true, mailboxId: 'main' },
    );
    pass(10);
    receiveChatMessage(ctx, { chat: 'c1', text: 'Hello?', name: 'Tia', key: 'k1' });
    pass(10);
    const t = createTicket(ctx, { subject: 'Broken', contactId: ann.id });
    pass(10);
    expect(whoWaits(ctx).map((w) => [w.channel, w.name, w.waitedMinutes])).toEqual([
      ['email', 'Ann', 30],
      ['chat', 'Tia', 20],
      ['ticket', 'Ann', 10],
    ]);
    expect(warnWhoWaits(ctx)).toBe(0);
    setWaitingAlert(ctx, 15);
    expect(warnWhoWaits(ctx)).toBe(2);
    expect(warnWhoWaits(ctx)).toBe(0);
    expect(listNotifications(ctx, boss.id).items.map((n) => n.text)).toContain(
      'Tia has waited 20m for an answer',
    );
    replyToChat(ctx, 'c1', 'Yes');
    replyToTicket(ctx, t.id, { body: 'On it' });
    expect(whoWaits(ctx).map((w) => w.channel)).toEqual(['email']);
    expect(firstAnswers(ctx).channels).toEqual([
      { channel: 'chat', answered: 1, averageMinutes: 20 },
      { channel: 'ticket', answered: 1, averageMinutes: 10 },
    ]);
    // Writing again after an answer starts a new wait.
    pass(5);
    receiveChatMessage(ctx, { chat: 'c1', text: 'And tomorrow?', name: 'Tia', key: 'k2' });
    expect(whoWaits(ctx).map((w) => [w.channel, w.waitedMinutes])).toContainEqual(['chat', 0]);
  });
});

describe('bills and cash flow (needs 49 and 63)', () => {
  it('pays a repeating bill once, writes the expense down and makes the next', () => {
    const { ctx } = setup();
    const s = createSupplier(ctx, { name: 'Landlord' });
    const rent = createBill(ctx, {
      supplierId: s.id,
      amount: 800,
      dueOn: '2026-12-31',
      repeats: 'month',
      category: 'Rent',
    });
    expect(rent.payee).toBe('Landlord');
    expect(updateBill(ctx, rent.id, { amount: 850 }).amountCents).toBe(85_000);
    const { bill, next } = payBill(ctx, rent.id, '2026-12-30');
    expect(bill.paidOn).toBe('2026-12-30');
    expect(next).toMatchObject({ dueOn: '2027-01-31', amountCents: 85_000, repeats: 'month' });
    expect(listExpenses(ctx, {})).toMatchObject([{ amountCents: 85_000, category: 'Rent' }]);
    expect(() => payBill(ctx, rent.id)).toThrow('paid already');
    expect(listBills(ctx)).toHaveLength(1);
    expect(() => createBill(ctx, { amount: 5, dueOn: '2026-12-31' })).toThrow('who gets');
  });

  it('adds up 13 weeks and says what would lift the lowest', () => {
    const { ctx, at } = setup();
    const ann = createContact(ctx, { firstName: 'Ann' });
    const invoice = (amount: number, dueDays: number) =>
      issueInvoice(
        ctx,
        createInvoice(ctx, {
          contactId: ann.id,
          dueDays,
          lines: [{ name: 'Work', unitPrice: amount, quantity: 1 }],
        }).id,
      );
    // Ann pays ten days late.
    at('2026-11-01T09:00:00Z');
    const old = invoice(100, 0);
    at('2026-11-11T09:00:00Z');
    recordPayment(ctx, old.id, { amount: 100, method: 'cash' });
    at('2026-12-07T09:00:00Z');
    invoice(500, 7);
    createRecurringInvoice(ctx, {
      name: 'Care plan',
      contactId: ann.id,
      lines: [{ name: 'Care', unitPrice: 50, quantity: 1 }],
      unit: 'month',
      every: 1,
      startDate: '2027-01-01',
      dueDays: 0,
    });
    createBill(ctx, { payee: 'Van', amount: 300, dueOn: '2026-12-10', repeats: 'month' });
    const s = createSupplier(ctx, { name: 'Pipes Ltd' });
    placePurchaseOrder(
      ctx,
      createPurchaseOrder(ctx, {
        supplierId: s.id,
        expectedOn: '2026-12-15',
        lines: [{ name: 'Pipe', quantity: 1, unitCost: 100 }],
      }).id,
    );
    const f = saveCashFlow(ctx, { balance: 200, limit: 0 });
    expect(f.usualLateDays).toBe(10);
    expect(f.weeks).toHaveLength(13);
    // 200 less the van; then the pipes; then Ann, ten days after the 14th.
    expect(f.weeks.slice(0, 3).map((w) => w.balanceCents)).toEqual([-10_000, -20_000, 30_000]);
    expect(f.lowest).toEqual({ from: '2026-12-14', balanceCents: -20_000 });
    expect(f.belowLimit).toBe(true);
    expect(f.wouldHelp).toMatchObject([{ cents: 50_000 }]);
    // Three vans, two care payments (paid ten days late) by the first of March.
    expect(f.weeks.at(-1)?.balanceCents).toBe(20_000 - 30_000 * 3 - 10_000 + 50_000 + 5000 * 2);
    checkOverdueInvoices(ctx);
    expect(cashFlow(ctx).setup?.on).toBe('2026-12-07');
  });
});

describe('profit of a job (need 58) and quotes (need 65)', () => {
  it('takes hours, parts and expenses off what a visit and a deal bring in', () => {
    const { ctx, kim } = setup();
    const ann = createContact(ctx, { firstName: 'Ann' });
    const valve = createProduct(ctx, { name: 'Valve', unitPrice: 30 });
    updateProduct(ctx, valve.id, { cost: 12 });
    const j = createFieldJob(ctx, {
      title: 'Fix',
      day: '2026-12-07',
      minutes: 120,
      contactId: ann.id,
      userId: kim.id,
    });
    setJobLines(ctx, j.id, [
      { productId: valve.id, quantity: 2 },
      { name: 'Time', unitPrice: 40, quantity: 1 },
    ]);
    createExpense(ctx, { amount: 5, category: 'Parking', jobId: j.id });
    finishFieldJob(ctx, j.id, { workDone: 'Done', signedName: null });
    expect(jobProfit(ctx, 'visit', j.id)).toMatchObject({
      plannedCents: 10_000,
      timeMinutes: 120,
      timeCents: 0,
      missing: ['Kim'],
    });
    setHourCost(ctx, kim.id, 20);
    const p = { timeCents: 4000, partsCents: 2400, expensesCents: 500, profitCents: 3100 };
    expect(jobProfit(ctx, 'visit', j.id)).toMatchObject({ ...p, overPlan: false, missing: [] });
    invoiceFromJob(ctx, j.id);
    expect(jobProfit(ctx, 'visit', j.id)).toMatchObject({ ...p, invoicedCents: 10_000 });
    expect(jobProfits(ctx, 'visit')).toHaveLength(1);

    const d = createDeal(ctx, { name: 'Kitchen', amount: 50, contactId: ann.id });
    logTime(ctx, kim.id, { dealId: d.id, minutes: 180 });
    expect(jobProfit(ctx, 'deal', d.id)).toMatchObject({
      plannedCents: 5000,
      costCents: 6000,
      profitCents: -1000,
      overPlan: true,
    });
    expect(() => jobProfit(ctx, 'visit', 'nope')).toThrow('not found');
  });

  it('counts quotes sent, won and lost, and lists who still thinks', async () => {
    const { ctx, kim } = setup();
    const ann = createContact(ctx, { firstName: 'Ann', email: 'ann@x.com', ownerId: kim.id });
    const quote = async (title: string, price: number) => {
      const q = createQuote(ctx, {
        title,
        contactId: ann.id,
        lines: [{ name: title, unitPrice: price, quantity: 1 }],
      });
      await sendQuote(
        ctx,
        { send: () => Promise.resolve({ providerMessageId: 'p' }), verify: () => Promise.resolve(), close: () => undefined } as never, // prettier-ignore
        q.id,
      );
      return q.id;
    };
    decideQuote(ctx, await quote('Garden', 300), { decision: 'accepted', by: 'Ann' });
    decideQuote(ctx, await quote('Garden', 5000), { decision: 'declined', by: 'Ann' });
    await quote('Roof', 1000);
    const r = quoteReport(ctx);
    expect(r.counts).toMatchObject({ sent: 3, waiting: 1, won: 1, lost: 1 });
    expect(r.by.person).toEqual([{ name: 'Kim', won: 1, lost: 1, percent: 50 }]);
    expect(r.by.price).toHaveLength(2);
    expect(r.waiting).toMatchObject([{ title: 'Roof', name: 'Ann', days: 0, opened: false }]);
  });
});

describe('clock, shifts and payroll (needs 75 to 77)', () => {
  it('clocks in, rests and goes home; a forgotten time needs a yes', () => {
    const { ctx, kim, boss, asKim, pass } = setup();
    punch(asKim, kim.id, 'in');
    expect(() => punch(asKim, kim.id, 'in')).toThrow('already');
    pass(120);
    punch(asKim, kim.id, 'break');
    pass(30);
    expect(clockedIn(asKim, kim.id)).toMatchObject({ workedMinutes: 120 });
    punch(asKim, kim.id, 'back');
    pass(60);
    const e = punch(asKim, kim.id, 'out');
    expect(e).toMatchObject({ workedMinutes: 180, breakMinutes: 30 });
    expect(() => punch(asKim, kim.id, 'back')).toThrow('Clock in first');
    const asked = askClockChange(asKim, kim.id, {
      id: e.id,
      inAt: '2026-12-07T08:00:00Z',
      outAt: '2026-12-07T12:30:00Z',
      breakMinutes: 30,
      reason: 'Started earlier',
    });
    expect(asked.workedMinutes).toBe(180);
    expect(() => {
      decideClockChange(asKim, e.id, true);
    }).toThrow('Only an owner');
    expect(clockChangesAsked(ctx)).toHaveLength(1);
    decideClockChange(ctx, e.id, true);
    const day = { from: '2026-12-07', to: '2026-12-07' };
    expect(listClock(ctx, day)).toMatchObject([{ workedMinutes: 240, asked: null }]);
    expect(() => listClock(asKim, day)).toThrow();
    const never = askClockChange(asKim, kim.id, {
      inAt: '2026-12-06T08:00:00Z',
      outAt: '2026-12-06T09:00:00Z',
      reason: 'Forgot',
    });
    decideClockChange(ctx, never.id, false);
    expect(clockChangesAsked(ctx)).toEqual([]);
    punch(asKim, kim.id, 'in');
    pass(13 * 60);
    expect([remindClockOut(ctx), remindClockOut(ctx)]).toEqual([1, 0]);
    expect(listNotifications(ctx, kim.id).items[0]?.text).toContain('Forgot to clock out');
    expect(listNotifications(ctx, boss.id).items).toEqual([]);
  });

  it('makes the payroll file with overtime by the day and by the week', () => {
    const { ctx, kim, asKim } = setup();
    const work = (day: number, hours: number) => {
      const e = askClockChange(asKim, kim.id, {
        inAt: `2026-12-${String(day).padStart(2, '0')}T06:00:00Z`,
        outAt: `2026-12-${String(day).padStart(2, '0')}T${String(6 + hours).padStart(2, '0')}:00:00Z`,
        reason: 'x',
      });
      decideClockChange(ctx, e.id, true);
    };
    for (const [d, h] of [[7, 10], [8, 8], [9, 8], [10, 8], [11, 8]] as const) work(d, h); // prettier-ignore
    const of = (from: string) => payroll(ctx, from, '2026-12-13').find((p) => p.userId === kim.id);
    expect(of('2026-12-07')).toMatchObject({ regularMinutes: 42 * 60, overtimeMinutes: 0 });
    saveOvertimeRule(ctx, { perDay: 9, perWeek: 40 });
    // One hour over on Monday, one past forty on Friday.
    expect(of('2026-12-07')).toMatchObject({ regularMinutes: 40 * 60, overtimeMinutes: 120 });
    // From the middle of the week, the days before still count towards forty.
    expect(of('2026-12-11')).toMatchObject({ regularMinutes: 7 * 60, overtimeMinutes: 60 });
    const csv = payrollCsv(payroll(ctx, '2026-12-07', '2026-12-13'), '2026-12-07', '2026-12-13');
    expect(csv).toContain('Kim,kim@x.com,2026-12-07,2026-12-13,40.00,2.00,0.00,0.00,0.00');
    expect(() => payroll(asKim, '2026-12-07', '2026-12-13')).toThrow();
  });

  it('plans shifts, copies a week, swaps with a yes, and work follows them', () => {
    const { ctx, kim, boss, asKim } = setup();
    const s = addShift(ctx, { userId: kim.id, day: '2026-12-08', start: '10:00', end: '14:00' });
    expect(() =>
      addShift(ctx, { userId: kim.id, day: '2026-12-08', start: '13:00', end: '15:00' }),
    ).toThrow('already');
    expect(() =>
      addShift(asKim, { userId: kim.id, day: '2026-12-09', start: '13:00', end: '15:00' }),
    ).toThrow('Only an owner');
    expect(worksOn(ctx, kim.id, '2026-12-08', { from: 600, until: 660 })).toBe(true);
    expect(worksOn(ctx, kim.id, '2026-12-08', { from: 540, until: 600 })).toBe(false);
    expect(worksOn(ctx, kim.id, '2026-12-09')).toBe(false);
    // A week without shifts goes by the usual hours.
    expect(worksOn(ctx, kim.id, '2026-12-16')).toBe(true);
    expect(copyLastWeek(ctx, '2026-12-16')).toMatchObject([{ day: '2026-12-15' }]);
    expect(copyLastWeek(ctx, '2026-12-16')).toHaveLength(1);
    askShiftChange(asKim, kim.id, { kind: 'give', shiftId: s.id, toUserId: boss.id });
    askShiftChange(asKim, kim.id, { kind: 'off', from: '2026-12-14', until: '2026-12-15' });
    expect(() => {
      askShiftChange(ctx, boss.id, { kind: 'give', shiftId: s.id, toUserId: kim.id });
    }).toThrow('somebody else');
    for (const r of listShiftRequests(ctx)) decideShiftRequest(ctx, r.id, true);
    expect(listShifts(ctx, '2026-12-08')).toMatchObject([{ userId: boss.id }]);
    expect(listShifts(ctx, '2026-12-15')).toEqual([]);
    expect(listDaysOff(ctx, kim.id)).toHaveLength(1);
    expect(listNotifications(ctx, kim.id).items.map((n) => n.text)).toContain(
      'Yes to giving your shift to Sam',
    );
  });
});

describe('the week of the team (need 48)', () => {
  it('shows everything together, warns about clashes, and moves things to someone else', () => {
    const { ctx, kim, boss } = setup();
    const p = createBookingPage(ctx, { title: 'Talk', durationMinutes: 60, noticeMinutes: 0 });
    const [slot] = availableSlots(ctx, p.id);
    if (slot === undefined) throw new Error('no time');
    const b = bookSlot(ctx, { page: p.id, start: slot.start, name: 'Ann', email: 'a@x.com' });
    const j = createFieldJob(ctx, { title: 'Fix', day: '2026-12-08', atTime: '10:00', userId: boss.id }); // prettier-ignore
    moveOnWeek(ctx, { kind: 'visit', id: j.id, userId: kim.id, day: '2026-12-09', from: 660 });
    expect(getFieldJob(ctx, j.id)).toMatchObject({ userId: kim.id, day: '2026-12-09', atTime: '11:00' }); // prettier-ignore
    expect(listNotifications(ctx, kim.id).items[0]?.text).toBe(
      '“Fix” is yours on 9 Dec 2026 at 11:00',
    );
    expect(listNotifications(ctx, boss.id).items[0]?.text).toBe('“Fix” went to Kim');
    moveOnWeek(ctx, { kind: 'booking', id: b.id, userId: kim.id, day: '2026-12-09', from: 690 });
    expect(getBooking(ctx, b.id)).toMatchObject({ hostId: kim.id, startsAt: '2026-12-09T11:30:00.000Z' }); // prettier-ignore
    const w = teamWeek(ctx, '2026-12-07');
    expect(w.items.map((i) => [i.kind, i.day, i.from, i.clash])).toEqual([
      ['visit', '2026-12-09', 660, true],
      ['booking', '2026-12-09', 690, true],
    ]);
  });

  it('shows blocked times over several days, days off and shifts, and what they clash with', () => {
    const { ctx, kim, boss } = setup();
    const j = createFieldJob(ctx, { title: 'Fix', day: '2026-12-08', atTime: '10:00', userId: kim.id }); // prettier-ignore
    const any = createFieldJob(ctx, { title: 'Any time', day: '2026-12-10', userId: boss.id });
    // The whole business is shut from Tuesday 9:00 to Thursday 0:00; the boss is off on Thursday.
    blockTime(ctx, { userId: null, start: '2026-12-08T09:00:00Z', end: '2026-12-10T00:00:00Z' });
    addDayOff(ctx, boss.id, { from: '2026-12-10', until: '2026-12-10' });
    addShift(ctx, { userId: kim.id, day: '2026-12-08', start: '09:00', end: '17:00' });
    const seen = (day: string) =>
      teamWeek(ctx, '2026-12-07')
        .items.filter((i) => i.day === day)
        .map((i) => [i.kind, i.userId, i.from, i.until, i.title, i.clash]);
    expect(seen('2026-12-08')).toEqual([
      ['visit', kim.id, 600, 660, 'Fix', true],
      ['blocked', null, 540, 1440, 'Blocked', false],
      ['shift', kim.id, 540, 1020, 'Shift', false],
    ]);
    expect(seen('2026-12-09')).toEqual([['blocked', null, 0, 1440, 'Blocked', false]]);
    expect(seen('2026-12-10')).toEqual([
      ['visit', boss.id, null, null, 'Any time', true],
      ['off', boss.id, null, null, 'Day off', false],
    ]);
    // Moved to nobody yet, at the same time: the one who had it hears so.
    moveOnWeek(ctx, { kind: 'visit', id: j.id, userId: null, day: '2026-12-11' });
    expect(getFieldJob(ctx, j.id)).toMatchObject({ userId: null, atTime: '10:00' });
    expect(listNotifications(ctx, kim.id).items[0]?.text).toBe('“Fix” went to nobody yet');
    expect(teamWeek(ctx, '2026-12-11', 1).items).toMatchObject([{ id: j.id, clash: false }]);
    expect(getFieldJob(ctx, any.id).atTime).toBeNull();
  });
});

it('puts shifts, days off and blocked times beside the visits, and sees who can’t be there', () => {
  const { ctx, kim } = setup();
  const visit = (day: string, atTime: string | null) =>
    createFieldJob(ctx, { title: day, day, atTime, userId: kim.id });
  visit('2026-12-08', null);
  visit('2026-12-10', '01:00');
  visit('2026-12-11', '01:00');
  createFieldJob(ctx, { title: 'Nobody', day: '2026-12-08' });
  // Only noted afterwards: SAM refuses a visit on a day someone is away.
  addShift(ctx, { userId: kim.id, day: '2026-12-07', start: '10:00', end: '14:00' });
  addDayOff(ctx, kim.id, { from: '2026-12-08', until: '2026-12-08' });
  blockTime(ctx, { userId: null, start: '2026-12-09T22:00:00.000Z', end: '2026-12-10T02:00:00.000Z', note: null }); // prettier-ignore
  const all = teamWeek(ctx, '2026-12-07').items;
  const of = (kind: string) =>
    all.filter((i) => i.kind === kind).map((i) => [i.day, i.from, i.until, i.clash]);
  expect(of('off')).toEqual([['2026-12-08', null, null, false]]);
  expect(of('shift')).toEqual([['2026-12-07', 600, 840, false]]);
  // A blocked time over midnight is on both days.
  expect(of('blocked')).toEqual([
    ['2026-12-09', 1320, 1440, false],
    ['2026-12-10', 0, 120, false],
  ]);
  expect(
    Object.fromEntries(all.filter((i) => i.kind === 'visit').map((i) => [i.title, i.clash])),
  ).toEqual({
    '2026-12-08': true,
    Nobody: false,
    '2026-12-10': true,
    '2026-12-11': false,
  });
});

it('has a readable sentence for every kind of notification, also when details are missing', () => {
  const { ctx, boss } = setup();
  const ann = createContact(ctx, { firstName: 'Ann' });
  const said = (contactId: string | null, properties: Record<string, unknown>) => {
    for (const type of NOTIFY_TYPES) {
      recordEvent(ctx, { type, source: 'system', properties, ...(contactId === null ? { anonymousId: 'x' } : { contactId }) }); // prettier-ignore
    }
    return listNotifications(ctx, boss.id, 200).items.map((i) => i.text);
  };
  const bare = said(null, { userIds: [boss.id], requestedBy: boss.id });
  const words = 'message formName by form number title label reason note name stage companyName for renewsOn endsOn company says step deal subject before now reference day value usual preview'; // prettier-ignore
  const full = said(ann.id, {
    ...Object.fromEntries(words.split(' ').map((k) => [k, `the ${k}`])),
    ...{ userIds: [boss.id], requestedBy: boss.id, userId: boss.id, decision: 'approved' },
    ...{ days: 3, leftMinutes: 60, left: 1, onHand: 2, minutes: 90, done: true, kind: 'page' },
    ...{ dueAt: '2026-12-08T09:00:00.000Z', direction: 'down' },
  });
  expect(bare).toHaveLength(NOTIFY_TYPES.length);
  expect(full.length).toBeGreaterThan(NOTIFY_TYPES.length);
  for (const t of [...bare, ...full]) expect(t).not.toMatch(/undefined|null|NaN|\[object|^\s*$/);
});
