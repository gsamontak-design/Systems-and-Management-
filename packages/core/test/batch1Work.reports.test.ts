import { describe, expect, it } from 'vitest';
import {
  activityGoals,
  addReportSchedule,
  compileFilter,
  competitorNames,
  competitorReport,
  createCompany,
  createContact,
  createCreditNote,
  createDeal,
  createInvoice,
  createPipeline,
  createTask,
  createTicket,
  customerValue,
  dealsWithoutNextStep,
  defineCustomField,
  deleteActivityGoal,
  deleteReportSchedule,
  getContact,
  issueInvoice,
  leaderboard,
  listDeals,
  listReportSchedules,
  logActivity,
  moveDeal,
  parseCsv,
  recordHistory,
  recordPayment,
  reportCsv,
  reportPdf,
  reportTable,
  runReport,
  saveActivityGoal,
  saveReport,
  saveSettings,
  sendDueReports,
  updateContact,
  updateDeal,
  updateTicket,
  type Ctx,
  type EmailTransport,
  type OutgoingEmail,
} from '../src/index.js';
import { parseFormula } from '../src/crm/formula.js';
import { bookSlot, createBookingPage } from '../src/service/booking.js';
import { actorFor, createFirstOwner, createUser, setUserDisabled } from '../src/team/users.js';
import { makeCtx, type TestCtx } from './helpers.js';
import { withoutMac } from './batch3Signing.helpers.js';

const PW = 'correct horse battery';
const DAY = 86_400_000;
const BUSINESS = {
  businessName: 'Bloom',
  fromName: 'Bloom',
  fromEmail: 'hello@bloom.example',
  postalAddress: '1 Market St',
};

function sales(ctx: Ctx) {
  const p = createPipeline(ctx, {
    name: 'Sales',
    stages: [
      { name: 'New', outcome: 'open', probability: 0.5 },
      { name: 'Won', outcome: 'won', probability: 1 },
      { name: 'Lost', outcome: 'lost', probability: 0 },
    ],
  });
  const [open, won, lost] = p.stages.map((s) => s.id) as [string, string, string];
  return { open, won, lost };
}

/** Contacts whose filter matches, by email. */
function matching(ctx: Ctx, filter: unknown): string[] {
  const { sql, params } = compileFilter(ctx, filter);
  return ctx.db
    .prepare(`SELECT c.email FROM contacts c WHERE ${sql} ORDER BY c.email`)
    .pluck()
    .all(...params) as string[];
}

describe('list filters', () => {
  it('understands this quarter, next month and so on, where the business is', () => {
    const ctx = makeCtx(); // 3 December 2026
    saveSettings(ctx, { ...BUSINESS, timezone: 'America/New_York' });
    defineCustomField(ctx, { objectType: 'contact', key: 'renews', label: 'Renews', type: 'date' });
    for (const [email, renews] of [
      ['dec@x.example', '2026-12-31'],
      ['jan@x.example', '2027-01-31'],
      ['feb@x.example', '2027-02-01'],
    ] as const) {
      createContact(ctx, { email, custom: { renews } });
    }
    const renews = (value: unknown) =>
      matching(ctx, { field: 'custom.renews', op: 'in_period', value });
    expect(renews('next_month')).toEqual(['jan@x.example']);
    expect(renews('this_quarter')).toEqual(['dec@x.example']);
    expect(renews('next_quarter')).toEqual(['feb@x.example', 'jan@x.example']);
    expect(() => renews('someday')).toThrow('a period');
    const added = (value: string) => matching(ctx, { field: 'createdAt', op: 'in_period', value });
    expect(added('this_month')).toHaveLength(3);
    expect(added('last_month')).toEqual([]);
  });

  it('compares two fields', () => {
    const ctx = makeCtx();
    const define = (key: string, type: 'number' | 'date' | 'text') =>
      defineCustomField(ctx, { objectType: 'contact', key, label: key, type });
    define('used', 'number');
    define('bought', 'number');
    define('ends', 'date');
    define('city', 'text');
    createContact(ctx, {
      email: 'over@x.example',
      custom: { used: 5, bought: 3, ends: '2026-12-02', city: 'Over' },
      firstName: 'over',
    });
    createContact(ctx, {
      email: 'under@x.example',
      custom: { used: 1, bought: 3, ends: '2026-12-09' },
      firstName: 'Una',
    });
    createContact(ctx, { email: 'none@x.example', custom: { used: 9 } });
    const test = (field: string, op: string, otherField: string) =>
      matching(ctx, { field, op, otherField });
    expect(test('custom.used', 'gt', 'custom.bought')).toEqual(['over@x.example']);
    expect(test('custom.used', 'neq', 'custom.bought')).toHaveLength(2);
    expect(test('custom.ends', 'before', 'createdAt')).toEqual(['over@x.example']);
    expect(test('firstName', 'eq', 'custom.city')).toEqual(['over@x.example']);
    expect(() => test('custom.used', 'gt', 'custom.ends')).toThrow("can't be compared");
    expect(() => test('firstName', 'contains', 'lastName')).toThrow("can't be compared");
    expect(() => test('custom.used', 'gt', 'nope')).toThrow('unknown field');
    expect(() =>
      matching(ctx, { field: 'custom.used', op: 'gt', value: 1, otherField: 'custom.bought' }),
    ).toThrow('not both');
  });
});

describe('date sums in calculated fields', () => {
  it('counts days, or only working days, between two date fields', () => {
    const ctx = makeCtx();
    const define = (key: string, type: 'date' | 'number', formula?: string) =>
      defineCustomField(ctx, {
        objectType: 'contact',
        key,
        label: key,
        type,
        ...(formula === undefined ? {} : { formula }),
      });
    define('start', 'date');
    define('finish', 'date');
    define('n', 'number');
    define('all_days', 'number', 'days({start}, {finish})');
    define('work', 'number', 'workdays({start}, {finish}) * 8');
    const c = createContact(ctx, {
      email: 'a@x.example',
      custom: { start: '2026-12-04', finish: '2026-12-08' }, // Friday to Tuesday
    });
    expect(c.custom).toMatchObject({ all_days: 4, work: 16 });
    updateContact(ctx, c.id, { custom: { finish: null } });
    expect(getContact(ctx, c.id).custom).toEqual({ start: '2026-12-04' });
    expect(() => define('bad1', 'number', 'days({n}, {start})')).toThrow('not a date field');
    expect(() => define('bad2', 'number', '{start} + 1')).toThrow('not a number field');
    for (const f of ['days {start}', 'days({start})', 'days({start}, 5)', 'daysoff({start})']) {
      expect(() => parseFormula(f)).toThrow("formula doesn't work");
    }
  });
});

describe('deals', () => {
  it('lists open deals with nothing planned', () => {
    const ctx = makeCtx();
    saveSettings(ctx, BUSINESS);
    const s = sales(ctx);
    const ann = createContact(ctx, { email: 'ann@x.example' });
    const deal = (name: string, contactId?: string) =>
      createDeal(ctx, { name, stageId: s.open, ...(contactId === undefined ? {} : { contactId }) });
    deal('Forgotten');
    const planned = deal('Planned');
    const task = createTask(ctx, { title: 'Call', dealId: planned.id });
    deal('Meeting booked', ann.id);
    createDeal(ctx, { name: 'Done', stageId: s.won });
    const names = () => dealsWithoutNextStep(ctx).map((d) => d.name);
    expect(names()).toEqual(['Forgotten', 'Meeting booked']);
    const page = createBookingPage(ctx, { title: 'Call', durationMinutes: 30 });
    bookSlot(ctx, {
      page: page.id,
      start: '2026-12-04T10:00:00.000Z',
      name: 'Ann',
      email: 'ann@x.example',
    });
    expect(names()).toEqual(['Forgotten']);
    ctx.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(task.id);
    expect(names()).toEqual(['Forgotten', 'Planned']);
  });

  it('remembers the competitor, and reports who wins and why', () => {
    const ctx = makeCtx();
    const s = sales(ctx);
    const deal = (competitor: string | null, amount?: number) =>
      createDeal(ctx, {
        name: 'D',
        stageId: s.open,
        competitor,
        ...(amount === undefined ? {} : { amount }),
      });
    const a = deal('Acme', 100);
    moveDeal(ctx, a.id, s.lost, 'Price');
    moveDeal(ctx, deal('acme', 50).id, s.lost, 'Price');
    moveDeal(ctx, deal('Acme').id, s.lost, 'No reply');
    moveDeal(ctx, deal('Zed').id, s.won);
    deal('Still open');
    moveDeal(ctx, deal(null).id, s.lost, 'Price');
    const { rows } = competitorReport(ctx);
    expect(rows).toEqual([
      {
        competitor: 'Acme',
        won: 0,
        lost: 3,
        lostCents: { USD: 15_000 },
        reasons: [
          { reason: 'Price', count: 2 },
          { reason: 'No reply', count: 1 },
        ],
      },
      { competitor: 'Zed', won: 1, lost: 0, lostCents: {}, reasons: [] },
    ]);
    expect(competitorNames(ctx)).toEqual(['Acme', 'Still open', 'Zed']);
    expect(updateDeal(ctx, a.id, { competitor: 'Beta' }).competitor).toBe('Beta');
    expect(updateDeal(ctx, a.id, { competitor: '' }).competitor).toBeNull();
    expect(recordHistory(ctx, { type: 'deal', id: a.id }).items[0]).toMatchObject({
      label: 'Competitor',
      from: 'Beta',
      to: null,
    });
  });

  it('finds deals closing next quarter', () => {
    const ctx = makeCtx();
    const s = sales(ctx);
    createDeal(ctx, { name: 'Soon', stageId: s.open, closeDate: '2026-12-31' });
    createDeal(ctx, { name: 'Spring', stageId: s.open, closeDate: '2027-03-31' });
    const closing = (v: 'this_month' | 'next_quarter' | 'last_year') =>
      listDeals(ctx, { closing: v }).items.map((d) => d.name);
    expect(closing('this_month')).toEqual(['Soon']);
    expect(closing('next_quarter')).toEqual(['Spring']);
    expect(closing('last_year')).toEqual([]);
  });
});

describe('goals for things done, and the leaderboard', () => {
  it('counts calls, meetings that took place and tickets solved, per person and month', () => {
    const base = makeCtx();
    const sam = createFirstOwner(base, { email: 's@x.example', name: 'Sam', password: PW });
    const ctx = { ...base, actor: actorFor(sam) };
    const kim = createUser(ctx, { email: 'k@x.example', name: 'Kim', role: 'staff', password: PW });
    const asKim: Ctx = { ...ctx, actor: actorFor(kim) };
    ctx.advance(DAY);
    const c = createContact(ctx, { email: 'ann@x.example' });
    const log = (who: Ctx, kind: 'call' | 'meeting', outcome: string, at?: string) =>
      logActivity(who, { contactId: c.id, kind, outcome, ...(at === undefined ? {} : { at }) });
    log(asKim, 'call', 'connected');
    log(asKim, 'call', 'busy');
    log(asKim, 'call', 'busy', '2026-11-30T10:00:00Z');
    log(ctx, 'meeting', 'completed');
    log(ctx, 'meeting', 'no show');
    const t = createTicket(ctx, { subject: 'Help', body: 'Hi', assignee: 'Kim' });
    updateTicket(ctx, t.id, { status: 'solved' });

    const month = '2026-12';
    saveActivityGoal(ctx, { userId: kim.id, month, kind: 'calls', target: 10 });
    saveActivityGoal(ctx, { userId: kim.id, month, kind: 'calls', target: 4 });
    saveActivityGoal(ctx, { userId: null, month, kind: 'meetings', target: 1 });
    saveActivityGoal(ctx, { userId: kim.id, month, kind: 'tickets', target: 3 });
    const { goals } = activityGoals(ctx);
    expect(goals.map((g) => [g.name, g.kind, g.done, g.target, g.percent])).toEqual([
      ['Whole team', 'meetings', 1, 1, 100],
      ['Kim', 'calls', 2, 4, 50],
      ['Kim', 'tickets', 1, 3, 33],
    ]);
    expect(activityGoals(ctx, '2026-11').goals).toEqual([]);
    expect(() => {
      saveActivityGoal(ctx, { userId: null, month, kind: 'calls', target: 0 });
    }).toThrow();
    deleteActivityGoal(ctx, goals[0]?.id ?? '');
    expect(() => {
      deleteActivityGoal(ctx, 'nope');
    }).toThrow();

    const s = sales(ctx);
    createDeal(ctx, { name: 'Big', stageId: s.won, amount: 900, ownerId: kim.id });
    expect(leaderboard(ctx)).toMatchObject({
      month,
      rows: [
        { name: 'Kim', wonCents: 90_000, dealsWon: 1, calls: 2, meetings: 0, tickets: 1 },
        { name: 'Sam', wonCents: 0, dealsWon: 0, calls: 0, meetings: 1, tickets: 0 },
      ],
    });
    expect(leaderboard(ctx, '2026-11').rows[0]).toMatchObject({ name: 'Kim', calls: 1 });
  });
});

/** Contacts added on given days, from a given source. */
function contactsOn(ctx: TestCtx, days: [string, string][]) {
  days.forEach(([day, source], i) => {
    const c = createContact(ctx, { email: `c${String(i)}@x.example`, source });
    ctx.db
      .prepare('UPDATE contacts SET created_at = ? WHERE id = ?')
      .run(`${day}T10:00:00.000Z`, c.id);
  });
}

describe('reports next to the period before', () => {
  it('compares each row and the total, including what is no longer there', () => {
    const ctx = makeCtx(); // 3 December
    contactsOn(ctx, [
      ['2026-12-01', 'ads'],
      ['2026-12-02', 'ads'],
      ['2026-12-03', 'web'],
      ['2026-11-01', 'ads'],
      ['2026-11-02', 'fair'],
      ['2026-11-20', 'ads'], // later in November than December has got to
    ]);
    const definition = { object: 'contacts', groupBy: 'source', compare: true } as const;
    const r = runReport(ctx, { ...definition, period: 'this_month' });
    expect(r.before).toMatchObject({ total: 2, change: 50 });
    expect(r.before?.period.label).toBe('2026-11-01 to 2026-11-03');
    expect(r.rows.map((x) => [x.key, x.value, x.before?.value, x.before?.change])).toEqual([
      ['ads', 2, 1, 100],
      ['web', 1, 0, null],
      ['fair', 0, 1, -100],
    ]);
    const days = runReport(ctx, { ...definition, groupBy: 'day', period: 'this_month' });
    expect(days.rows.map((x) => [x.key, x.value, x.before?.value])).toEqual([
      ['2026-12-01', 1, 1],
      ['2026-12-02', 1, 1],
      ['2026-12-03', 1, 0],
    ]);
    const months = runReport(ctx, { ...definition, groupBy: 'month', period: 'last_month' });
    expect(months.rows.map((x) => [x.key, x.value, x.before?.value])).toEqual([['2026-11', 3, 0]]);
    expect(months.before?.period.label).toBe('2026-10-01 to 2026-10-31');
    expect(runReport(ctx, { ...definition, period: 'last_7_days' }).before?.total).toBe(1);
    const own = runReport(ctx, { ...definition, from: '2026-12-01', to: '2026-12-02' });
    expect(own.before?.period.label).toBe('2026-11-29 to 2026-11-30');
    expect(() => runReport(ctx, definition)).toThrow('choose a period');
  });
});

describe('report files', () => {
  it('makes a spreadsheet that is safe to open, and a PDF', () => {
    const ctx = makeCtx();
    contactsOn(ctx, [
      ['2026-12-01', '=HYPERLINK("http://bad")'],
      ['2026-11-01', 'web'],
    ]);
    const r = runReport(
      ctx,
      { object: 'contacts', groupBy: 'source', period: 'this_month', compare: true },
      'Où?',
    );
    const csv = reportCsv(r);
    expect(csv.name).toBe('où.csv');
    expect(parseCsv(csv.bytes.toString('utf8'))).toEqual([
      ['Source', 'Result', 'Before', 'Change'],
      [`'=HYPERLINK("http://bad")`, '1', '0', ''],
      ['web', '0', '1', '-100%'],
      ['Total', '1', '1', '0%'],
    ]);
    const inv = createInvoice(ctx, { lines: [{ name: 'Work', quantity: 1, unitPrice: 12.5 }] });
    issueInvoice(ctx, inv.id);
    const money = runReport(ctx, { object: 'invoices', measure: 'sum', field: 'total' });
    expect(parseCsv(reportCsv(money).bytes.toString('utf8'))).toEqual([
      ['', 'Result (USD)'],
      ['Total', '12.50'],
    ]);
    expect(reportTable(money).period).toBe('all time');
    const pdf = reportPdf(r, 'Bloom');
    expect(pdf.name).toBe('où.pdf');
    expect(pdf.bytes.subarray(0, 5).toString()).toBe('%PDF-');

    // Long reports go on to more pages.
    const many = {
      ...r,
      rows: Array.from({ length: 80 }, (_, i) => ({ key: `k${String(i)}`, value: 1, text: '1' })),
    };
    expect(reportPdf(many, '').bytes.toString('latin1').includes('/Count 3')).toBe(true);
    withoutMac(() => {
      expect(() => reportPdf({ ...r, title: '東京' }, '')).toThrow('European letters');
    });
  });
});

describe('scheduled reports', () => {
  it('emails a saved report to the chosen people when its time comes, once', async () => {
    const base = makeCtx(); // Thursday 3 December, midnight
    const sam = createFirstOwner(base, { email: 's@x.example', name: 'Sam', password: PW });
    const ctx = { ...base, actor: actorFor(sam) };
    const kim = createUser(ctx, { email: 'k@x.example', name: 'Kim', role: 'staff', password: PW });
    contactsOn(ctx, [['2026-12-01', '<b>ads</b>']]);
    const report = saveReport(ctx, {
      name: 'New people',
      definition: { object: 'contacts', groupBy: 'source', period: 'this_month', compare: true },
    });
    const sent: OutgoingEmail[] = [];
    let fails = false;
    const box: EmailTransport = {
      send: (e) => {
        if (fails) return Promise.reject(new Error('mail is down'));
        sent.push(e);
        return Promise.resolve({ providerMessageId: e.messageId });
      },
    };
    const plan = { reportId: report.id, every: 'week', at: '08:00' } as const;
    expect(() => addReportSchedule(ctx, { ...plan, userIds: [] })).toThrow('choose who');
    expect(() => addReportSchedule(ctx, { ...plan, userIds: ['x'] })).toThrow('only to people');
    const { id } = addReportSchedule(ctx, { ...plan, userIds: [sam.id, kim.id, kim.id] });
    expect(listReportSchedules(ctx)).toEqual([
      {
        id,
        reportId: report.id,
        reportName: 'New people',
        when: 'every Monday at 08:00',
        people: ['Sam', 'Kim'],
        nextAt: '2026-12-07T08:00:00.000Z',
      },
    ]);
    expect(await sendDueReports(ctx, box)).toEqual({ sent: 0 });
    ctx.advance(4 * DAY + 9 * 3_600_000);
    await expect(sendDueReports(ctx, box)).rejects.toThrow('business details');
    saveSettings(ctx, BUSINESS);
    setUserDisabled(ctx, kim.id, true);
    expect(await sendDueReports(ctx, box)).toEqual({ sent: 1 });
    expect(await sendDueReports(ctx, box)).toEqual({ sent: 0 });
    expect(sent[0]).toMatchObject({ to: 's@x.example', subject: 'Bloom: New people' });
    expect(sent[0]?.html).toContain('&lt;b&gt;ads&lt;/b&gt;');
    expect(sent[0]?.text).toContain('Total: 1 | 0');

    ctx.advance(7 * DAY);
    fails = true;
    await expect(sendDueReports(ctx, box)).rejects.toThrow('mail is down');
    fails = false;
    expect(await sendDueReports(ctx, box)).toEqual({ sent: 0 }); // not again until next week
    deleteReportSchedule(ctx, id);
    expect(() => {
      deleteReportSchedule(ctx, id);
    }).toThrow();
  });
});

describe('what a customer has been worth', () => {
  it('adds up what they paid, less refunds, per currency', () => {
    const ctx = makeCtx();
    const co = createCompany(ctx, { name: 'Acme' });
    const ann = createContact(ctx, { email: 'ann@x.example', companyId: co.id });
    const bill = (amount: number, paid: number, currency = 'USD') => {
      const inv = createInvoice(ctx, {
        contactId: ann.id,
        currency,
        lines: [{ name: 'Work', quantity: 1, unitPrice: amount }],
      });
      issueInvoice(ctx, inv.id);
      if (paid > 0) recordPayment(ctx, inv.id, { amount: paid, method: 'cash' });
      return inv.id;
    };
    const first = bill(100, 100);
    ctx.advance(DAY);
    bill(50, 20);
    bill(500, 0);
    bill(30, 30, 'EUR');
    createCreditNote(ctx, first, { amount: 25 });
    const expected = [
      {
        currency: 'USD',
        paidCents: 9500,
        invoices: 2,
        firstPaidAt: '2026-12-03T00:00:00.000Z',
        lastPaidAt: '2026-12-04T00:00:00.000Z',
      },
      { currency: 'EUR', paidCents: 3000, invoices: 1 },
    ];
    expect(customerValue(ctx, 'contact', ann.id)).toMatchObject(expected);
    expect(customerValue(ctx, 'company', co.id)).toMatchObject(expected);
    const bob = createContact(ctx, { email: 'bob@x.example' });
    expect(customerValue(ctx, 'contact', bob.id)).toEqual([]);
    expect(() => customerValue(ctx, 'contact', 'nope')).toThrow();
  });
});
