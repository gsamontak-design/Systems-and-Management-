import { describe, expect, it } from 'vitest';
import {
  createContact,
  createDeal,
  createInvoice,
  createTicket,
  createUser,
  ensureDefaultPipeline,
  issueInvoice,
  recordPayment,
  saveSettings,
} from '@sam/core';
import { createBackground } from '../src/connections.js';
import { owner, teammate } from './kit.js';

const BUSINESS = {
  businessName: 'Bloom',
  fromName: 'Bloom',
  fromEmail: 'hello@bloom.example',
  postalAddress: '1 Market St',
};

describe('tasks, projects and people', () => {
  it('keeps task types, steps, waiting tasks and project templates', async () => {
    const { ctx, ok, call, base } = await owner();
    const staff = await teammate(ctx, base, 'staff');
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await ok('saveTaskTypes', { types: ['Visit', 'Sample'] })).toEqual(['Visit', 'Sample']);
    expect(await ok('taskTypes')).toEqual(['Visit', 'Sample']);
    expect(await staff('saveTaskTypes', { types: [] })).toBe(403);
    expect(await viewer('taskTypes')).toBe(200);

    const project = await ok<{ id: string }>('createProject', {
      project: { name: 'Garden', startsOn: '2026-12-01' },
    });
    const task = (t: Record<string, unknown>) => ok<{ id: string }>('createTask', { task: t });
    const big = await task({ title: 'Plant', projectId: project.id, type: 'Visit' });
    const step = await task({ title: 'Dig', parentId: big.id });
    const steps = await ok<{ items: { id: string }[] }>('tasks', { parentId: big.id });
    expect(steps.items.map((s) => s.id)).toEqual([step.id]);
    const later = await task({ title: 'Water', projectId: project.id, waitsFor: [big.id] });
    expect((await call('setTaskDone', { id: later.id, done: true })).status).toBe(409);

    const kept = await ok<{ id: string; tasks: unknown[] }>('templateFromProject', {
      projectId: project.id,
      name: 'Garden job',
    });
    expect(kept.tasks).toHaveLength(3);
    await ok('saveProjectTemplate', {
      id: kept.id,
      template: { name: 'Garden job', tasks: [{ title: 'Dig', afterDays: 2 }] },
    });
    expect(await ok('projectTemplates')).toMatchObject([{ name: 'Garden job' }]);
    const next = await ok<{ id: string; totalTasks: number }>('projectFromTemplate', {
      templateId: kept.id,
      project: { name: 'Next garden', startsOn: '2026-12-10' },
    });
    const made = await ok<{ tasks: { dueAt: string }[] }>('project', { id: next.id });
    expect(made.tasks[0]?.dueAt.slice(0, 10)).toBe('2026-12-12');
    expect(await viewer('templateFromProject', { projectId: project.id, name: 'x' })).toBe(403);
    expect(await staff('deleteProjectTemplate', { id: kept.id })).toBe(403);
    await ok('deleteProjectTemplate', { id: kept.id });
    expect(await ok('projectTemplates')).toEqual([]);
  });

  it('lets people set their own time away and time zone, and nobody else’s', async () => {
    const { ctx, ok, call, base } = await owner();
    saveSettings(ctx, { ...BUSINESS, timezone: 'America/New_York' });
    const staff = await teammate(ctx, base, 'staff');
    const users = await ok<{ id: string; role: string }[]>('users');
    const id = (role: string) => users.find((u) => u.role === role)?.id ?? '';
    const away = { from: '2026-12-01', until: '2026-12-30', standInId: null };
    expect(await staff('setAway', { userId: id('staff'), away })).toBe(200);
    expect(await staff('setAway', { userId: id('owner'), away })).toBe(403);
    const team = await ok<{ members: { id: string; away: boolean }[] }>('teamMembers');
    expect(team.members.find((m) => m.id === id('staff'))?.away).toBe(true);
    await ok('setAway', { userId: id('staff'), away: null });

    expect(await ok('me')).toMatchObject({ zone: 'America/New_York', user: { timezone: null } });
    await ok('setTimeZone', { userId: id('owner'), timezone: 'Asia/Tokyo' });
    expect(await ok('me')).toMatchObject({ zone: 'Asia/Tokyo' });
    expect((await call('setTimeZone', { userId: id('owner'), timezone: 'Mars' })).status).toBe(400);
    expect(await staff('setTimeZone', { userId: id('owner') })).toBe(403);
    await ok('setTimeZone', { userId: id('owner') });
    expect(await ok('me')).toMatchObject({ zone: 'America/New_York' });
  });

  it('keeps own fields on a ticket', async () => {
    const { ctx, ok, call, base } = await owner();
    const viewer = await teammate(ctx, base, 'viewer');
    const ticket = createTicket(ctx, { subject: 'Help', body: 'Hi' });
    await ok('defineCustomField', {
      field: { objectType: 'ticket', key: 'room', label: 'Room', type: 'text' },
    });
    const of = { type: 'ticket', id: ticket.id };
    await ok('saveOwnFields', { ...of, custom: { room: '12' } });
    expect(await ok('ownFields', of)).toEqual({ room: '12' });
    expect(await viewer('ownFields', of)).toBe(200);
    expect(await viewer('saveOwnFields', { ...of, custom: {} })).toBe(403);
    expect((await call('ownFields', { type: 'user', id: ticket.id })).status).toBe(400);
  });
});

describe('sales', () => {
  it('names competitors and lists deals with no next step', async () => {
    const { ctx, ok } = await owner();
    const stages = ensureDefaultPipeline(ctx).stages;
    const stage = (outcome: string) => stages.find((s) => s.outcome === outcome)?.id ?? '';
    const deal = createDeal(ctx, { name: 'Big one', stageId: stage('open'), amount: 90 });
    const none = async () =>
      (await ok<{ name: string }[]>('dealsWithoutNextStep')).map((d) => d.name);
    expect(await none()).toContain('Big one');
    await ok('moveDeal', {
      id: deal.id,
      stageId: stage('lost'),
      reason: 'Price',
      competitor: 'Rival',
    });
    expect(await none()).not.toContain('Big one');
    expect(await ok('competitorNames')).toEqual(['Rival']);
    expect(await ok('competitorReport', { period: { period: 'this_month' } })).toMatchObject({
      rows: [{ competitor: 'Rival', lost: 1, reasons: [{ reason: 'Price', count: 1 }] }],
    });
  });

  it('sets goals, ranks sellers and adds up what a customer paid', async () => {
    const { ctx, ok, base } = await owner();
    const staff = await teammate(ctx, base, 'staff');
    const goal = { userId: null, month: '2026-12', kind: 'calls', target: 4 };
    expect(await staff('saveActivityGoal', { goal })).toBe(403);
    await ok('saveActivityGoal', { goal });
    const ann = createContact(ctx, { email: 'ann@new.example' });
    await ok('logActivity', { log: { contactId: ann.id, kind: 'call', outcome: 'connected' } });
    const { goals } = await ok<{ goals: { id: string; done: number; percent: number }[] }>(
      'activityGoals',
      { month: '2026-12' },
    );
    expect(goals).toMatchObject([{ done: 1, percent: 25 }]);
    expect(await ok('leaderboard', { month: '2026-12' })).toMatchObject({
      rows: expect.arrayContaining([expect.objectContaining({ name: 'Sam', calls: 1 })]) as unknown,
    });
    await ok('deleteActivityGoal', { id: goals[0]?.id });
    expect(await ok('activityGoals')).toMatchObject({ goals: [] });

    const invoice = createInvoice(ctx, {
      contactId: ann.id,
      currency: 'USD',
      lines: [{ name: 'Chair', quantity: 1, unitPrice: 40 }],
    });
    issueInvoice(ctx, invoice.id);
    recordPayment(ctx, invoice.id, { amount: 40, method: 'cash' });
    expect(await ok('customerValue', { type: 'contact', id: ann.id })).toMatchObject([
      { currency: 'USD', paidCents: 4000, invoices: 1 },
    ]);
  });
});

describe('reports', () => {
  it('sends a report as a file, saved or not, and refuses other kinds of file', async () => {
    const { ok, call, raw } = await owner();
    const definition = { object: 'contacts', period: 'this_month', compare: true };
    const csv = await raw('exportReport', { definition, format: 'csv' });
    expect(csv.headers.get('content-disposition')).toContain('.csv');
    expect(await csv.text()).toContain('Total');
    const saved = await ok<{ id: string }>('saveReport', { name: 'New people', definition });
    const pdf = await raw('exportReport', { id: saved.id, format: 'pdf' });
    expect(pdf.headers.get('content-disposition')).toContain('new-people.pdf');
    expect((await pdf.text()).startsWith('%PDF')).toBe(true);
    expect((await call('exportReport', { id: saved.id, format: 'exe' })).status).toBe(400);
  });

  it('emails a scheduled report from the background job, and reminds people of tasks', async () => {
    const { ctx, ok, base } = await owner();
    saveSettings(ctx, { ...BUSINESS, timezone: 'UTC' });
    const staff = await teammate(ctx, base, 'staff');
    const kim = createUser(ctx, {
      email: 'kim@bloom.example',
      name: 'Kim',
      role: 'staff',
      password: 'correct horse battery',
    });
    const saved = await ok<{ id: string }>('saveReport', {
      name: 'New people',
      definition: { object: 'contacts', period: 'this_month' },
    });
    const schedule = { reportId: saved.id, every: 'day', at: '08:00', userIds: [kim.id] };
    expect(await staff('addReportSchedule', { schedule })).toBe(403);
    await ok('addReportSchedule', { schedule });
    await ok('createTask', {
      task: { title: 'Ring', ownerId: kim.id, remindAt: ctx.now().toISOString() },
    });

    const sent: { to: string; subject: string }[] = [];
    const bg = createBackground(ctx, {
      model: null,
      deps: {
        makeSmtp: () => ({
          send: (m: { to: string; subject: string }) => {
            sent.push(m);
            return Promise.resolve({ providerMessageId: 'p1' });
          },
          verify: () => Promise.resolve(),
          close: () => undefined,
        }),
      },
    });
    await bg.connections.saveMailbox(ctx, { preset: 'zoho', user: 'a@b.co', password: 'pw' });
    ctx.advance(2 * 86_400_000);
    await bg.runJob('digest');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'kim@bloom.example' });
    expect(sent[0]?.subject).toContain('New people');
    await bg.runJob('digest');
    expect(sent).toHaveLength(1);
    await bg.runJob('service');
    expect(await ok('tasks', { ownerId: kim.id })).toMatchObject({
      items: [{ remindedAt: expect.any(String) as unknown }],
    });

    const list = await ok<{ id: string; people: string[] }[]>('reportSchedules');
    expect(list).toMatchObject([{ people: ['Kim'], reportName: 'New people' }]);
    await ok('deleteReportSchedule', { id: list[0]?.id });
    expect(await ok('reportSchedules')).toEqual([]);
  });
});
