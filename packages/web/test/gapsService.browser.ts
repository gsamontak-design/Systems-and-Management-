import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createCompany,
  createContact,
  createDeal,
  createTask,
  createTicket,
  ensureDefaultPipeline,
  getProject,
  getSettings,
  getTicket,
  listProjects,
  listRecurringTickets,
  listTasks,
  listTickets,
  moveDeal,
  saveSettings,
  ticketMessages,
  ticketSteps,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

/** Projects, ticket templates, checklists, repeating and linked tickets, and closed days. */
let h: Harness;

beforeAll(async () => {
  h = await startHarness();
  saveSettings(h.app.ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
}, 120_000);

afterAll(async () => {
  await h.close();
});

const button = (name: string | RegExp) => h.page.getByRole('button', { name });
const combo = (name: string) => h.page.getByRole('combobox', { name, exact: true });

describe('service screens', () => {
  it('projects: new, tasks in and out, progress, done, from a won deal', async () => {
    const { ctx } = h.app;
    const acme = createCompany(ctx, { name: 'Acme Ltd' });
    createTask(ctx, { title: 'Order paint' });
    await h.nav('Projects');
    await h.see('No projects here');
    await button('New project').click();
    await h.page.getByLabel('Name', { exact: true }).fill('Office refit');
    await combo('Company').selectOption({ label: 'Acme Ltd' });
    await h.page.getByLabel('Due on').fill('2020-01-31');
    await button('Create project').click();
    await h.see('← All projects');
    await h.see('Late');
    await h.page.getByLabel('New task').fill('Measure rooms');
    await button('Add task').click();
    await h.page.getByRole('checkbox', { name: 'Measure rooms' }).click();
    await h.see('1 of 1 tasks done');
    await h.page.getByLabel('Bring in a task').selectOption({ label: 'Order paint' });
    await h.see('1 of 2 tasks done');
    await h.shot('project');
    await button('Take Order paint out of the project').click();
    await h.see('1 of 1 tasks done');
    await button('Edit').click();
    await h.page.getByLabel('Name', { exact: true }).fill('Office makeover');
    await button('Save project').click();
    await h.page.locator('h1').filter({ hasText: 'Office makeover' }).waitFor();
    await h.page.getByLabel('Project status').selectOption('done');
    await h.page.locator('.badge').filter({ hasText: 'Done' }).waitFor();
    const [p] = listProjects(ctx);
    expect(p).toMatchObject({ name: 'Office makeover', status: 'done', companyId: acme.id });
    expect(p?.ownerId).not.toBeNull();
    await h.go('projects', 'Projects');
    await h.shot('projects');
    await h.go(`companies/${acme.id}`, 'Acme Ltd');
    await h.see('Projects (1)');

    const deal = createDeal(ctx, { name: 'Roof garden', companyId: acme.id });
    const won = ensureDefaultPipeline(ctx).stages.find((s) => s.outcome === 'won');
    moveDeal(ctx, deal.id, won?.id ?? '');
    await h.go(`deals/${deal.id}`, 'Roof garden');
    await button('Start a project').click();
    await h.see('← All projects');
    const started = listProjects(ctx, { dealId: deal.id })[0];
    expect(started).toMatchObject({ name: 'Roof garden', companyId: acme.id });
    await button('Delete').click();
    await h.go('projects', 'Projects');
    expect(() => getProject(ctx, started?.id ?? '')).toThrow();
    expect(listTasks(ctx).items).toHaveLength(2);
    expect(h.errors).toEqual([]);
  }, 60_000);

  it('ticket templates and checklists', async () => {
    const { ctx } = h.app;
    await h.go('ticket-templates', 'Ticket templates');
    await button('New template').click();
    await h.page.getByLabel('Template name').fill('Boiler visit');
    await h.page.getByLabel('Ticket subject').fill('Yearly boiler check');
    await h.page.getByLabel('Tags, with commas between').fill('boiler, visit');
    await h.page.getByLabel('Checklist, one step on each line').fill('Call first\nCheck pressure');
    await button('Save template').click();
    await button('Edit Boiler visit').click();
    await h.page.getByLabel('First message').fill('Time for your check.');
    await button('Save template').click();
    await button('Edit Boiler visit').waitFor();
    await h.shot('ticket-templates');

    await h.go('tickets', 'Support');
    await h.page.getByLabel('Start from a template').selectOption({ label: 'Boiler visit' });
    expect(await h.page.getByLabel('New ticket subject').inputValue()).toBe('Yearly boiler check');
    await button('Open ticket').click();
    await h.page.getByRole('link', { name: 'Yearly boiler check' }).click();
    await h.see('0 of 2 done');
    await h.see('Time for your check.');
    await h.page.getByRole('checkbox', { name: 'Call first' }).click();
    await h.see('1 of 2 done');
    await h.see(/^Sam, /);
    await h.page.getByLabel('New step').fill('Write it up');
    await button('Add step').click();
    await h.see('1 of 3 done');
    await h.page.getByRole('checkbox', { name: 'Call first' }).click();
    await h.see('0 of 3 done');
    await button('Remove step Check pressure').click();
    await h.see('0 of 2 done');
    const t = listTickets(ctx).items.find((x) => x.subject === 'Yearly boiler check');
    expect(t?.tags).toEqual(['boiler', 'visit']);
    expect(ticketSteps(ctx, t?.id ?? '').map((s) => s.text)).toEqual(['Call first', 'Write it up']);
    await h.shot('ticket-checklist');
    expect(h.errors).toEqual([]);
  }, 60_000);

  it('repeating tickets: add, pause, carry on, stop', async () => {
    const { ctx } = h.app;
    createContact(ctx, { email: 'rita@x.example', firstName: 'Rita' });
    await h.go('ticket-templates', 'Ticket templates');
    await button('Add repeating ticket').click();
    await h.page.getByLabel('Opens every').selectOption('quarter');
    await h.page.getByLabel('First date').fill('2099-01-31');
    await combo('Person').selectOption({ label: 'Rita' });
    await button('Save repeating ticket').click();
    await h.see(/every quarter for Rita/);
    expect(listRecurringTickets(ctx)).toMatchObject([{ every: 'quarter', nextOn: '2099-01-31' }]);
    await button('Pause').click();
    await h.see('Paused');
    await button('Carry on').click();
    await h.see(/next on/);
    await h.shot('repeating-tickets');
    await button('Stop').click();
    await h.see('None yet.');
    expect(h.errors).toEqual([]);
  }, 60_000);

  it('linked tickets: link a report, solve the main one, tell everyone', async () => {
    const { ctx } = h.app;
    const main = createTicket(ctx, { subject: 'Website is down' });
    const report = createTicket(ctx, { subject: 'Can not log in' });
    await h.go(`tickets/${report.id}`, /Can not log in/);
    await button('Link to a main ticket…').click();
    await h.page
      .getByLabel('Main ticket')
      .selectOption({ label: `#${String(main.number)} Website is down` });
    await h.see('This is one report of');
    await h.go(`tickets/${main.id}`, /Website is down/);
    await h.see('Linked tickets (1)');
    expect(await button(/^Also solve/).count()).toBe(0);
    await h.page.getByLabel('Then mark as').selectOption('solved');
    await h.page.getByLabel('Answer', { exact: true }).fill('Back up now.');
    await button('Send answer').click();
    await button('Also solve the linked ticket').waitFor();
    await h.shot('linked-tickets');
    await h.page.getByLabel('Message to linked customers').fill('It works again.');
    await button('Also solve the linked ticket').click();
    await h.see('Solved 1.');
    expect(getTicket(ctx, report.id).status).toBe('solved');
    expect(ticketMessages(ctx, report.id).map((m) => m.body)).toEqual(['It works again.']);
    await button(`Unlink #${String(report.number)}`).click();
    await h.see('Same problem');
    expect(getTicket(ctx, report.id).problemId).toBeNull();
    expect(h.errors).toEqual([]);
  }, 60_000);

  it('closed days: add and remove', async () => {
    await h.go('targets', 'Response targets');
    await h.see('No closed days yet.');
    await h.see(/business hours are not set/);
    await h.page.getByLabel('Closed on').fill('2099-12-25');
    await h.page.getByLabel('Why you are closed').fill('Christmas Day');
    await button('Add closed day').click();
    await h.page.locator('strong').filter({ hasText: '25' }).waitFor();
    expect(getSettings(h.app.ctx)?.closedDays).toEqual([
      { date: '2099-12-25', name: 'Christmas Day' },
    ]);
    await h.shot('closed-days');
    await button('Remove Christmas Day').click();
    await h.see('No closed days yet.');
    expect(h.errors).toEqual([]);
  }, 60_000);
});
