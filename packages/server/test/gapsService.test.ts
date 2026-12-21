import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createCompany,
  createDeal,
  createRecurringTicket,
  createTicketTemplate,
  getSettings,
  listPipelines,
  listTickets,
  moveDeal,
  saveRelayConnection,
  saveSettings,
  type EmailTransport,
} from '@sam/core';
import { createBackground } from '../src/connections.js';
import { owner, teammate } from './kit.js';

const settings = {
  businessName: 'Bloom',
  fromName: 'Bloom',
  fromEmail: 'hi@bloom.example',
  postalAddress: '1 Market St',
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('app API: projects, ticket templates, links and closed days', () => {
  it('projects: make, fill with tasks, start from a won deal, delete', async () => {
    const { ok, call, ctx, base } = await owner();
    const co = createCompany(ctx, { name: 'Acme' });
    const p = await ok<{ id: string }>('createProject', {
      project: { name: 'Fit out', companyId: co.id },
    });
    await ok('createTask', { task: { title: 'Measure', projectId: p.id } });
    expect(await ok('project', { id: p.id })).toMatchObject({
      project: { name: 'Fit out', totalTasks: 1, companyName: 'Acme' },
      tasks: [{ title: 'Measure', projectId: p.id }],
    });
    expect(await ok('updateProject', { id: p.id, patch: { status: 'done' } })).toMatchObject({
      status: 'done',
    });
    expect(await ok<unknown[]>('projects', { status: 'done' })).toHaveLength(1);
    const deal = createDeal(ctx, { name: 'Shop', companyId: co.id });
    expect((await call('projectFromDeal', { dealId: deal.id })).status).toBe(409);
    const won = listPipelines(ctx)
      .flatMap((x) => x.stages)
      .find((s) => s.outcome === 'won');
    moveDeal(ctx, deal.id, won?.id ?? '');
    expect(await ok('projectFromDeal', { dealId: deal.id })).toMatchObject({ name: 'Shop' });
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('projects')).toBe(200);
    expect(await viewer('createProject', { project: { name: 'x' } })).toBe(403);
    expect(await viewer('deleteProject', { id: p.id })).toBe(403);
    await ok('deleteProject', { id: p.id });
    expect((await call('project', { id: p.id })).status).toBe(404);
  });

  it('templates, checklists and repeating tickets', async () => {
    const { ok, call } = await owner();
    const t = await ok<{ id: string }>('createTicketTemplate', {
      template: { name: 'Visit', subject: 'Yearly visit', steps: ['Call first'] },
    });
    await ok('updateTicketTemplate', { id: t.id, patch: { priority: 'high' } });
    expect(await ok('ticketTemplates')).toMatchObject([{ name: 'Visit', priority: 'high' }]);
    const ticket = await ok<{ id: string }>('ticketFromTemplate', {
      templateId: t.id,
      ticket: { email: 'new@x.example' },
    });
    await ok('addTicketStep', { ticketId: ticket.id, text: 'Write it up' });
    const read = () => ok<{ steps: { id: string; doneBy: string | null }[] }>('ticket', ticket);
    const [first, second] = (await read()).steps;
    await ok('setTicketStepDone', { id: first?.id, done: true });
    await ok('removeTicketStep', { id: second?.id });
    expect((await read()).steps).toMatchObject([{ text: 'Call first', doneBy: 'Sam' }]);

    const r = await ok<{ id: string }>('createRecurringTicket', {
      repeat: { templateId: t.id, every: 'month', nextOn: '2026-12-31' },
    });
    expect(await ok('setRecurringTicketPaused', { id: r.id, paused: true })).toMatchObject({
      paused: true,
    });
    expect(await ok('recurringTickets')).toHaveLength(1);
    await ok('deleteRecurringTicket', { id: r.id });
    await ok('deleteTicketTemplate', { id: t.id });
    expect((await call('ticketFromTemplate', { templateId: t.id })).status).toBe(404);
  });

  it('linked tickets: link, solve them all with one message, unlink', async () => {
    const sent: string[] = [];
    const email: EmailTransport = {
      send: (m) => {
        sent.push(m.to);
        return Promise.resolve({ providerMessageId: 'p' });
      },
    };
    const { ok, call, ctx, ids } = await owner({ channels: { email } });
    saveSettings(ctx, settings);
    const main = await ok<{ id: string }>('createTicket', { ticket: { subject: 'Outage' } });
    const a = await ok<{ id: string }>('createTicket', {
      ticket: { subject: 'Down', contactId: ids.ann },
    });
    await ok('linkTicket', { ticketId: a.id, problemId: main.id });
    expect(await ok('ticket', { id: main.id })).toMatchObject({ linked: [{ id: a.id }] });
    expect(await ok('ticket', { id: a.id })).toMatchObject({ problem: { id: main.id } });
    expect((await call('solveLinkedTickets', { id: main.id, body: 'Fixed' })).status).toBe(409);
    await ok('updateTicket', { id: main.id, patch: { status: 'solved' } });
    expect(await ok('solveLinkedTickets', { id: main.id, body: 'Fixed' })).toEqual({
      solved: 1,
      problems: [],
    });
    expect(sent).toHaveLength(1);
    expect(await ok('ticket', { id: a.id })).toMatchObject({
      ticket: { status: 'solved' },
      messages: [{ body: 'Fixed', author: 'Sam' }],
    });
    expect(await ok('linkTicket', { ticketId: a.id })).toMatchObject({ problemId: null });
    // Without a mailbox the answer is only saved.
    const plain = await owner();
    const m = await plain.ok<{ id: string }>('createTicket', { ticket: { subject: 'x' } });
    await plain.ok('updateTicket', { id: m.id, patch: { status: 'solved' } });
    expect(await plain.ok('solveLinkedTickets', { id: m.id, body: 'y' })).toMatchObject({
      solved: 0,
    });
  });

  it('closed days: saved, and the website stops offering them at once', async () => {
    const { ok, call, ctx } = await owner();
    ctx.db.prepare("DELETE FROM workspace_meta WHERE key = 'settings'").run();
    expect(await ok('closedDays')).toEqual({ days: [], hasHours: false });
    expect((await call('saveClosedDays', { days: [] })).status).toBe(400);
    saveSettings(ctx, settings);
    await ok('createBookingPage', { page: { title: 'Call', durationMinutes: 60 } });
    const days = [{ date: '2026-12-04', name: 'Staff day' }];
    expect(await ok('saveClosedDays', { days })).toEqual({ days, live: false });
    expect(await ok('closedDays')).toEqual({ days, hasHours: false });
    expect((await call('saveClosedDays', { days: 'no' })).status).toBe(400);

    saveRelayConnection(ctx, {
      url: 'https://relay.invalid',
      siteId: 'site_abcdefghijklmnop',
      pullKey: 'k'.repeat(32),
    });
    const real = globalThis.fetch;
    const published: string[] = [];
    vi.stubGlobal('fetch', (url: string | URL, init?: RequestInit) => {
      if (!String(url).startsWith('https://relay.invalid')) return real(url, init);
      if (String(url).endsWith('/booking')) published.push(init?.body as string);
      return Promise.resolve(new Response('{}', { status: 200 }));
    });
    expect(await ok('saveClosedDays', { days })).toMatchObject({ live: true });
    const { pages } = JSON.parse(published[0] ?? '{}') as {
      pages: { slots: { start: string }[] }[];
    };
    const starts = pages[0]?.slots.map((s) => s.start.slice(0, 10)) ?? [];
    expect(starts).toContain('2026-12-03');
    expect(starts).not.toContain('2026-12-04');
    await ok('saveClosedDays', {});
    expect(getSettings(ctx)?.closedDays).toEqual([]);
  });

  it('the background job opens repeating tickets once', async () => {
    const { ctx } = await owner();
    const before = listTickets(ctx).items.length;
    const t = createTicketTemplate(ctx, { name: 'Visit', subject: 'Visit' });
    createRecurringTicket(ctx, { templateId: t.id, every: 'week', nextOn: '2026-12-03' });
    const job = createBackground(ctx, { model: null });
    await job.runJob('service');
    await job.runJob('service');
    expect(listTickets(ctx).items.length).toBe(before + 1);
  });
});
