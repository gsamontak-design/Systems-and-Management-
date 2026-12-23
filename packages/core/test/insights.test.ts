import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import { createDeal } from '../src/crm/deals.js';
import { ensureDefaultPipeline } from '../src/crm/pipelines.js';
import { countContacts } from '../src/crm/segments.js';
import { isSamError } from '../src/errors.js';
import { contactTimeline, recordEvent } from '../src/events/events.js';
import { attributeRevenue, contactTouches } from '../src/insights/attribution.js';
import { forecast } from '../src/insights/forecast.js';
import { resolvePeriod } from '../src/insights/period.js';
import {
  createDashboard,
  deleteDashboard,
  deleteReport,
  getDashboard,
  listDashboards,
  listReports,
  overview,
  reportFields,
  runDashboard,
  runReport,
  saveReport,
  updateDashboard,
  updateReport,
} from '../src/insights/reports.js';
import {
  addStarterScoreRules,
  computeScore,
  createScoreRule,
  deleteScoreRule,
  getScore,
  hottestLeads,
  listScoreRules,
  recomputeScores,
} from '../src/insights/scoring.js';
import { createInvoice, issueInvoice, recordPayment } from '../src/revenue/invoices.js';
import { createRecurringInvoice } from '../src/revenue/recurring.js';
import { createTicket, replyToTicket } from '../src/service/tickets.js';
import { saveSettings } from '../src/settings/settings.js';
import { makeCtx, type TestCtx } from './helpers.js';

const DAY = 86_400_000;

function err(fn: () => unknown): { code: string; message: string } {
  try {
    fn();
  } catch (e) {
    if (isSamError(e)) return { code: e.code, message: e.message };
    throw e;
  }
  throw new Error('expected an error');
}

function setup() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    defaultCurrency: 'GBP',
  });
  const ann = createContact(ctx, {
    email: 'ann@mail.example',
    firstName: 'Ann',
    phone: '+447700900001',
    lifecycleStage: 'lead',
  });
  const bo = createContact(ctx, { email: 'bo@mail.example', firstName: 'Bo', source: 'import' });
  return { ctx, ann, bo };
}

const ago = (ctx: TestCtx, days: number) =>
  new Date(ctx.now().getTime() - days * DAY).toISOString();

function event(ctx: TestCtx, contactId: string, type: string, daysAgo: number, properties = {}) {
  return recordEvent(ctx, { type, contactId, occurredAt: ago(ctx, daysAgo), properties });
}

function sentEmail(ctx: TestCtx, contactId: string, subject: string, daysAgo: number): string {
  const id = ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO messages (id, channel, contact_id, to_address, subject, status, created_at)
       VALUES (?, 'email', ?, 'x@mail.example', ?, 'sent', ?)`,
    )
    .run(id, contactId, subject, ago(ctx, daysAgo));
  return id;
}

function paid(ctx: TestCtx, contactId: string, amount: number, currency = 'GBP') {
  const inv = issueInvoice(
    ctx,
    createInvoice(ctx, {
      contactId,
      currency,
      lines: [{ name: 'Flowers', unitPrice: amount, quantity: 1 }],
    }).id,
  );
  return recordPayment(ctx, inv.id, { amount, method: 'card' });
}

describe('lead scoring', () => {
  it('scores what people do and who they are, explains it, and lets old interest fade', () => {
    const { ctx, ann, bo } = setup();
    const starters = addStarterScoreRules(ctx);
    expect(starters).toHaveLength(8);
    expect(err(() => addStarterScoreRules(ctx)).code).toBe('CONFLICT');
    createScoreRule(ctx, {
      name: 'Came from Instagram',
      eventType: 'form.submitted',
      match: { 'utm.source': 'instagram', consent: true },
      points: 15,
    });
    for (let i = 0; i < 3; i++)
      event(ctx, ann.id, 'form.submitted', i, { utm: { source: 'instagram' }, consent: true });
    event(ctx, ann.id, 'email.clicked', 2);
    event(ctx, ann.id, 'email.clicked', 40); // too long ago to count
    expect(computeScore(ctx, ann.id)).toMatchObject({
      score: 65,
      breakdown: [
        { rule: 'Filled in a form', points: 40 },
        { rule: 'Clicked an email', points: 5 },
        { rule: 'Has a phone number', points: 5 },
        { rule: 'Came from Instagram', points: 15 },
      ],
    });
    // Negative points never take a score below 0.
    event(ctx, bo.id, 'email.bounced', 1);
    expect(computeScore(ctx, bo.id).score).toBe(0);
    expect(getScore(ctx, ann.id)).toMatchObject({ score: 0, breakdown: [] });

    expect(recomputeScores(ctx)).toEqual({ scored: 2, changed: 1 });
    expect(getScore(ctx, ann.id).score).toBe(65);
    expect(contactTimeline(ctx, ann.id).items[0]).toMatchObject({
      type: 'contact.score_changed',
      properties: { from: 0, to: 65 },
    });
    expect(recomputeScores(ctx, { contactIds: [ann.id] })).toEqual({ scored: 1, changed: 0 });
    // Scores can be used in segments and automations.
    expect(countContacts(ctx, { field: 'score', op: 'gte', value: 50 })).toBe(1);
    expect(countContacts(ctx, { field: 'score', op: 'lt', value: 1 })).toBe(1);

    expect(hottestLeads(ctx).map((h) => [h.name, h.score])).toEqual([['Ann', 65]]);
    const cy = createContact(ctx, { email: 'cy@mail.example', lifecycleStage: 'customer' });
    event(ctx, cy.id, 'form.submitted', 0);
    recomputeScores(ctx);
    expect(hottestLeads(ctx, { minScore: 0, limit: 500 }).map((h) => h.name)).toEqual([
      'Ann',
      'Bo',
    ]);

    // Fading: in 30 days the click no longer counts.
    ctx.advance(31 * DAY);
    expect(recomputeScores(ctx)).toMatchObject({ changed: 1 });
    expect(getScore(ctx, ann.id).score).toBe(60);
  });

  it('checks rules before saving them', () => {
    const { ctx } = setup();
    const bad = (input: Parameters<typeof createScoreRule>[1]) =>
      err(() => createScoreRule(ctx, input));
    expect(bad({ name: 'x', points: 5 }).message).toContain('either an event');
    expect(
      bad({
        name: 'x',
        points: 5,
        eventType: 'form.submitted',
        filter: { field: 'email', op: 'is_empty' },
      }).code,
    ).toBe('VALIDATION');
    expect(bad({ name: 'x', points: 0, eventType: 'form.submitted' }).message).toContain(
      'cannot be 0',
    );
    expect(bad({ name: 'x', points: 5, eventType: 'Not An Event' }).code).toBe('VALIDATION');
    expect(
      bad({ name: 'x', points: 5, eventType: 'form.submitted', match: { "x') OR 1=1 --": 'a' } })
        .code,
    ).toBe('VALIDATION');
    expect(
      bad({ name: 'x', points: 5, filter: { field: 'email', op: 'is_empty' }, withinDays: 3 })
        .message,
    ).toContain('only go with an event');
    expect(
      bad({ name: 'x', points: 5, filter: { field: 'nope', op: 'is_empty' } }).message,
    ).toContain('unknown field');
    const r = createScoreRule(ctx, {
      name: 'Lead',
      filter: { field: 'lifecycleStage', op: 'eq', value: 'lead' },
      points: 10,
    });
    expect(listScoreRules(ctx)).toEqual([r]);
    deleteScoreRule(ctx, r.id);
    expect(listScoreRules(ctx)).toEqual([]);
    expect(
      err(() => {
        deleteScoreRule(ctx, r.id);
      }).code,
    ).toBe('NOT_FOUND');
    expect(err(() => computeScore(ctx, 'nobody')).code).toBe('NOT_FOUND');
    expect(err(() => getScore(ctx, 'nobody')).code).toBe('NOT_FOUND');
  });
});

describe('attribution', () => {
  it('credits money to the campaigns and emails that came before it', () => {
    const { ctx, ann, bo } = setup();
    event(ctx, ann.id, 'form.submitted', 10, {
      formName: 'Enquiry',
      utm: { source: 'instagram', campaign: 'june' },
    });
    const msg = sentEmail(ctx, ann.id, 'Spring offer', 6);
    event(ctx, ann.id, 'email.clicked', 5, { messageId: msg });
    paid(ctx, ann.id, 100);
    paid(ctx, bo.id, 30);
    paid(ctx, bo.id, 99, 'EUR');

    expect(contactTouches(ctx, ann.id).map((t) => [t.source, t.campaign])).toEqual([
      ['instagram', 'june'],
      ['email', 'Spring offer'],
    ]);
    const first = attributeRevenue(ctx);
    expect(first).toMatchObject({
      model: 'first',
      currency: 'GBP',
      totalRevenueCents: 13_000,
      totalLeads: 2,
      otherCurrencyPayments: 1,
    });
    expect(first.rows.map((r) => [r.source, r.campaign, r.revenue, r.payments, r.leads])).toEqual([
      ['instagram', 'june', '£100.00', 1, 1],
      ['import', '', '£30.00', 1, 1],
    ]);
    expect(
      attributeRevenue(ctx, { model: 'last' }).rows.map((r) => [r.source, r.revenueCents]),
    ).toEqual([
      ['email', 10_000],
      ['import', 3_000],
      ['instagram', 0],
    ]);
    expect(
      attributeRevenue(ctx, { model: 'linear' }).rows.map((r) => [r.source, r.revenueCents]),
    ).toEqual([
      ['instagram', 5_000],
      ['email', 5_000],
      ['import', 3_000],
    ]);
    // Other currencies and other periods.
    expect(attributeRevenue(ctx, { currency: 'EUR' }).totalRevenueCents).toBe(9_900);
    expect(attributeRevenue(ctx, { period: 'last_month' }).rows).toEqual([]);
    expect(err(() => attributeRevenue(ctx, { model: 'magic' as 'first' })).code).toBe('VALIDATION');
  });

  it('copes with touches after the money, odd splits, chats, bookings and plain forms', () => {
    const { ctx, ann } = setup();
    paid(ctx, ann.id, 1); // paid before any touch: credited to their first touch anyway
    ctx.advance(DAY);
    event(ctx, ann.id, 'chat.received', 0);
    event(ctx, ann.id, 'booking.created', 0);
    event(ctx, ann.id, 'form.submitted', 0, { page: 'wedding-flowers' });
    event(ctx, ann.id, 'form.submitted', 0, { formName: 'Contact' });
    expect(contactTouches(ctx, ann.id).map((t) => [t.source, t.campaign])).toEqual([
      ['chat', ''],
      ['booking', ''],
      ['landing page', 'wedding-flowers'],
      ['website', 'Contact'],
    ]);
    expect(attributeRevenue(ctx).rows[0]).toMatchObject({ source: 'chat', revenueCents: 100 });
    paid(ctx, ann.id, 1);
    // 100 pence over 4 touches, plus 100 over... every penny is kept.
    const linear = attributeRevenue(ctx, { model: 'linear' });
    expect(linear.rows.reduce((s, r) => s + r.revenueCents, 0)).toBe(200);
    const nobody = createInvoice(ctx, {
      lines: [{ name: 'Cash sale', unitPrice: 5, quantity: 1 }],
    });
    issueInvoice(ctx, nobody.id);
    recordPayment(ctx, nobody.id, { amount: 5, method: 'cash' });
    expect(attributeRevenue(ctx).rows.find((r) => r.source === 'unknown')?.revenueCents).toBe(500);
    const quiet = createContact(ctx, { email: 'q@mail.example' });
    expect(contactTouches(ctx, quiet.id)).toEqual([
      { source: 'unknown', campaign: '', at: quiet.createdAt },
    ]);
    expect(contactTouches(ctx, 'nobody')).toEqual([]);
  });
});

describe('forecast', () => {
  it('adds recurring money, won deals and weighted open deals per month', () => {
    const { ctx, ann } = setup();
    const p = ensureDefaultPipeline(ctx);
    const stage = (name: string) => p.stages.find((s) => s.name === name)?.id ?? '';
    createRecurringInvoice(ctx, {
      contactId: ann.id,
      lines: [{ name: 'Office flowers', unitPrice: 40, quantity: 1 }],
      unit: 'month',
      startDate: '2026-12-10',
    });
    createRecurringInvoice(ctx, {
      contactId: ann.id,
      currency: 'USD',
      lines: [{ name: 'US flowers', unitPrice: 40, quantity: 1 }],
      unit: 'month',
    });
    const deal = (
      name: string,
      amount: number,
      stageName: string,
      closeDate: string | null,
      currency = 'GBP',
    ) =>
      createDeal(ctx, {
        name,
        amount,
        currency,
        stageId: stage(stageName),
        closeDate,
        contactId: ann.id,
      });
    deal('Wedding', 1000, 'Proposal', '2027-01-15');
    deal('Shop fit', 500, 'Won', '2026-12-03');
    deal('Old', 200, 'New', '2026-11-01');
    deal('Someday', 300, 'Qualified', null);
    deal('Yankee', 900, 'Proposal', '2027-01-02', 'USD');
    deal('Gone', 800, 'Lost', '2026-12-20');
    deal('Far away', 700, 'Proposal', '2027-08-01');
    createDeal(ctx, { name: 'No amount', stageId: stage('New'), closeDate: '2026-12-20' });

    const f = forecast(ctx);
    expect(f.currency).toBe('GBP');
    expect(f.months).toEqual([
      {
        month: '2026-12',
        recurringCents: 4000,
        weightedCents: 0,
        bestCaseCents: 0,
        wonCents: 50_000,
        openDeals: 0,
        expected: '£540.00',
      },
      {
        month: '2027-01',
        recurringCents: 4000,
        weightedCents: 60_000,
        bestCaseCents: 100_000,
        wonCents: 0,
        openDeals: 1,
        expected: '£640.00',
      },
      {
        month: '2027-02',
        recurringCents: 4000,
        weightedCents: 0,
        bestCaseCents: 0,
        wonCents: 0,
        openDeals: 0,
        expected: '£40.00',
      },
    ]);
    expect(f.overdue).toEqual({ deals: 1, weightedCents: 2000, bestCaseCents: 20_000 });
    expect(f.undated).toEqual({ deals: 1, weightedCents: 9000, bestCaseCents: 30_000 });
    expect(f.totalExpectedCents).toBe(122_000);
    expect(f.otherCurrency).toBe(2);
    expect(forecast(ctx, { months: 9 }).months.at(-1)).toMatchObject({
      month: '2027-08',
      openDeals: 1,
    });
    expect(forecast(ctx, { currency: 'USD', months: 2 }).months[1]?.weightedCents).toBe(54_000);
    expect(forecast(ctx, { pipelineId: 'other' }).totalExpectedCents).toBe(12_000);
    expect(err(() => forecast(ctx, { months: 0 })).code).toBe('VALIDATION');
  });
});

describe('reports and dashboards', () => {
  it('counts, adds up and averages any records, grouped and filtered, safely', () => {
    const { ctx, ann, bo } = setup();
    const p = ensureDefaultPipeline(ctx);
    createDeal(ctx, { name: 'A', amount: 100, currency: 'GBP', contactId: ann.id });
    createDeal(ctx, { name: 'B', amount: 50, currency: 'GBP', stageId: p.stages[2]?.id ?? '' });
    createDeal(ctx, { name: 'C', amount: 70, currency: 'USD' });
    const t = createTicket(ctx, { subject: 'Late', contactId: bo.id });
    ctx.advance(2 * 3_600_000);
    replyToTicket(ctx, t.id, { body: 'Sorry!' });
    createTicket(ctx, { subject: 'Unanswered', priority: 'high' });

    expect(runReport(ctx, { object: 'contacts', groupBy: 'lifecycleStage' })).toMatchObject({
      title: 'Number of contacts by lifecycleStage',
      unit: 'count',
      chart: 'bar',
      total: 2,
      rows: [
        { key: 'lead', value: 1, text: '1' },
        { key: 'subscriber', value: 1, text: '1' },
      ],
    });
    const byStage = runReport(ctx, {
      object: 'deals',
      measure: 'sum',
      field: 'amount',
      groupBy: 'stage',
    });
    expect(byStage).toMatchObject({
      unit: 'money',
      currency: 'GBP',
      total: 15_000,
      totalText: '£150.00',
    });
    expect(byStage.rows.map((r) => [r.key, r.text])).toEqual([
      ['New', '£100.00'],
      ['Proposal', '£50.00'],
    ]);
    expect(
      runReport(ctx, { object: 'deals', measure: 'sum', field: 'amount', currency: 'USD' }).total,
    ).toBe(7000);
    expect(
      runReport(ctx, { object: 'tickets', measure: 'average', field: 'firstResponseHours' }),
    ).toMatchObject({ unit: 'hours', total: 2, totalText: '2 hours', chart: 'number' });
    expect(runReport(ctx, { object: 'tickets', where: { priority: 'high' } }).total).toBe(1);
    expect(runReport(ctx, { object: 'contacts', groupBy: 'month' })).toMatchObject({
      chart: 'line',
      rows: [{ key: '2026-12', value: 2 }],
    });
    expect(runReport(ctx, { object: 'contacts', from: '2026-11-01', to: '2026-11-30' }).total).toBe(
      0,
    );
    expect(runReport(ctx, { object: 'contacts', period: 'today' }).total).toBe(2);
    for (const object of ['invoices', 'payments', 'events', 'messages', 'bookings'] as const) {
      expect(runReport(ctx, { object }).object).toBe(object);
    }

    const bad = (d: Parameters<typeof runReport>[1]) => err(() => runReport(ctx, d)).message;
    expect(bad({ object: 'deals', groupBy: 'x; DROP TABLE deals' })).toContain(
      "can't be grouped by",
    );
    expect(bad({ object: 'deals', where: { 'stage = 1 OR 1': 'x' } })).toContain(
      "can't be filtered by",
    );
    expect(bad({ object: 'contacts', measure: 'sum', field: 'amount' })).toContain(
      'can add up: none',
    );
    expect(bad({ object: 'deals', measure: 'sum' })).toContain('can add up: amount');
    expect(bad({ object: 'deals', field: 'amount' })).toContain('does not take a field');
    expect(bad({ object: 'deals', period: 'today', from: '2026-01-01' })).toContain('not both');
    expect(reportFields(ctx).tickets?.sumFields).toEqual(['firstResponseHours', 'resolutionHours']);
  });

  it('saves reports and puts them on dashboards', () => {
    const { ctx } = setup();
    const leads = saveReport(ctx, {
      name: 'Leads by source',
      definition: { object: 'contacts', groupBy: 'source' },
    });
    const deals = saveReport(ctx, {
      name: 'Pipeline',
      definition: { object: 'deals', groupBy: 'stage' },
    });
    expect(
      err(() => saveReport(ctx, { name: 'Pipeline', definition: { object: 'deals' } })).code,
    ).toBe('CONFLICT');
    expect(
      err(() => saveReport(ctx, { name: 'Bad', definition: { object: 'deals', groupBy: 'nope' } }))
        .code,
    ).toBe('VALIDATION');
    expect(listReports(ctx).map((r) => r.name)).toEqual(['Leads by source', 'Pipeline']);
    expect(updateReport(ctx, deals.id, { name: 'Deals' }).name).toBe('Deals');
    expect(
      updateReport(ctx, deals.id, { definition: { object: 'deals', groupBy: 'outcome' } })
        .definition,
    ).toEqual({
      object: 'deals',
      groupBy: 'outcome',
    });
    expect(err(() => updateReport(ctx, deals.id, { name: 'Leads by source' })).code).toBe(
      'CONFLICT',
    );

    const home = createDashboard(ctx, { name: 'Home', reportIds: [leads.id, deals.id] });
    expect(runDashboard(ctx, home.id).reports.map((r) => [r.title, r.total])).toEqual([
      ['Leads by source', 2],
      ['Deals', 0],
    ]);
    // Shown in another currency: each saved report runs in it.
    expect(runDashboard(ctx, home.id, 'EUR').reports[0]?.title).toBe('Leads by source');
    expect(err(() => createDashboard(ctx, { name: 'Home' })).code).toBe('CONFLICT');
    expect(
      err(() => createDashboard(ctx, { name: 'Twice', reportIds: [leads.id, leads.id] })).code,
    ).toBe('VALIDATION');
    expect(err(() => createDashboard(ctx, { name: 'Ghost', reportIds: ['nope'] })).code).toBe(
      'NOT_FOUND',
    );
    deleteReport(ctx, leads.id);
    expect(getDashboard(ctx, home.id).reportIds).toEqual([deals.id]);
    expect(updateDashboard(ctx, home.id, { name: 'Main', reportIds: [] })).toMatchObject({
      name: 'Main',
      reportIds: [],
    });
    expect(updateDashboard(ctx, home.id, {}).name).toBe('Main');
    deleteDashboard(ctx, home.id);
    expect(listDashboards(ctx)).toEqual([]);
    expect(
      err(() => {
        deleteDashboard(ctx, home.id);
      }).code,
    ).toBe('NOT_FOUND');
    expect(
      err(() => {
        deleteReport(ctx, leads.id);
      }).code,
    ).toBe('NOT_FOUND');
  });

  it('gives the business at a glance, next to the period before', () => {
    const { ctx, ann } = setup();
    ctx.advance(-40 * DAY);
    createContact(ctx, { email: 'old@mail.example' });
    ctx.advance(40 * DAY);
    event(ctx, ann.id, 'form.submitted', 1);
    const m1 = sentEmail(ctx, ann.id, 'Hi', 2);
    sentEmail(ctx, ann.id, 'Hi again', 2);
    event(ctx, ann.id, 'email.opened', 1, { messageId: m1 });
    event(ctx, ann.id, 'email.opened', 1, { messageId: m1 });
    event(ctx, ann.id, 'email.clicked', 1, { messageId: m1 });
    paid(ctx, ann.id, 25);
    const p = ensureDefaultPipeline(ctx);
    createDeal(ctx, { name: 'Won', amount: 10, stageId: p.stages[4]?.id ?? '' });
    createDeal(ctx, { name: 'Open', amount: 90 });
    const t = createTicket(ctx, { subject: 'Help' });
    ctx.advance(3_600_000);
    replyToTicket(ctx, t.id, { body: 'Done' });
    createRecurringInvoice(ctx, {
      contactId: ann.id,
      lines: [{ name: 'Weekly', unitPrice: 10, quantity: 1 }],
      unit: 'week',
    });
    const o = overview(ctx);
    const kpi = Object.fromEntries(o.kpis.map((k) => [k.key, [k.text, k.previous, k.change]]));
    expect(kpi).toEqual({
      newContacts: ['2', 1, 100],
      formSignUps: ['1', 0, null],
      dealsWon: ['1', 0, null],
      revenue: ['£25.00', 0, null],
      newTickets: ['1', 0, null],
      firstResponseHours: ['1 hours', 0, null],
      emailsSent: ['2', 0, null],
      openRate: ['50%', 0, null],
      clickRate: ['50%', 0, null],
      openPipeline: ['£90.00', null, null],
      owed: ['£0.00', null, null],
      overdueInvoices: ['0', null, null],
      monthlyRecurring: ['£43.33', null, null],
      openTickets: ['1', null, null],
    });
    expect(overview(ctx, { period: 'last_year' }).kpis[0]?.value).toBe(0);
  });

  it('understands named periods and dates', () => {
    const { ctx } = setup();
    const p = (input: Parameters<typeof resolvePeriod>[1]) => {
      const r = resolvePeriod(ctx, input);
      return [r.start.slice(0, 10), r.end.slice(0, 10), r.label];
    };
    expect(p({})).toEqual(['2026-11-04', '2026-12-04', 'last 30 days']);
    expect(p({ period: 'last_month' })).toEqual(['2026-11-01', '2026-12-01', 'last month']);
    expect(p({ period: 'this_quarter' })).toEqual(['2026-10-01', '2026-12-04', 'this quarter']);
    expect(p({ period: 'last_year' })).toEqual(['2025-01-01', '2026-01-01', 'last year']);
    expect(p({ from: '2026-06-01', to: '2026-06-30' })).toEqual([
      '2026-06-01',
      '2026-07-01',
      '2026-06-01 to 2026-06-30',
    ]);
    expect(p({ to: '2026-06-30' })[0]).toBe('2000-01-01');
    expect(p({ from: '2026-06-01' })).toEqual([
      '2026-06-01',
      '2026-12-04',
      '2026-06-01 to 2026-12-03',
    ]);
    expect(
      err(() => resolvePeriod(ctx, { from: '2026-07-01', to: '2026-06-01' })).message,
    ).toContain('from must not be after to');
    expect(err(() => resolvePeriod(ctx, { from: 'June' })).code).toBe('VALIDATION');
  });
});
