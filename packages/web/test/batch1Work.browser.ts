import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createContact,
  createDeal,
  createInvoice,
  createTicket,
  createUser,
  defineCustomField,
  ensureDefaultPipeline,
  getContact,
  getDeal,
  getOwnFields,
  getTask,
  issueInvoice,
  listSegments,
  listTasks,
  listUsers,
  recordPayment,
  saveSettings,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

let h: Harness;
let kim: string;
beforeAll(async () => {
  h = await startHarness();
  saveSettings(h.app.ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High Street',
    timezone: 'Europe/London',
  });
  await h.page.goto(`${h.app.url}/?again`); // the screens learn the business's time zone
  kim = createUser(h.app.ctx, {
    email: 'kim@bloom.example',
    name: 'Kim',
    role: 'staff',
    password: 'correct horse battery',
  }).id;
}, 120_000);
afterAll(() => h.close());

const button = (name: string | RegExp) => h.page.getByRole('button', { name });
const taskCalled = (title: string) => {
  const t = listTasks(h.app.ctx, { limit: 500 }).items.find((x) => x.title === title);
  if (t === undefined) throw new Error(`No task called ${title}`);
  return t;
};

it('gives a task a kind, a person, own fields, steps and something to wait for', async () => {
  const { page, go, see, app } = h;
  await go('fields', 'Fields');
  await page.getByLabel('Record type').selectOption({ label: 'Tasks' });
  await page.getByLabel('Field name').fill('Room');
  await button('Add field').click();
  await see('room');

  await go('tasks', 'Tasks');
  await page.getByText('Change the kinds of task').click();
  await page.getByLabel('Kinds of task, with a comma between them').fill('Visit, Sample');
  await button('Save kinds').click();
  await page
    .getByLabel('Kind of task')
    .locator('option')
    .filter({ hasText: 'Sample' })
    .waitFor({ state: 'attached' });
  await page.getByLabel('New task').fill('Send sample');
  await page.getByLabel('Kind of task').selectOption('Sample');
  await page.getByLabel('Who does it').selectOption(kim);
  await button('Add task').click();
  await see('Send sample');
  expect(taskCalled('Send sample')).toMatchObject({ type: 'Sample', ownerId: kim });
  await page.getByLabel('New task').fill('Close order');
  await button('Add task').click();
  await button('Details of Close order').click();
  await page.getByLabel('Room').fill('12b');
  await page.getByLabel('Remind them at').fill('2030-07-01T10:00');
  await button('Save task').click();
  await button('Save task').waitFor({ state: 'hidden' });
  // Ten in the morning in London, in summer.
  expect(getTask(app.ctx, taskCalled('Close order').id)).toMatchObject({
    custom: { room: '12b' },
    remindAt: '2030-07-01T09:00:00.000Z',
  });

  await button('Details of Close order').click();
  await page.getByLabel('New step of Close order').fill('Check price');
  await button('Add step').click();
  await see('0 of 1 steps');
  await page.getByLabel('Wait for a task').selectOption({ label: 'Send sample' });
  await see('waits for Send sample');
  await h.shot('task-details');
  await page.getByLabel('Done: Close order').click();
  await see(/first/);
  await page.getByLabel('Step done: Check price').click();
  await see('1 of 1 steps');
  await page.getByLabel('Done: Send sample').click();
  await page.getByText('waits for Send sample').waitFor({ state: 'hidden' });
  await page.getByLabel('Done: Close order').click();
  await see('Nothing to do.');
  expect(h.errors).toEqual([]);
});

it('starts a project from a template', async () => {
  const { page, go, see } = h;
  await go('projects', 'Projects');
  await button('New template').click();
  await page.getByLabel('Template name').fill('Garden job');
  await page.getByLabel('Task 1 title').fill('Dig');
  await page.getByLabel('Task 1 days after the start').fill('2');
  await button('Add a task to it').click();
  await page.getByLabel('Task 2 title').fill('Plant');
  await page.getByLabel('Task 2 waits for').selectOption({ label: 'Dig' });
  await h.shot('project-template');
  await button('Save template').click();
  await see('2 tasks');
  await button('New project').click();
  await page.getByLabel('Start from a template').selectOption({ label: 'Garden job' });
  await page.getByLabel('Name', { exact: true }).fill('Smith garden');
  await page.getByLabel('Starts on').fill('2030-03-01');
  await button('Create project').click();
  await see('waits for Dig');
  await see(/due Mar 3, 2030/);
  await page.getByText('Use these tasks again for other projects').click();
  await page.getByLabel('Template name').fill('Smith style');
  await button('Save as template').click();
  await see(/Saved “Smith style”/);
  await h.shot('project-from-template');
  expect(h.errors).toEqual([]);
});

it('sets time away with a stand-in, and a time zone the screens follow', async () => {
  const { page, go, see, app } = h;
  const sam = listUsers(app.ctx).find((u) => u.name === 'Sam')?.id ?? '';
  await go('team', 'Team');
  await page.getByLabel('Whose time away').selectOption(kim);
  await page.getByLabel('First day away').fill('2020-01-01');
  await page.getByLabel('Last day away').fill('2035-01-05');
  await page.getByLabel('Who stands in').selectOption(sam);
  await button('Save time away').click();
  await see(/away until Jan 5, 2035/);
  await h.shot('team-away');
  await go('tasks', 'Tasks');
  await page.getByLabel('New task').fill('Cover this');
  await page.getByLabel('Who does it').selectOption(kim);
  await button('Add task').click();
  await see('Cover this');
  expect(taskCalled('Cover this').ownerId).toBe(sam);

  await go('team', 'Team');
  await page.getByLabel(/^Time zone/).selectOption('Asia/Tokyo');
  await button('Save time zone').click();
  await page.waitForTimeout(500);
  await go('tasks', 'Tasks');
  await button('Details of Cover this').click();
  await page.getByLabel('To be done by').fill('2030-07-01T10:00');
  await button('Save task').click();
  await button('Save task').waitFor({ state: 'hidden' });
  expect(taskCalled('Cover this').dueAt).toBe('2030-07-01T01:00:00.000Z');
  await button('Details of Cover this').click();
  expect(await page.getByLabel('To be done by').inputValue()).toBe('2030-07-01T10:00');

  await go('team', 'Team');
  await page.getByLabel(/^Time zone/).selectOption('');
  await button('Save time zone').click();
  await page.getByLabel('Whose time away').selectOption(kim);
  await button('Not away after all').click();
  await button('Not away after all').waitFor({ state: 'hidden' });
  expect(h.errors).toEqual([]);
});

it('flags deals with no next step and names who won a lost deal', async () => {
  const { page, go, see, app } = h;
  const stages = ensureDefaultPipeline(app.ctx).stages;
  const open = stages.find((s) => s.outcome === 'open')?.id ?? '';
  const ann = createContact(app.ctx, { email: 'ann@x.example', firstName: 'Ann' });
  const deal = createDeal(app.ctx, {
    name: 'Big garden',
    stageId: open,
    amount: 500,
    contactId: ann.id,
  });
  await go('deals', 'Deals');
  await see('1 open deal has no next step');
  await page.getByText('1 open deal has no next step').click();
  await h.shot('deals-no-next-step');
  await page.getByText(/^Filter and sort/).click();
  await page.getByLabel('Closing in').selectOption('next_quarter');
  await page.getByLabel('Pick Big garden').waitFor({ state: 'hidden' });

  await go(`deals/${deal.id}`, 'Big garden');
  await see('no next step');
  await page.getByLabel('New task').fill('Ring Ann');
  await button(/^Add$/).nth(1).click();
  await page.getByText('no next step').waitFor({ state: 'hidden' });
  await page.getByLabel('Competitor on this deal').fill('Rival Ltd');
  await button('Save competitor').click();
  await page.waitForTimeout(300);
  expect(getDeal(app.ctx, deal.id).competitor).toBe('Rival Ltd');
  await h.shot('deal-competitor');
  await page.getByLabel('Change stage').selectOption({ label: 'Lost' });
  await page.getByLabel('Reason').selectOption('other');
  await page.getByLabel('In your own words').fill('Cheaper there');
  expect(await page.getByLabel(/Who did they choose/).inputValue()).toBe('Rival Ltd');
  await button('Mark as lost').click();
  await see('Cheaper there');
  await go('reports', 'Reports');
  await see('Rival Ltd');
  await see('Cheaper there (1)');
  expect(h.errors).toEqual([]);
});

it('shows own fields on tickets and calls, and what a customer has been worth', async () => {
  const { page, go, see, app } = h;
  for (const objectType of ['ticket', 'activity', 'invoice'] as const) {
    defineCustomField(app.ctx, { objectType, key: 'site', label: 'Site', type: 'text' });
  }
  const bea = createContact(app.ctx, { email: 'bea@x.example', firstName: 'Bea' });
  const ticket = createTicket(app.ctx, { subject: 'Leak', body: 'Hi', contactId: bea.id });
  await go(`tickets/${ticket.id}`, /Leak/);
  await page.getByLabel('Site').fill('North');
  await button('Save fields').click();
  await see('Saved.');
  expect(getOwnFields(app.ctx, 'ticket', ticket.id)).toEqual({ site: 'North' });
  await h.shot('ticket-own-fields');

  const invoice = createInvoice(app.ctx, {
    contactId: bea.id,
    currency: 'USD',
    lines: [{ name: 'Chair', quantity: 1, unitPrice: 40 }],
  });
  issueInvoice(app.ctx, invoice.id);
  recordPayment(app.ctx, invoice.id, { amount: 40, method: 'cash' });
  await go(`money/${invoice.id}`, /INV/);
  await see('Your own fields');
  await go(`contacts/${bea.id}`, 'Bea');
  await see('Worth so far');
  await page.getByLabel('Site').fill('South');
  await button('Log it').click();
  await see('Logged the call.');
  await page.locator('.timeline').getByText('South').waitFor();
  await h.shot('contact-worth');
  expect(getContact(app.ctx, bea.id).firstName).toBe('Bea');
  expect(h.errors).toEqual([]);
});

it('builds a list with a named period and with two fields compared', async () => {
  const { page, go, app } = h;
  await go('lists', 'Lists');
  await button('New list').click();
  await page.getByLabel('List name').fill('New this quarter');
  await page.getByLabel('Field 1').selectOption({ label: 'Added' });
  await page.getByLabel('Test 1').selectOption('in_period');
  await page.getByLabel('Value 1').selectOption('this_quarter');
  await button('Add a rule').click();
  await page.getByLabel('Field 2').selectOption({ label: 'Last changed' });
  await page.getByLabel('Test 2').selectOption('after');
  await page.getByLabel('Compare 2 with').selectOption({ label: 'their “Added”' });
  await h.shot('list-rules');
  await button(/^(Save|Create).*list$/).click();
  await page.getByText('New this quarter').first().waitFor();
  expect(listSegments(app.ctx).find((s) => s.name === 'New this quarter')?.filter).toEqual({
    all: [
      { field: 'createdAt', op: 'in_period', value: 'this_quarter' },
      { field: 'updatedAt', op: 'after', otherField: 'createdAt' },
    ],
  });

  await go('fields', 'Fields');
  for (const name of ['Start', 'End']) {
    await page.getByLabel('Field name').fill(name);
    await page.getByLabel('Kind').selectOption('date');
    await button('Add field').click();
    await page.getByText(name.toLowerCase(), { exact: true }).waitFor();
  }
  await page.getByLabel('Field name').fill('Work days');
  await page.getByLabel('Kind').selectOption('calculated');
  await button('Working days between two dates').click();
  await h.shot('field-workdays');
  await button('Add field').click();
  await h.see(/calculated: workdays/);
  expect(h.errors).toEqual([]);
});

it('compares a report, saves it as files, emails it, and sets goals', async () => {
  const { page, go, see } = h;
  await go('reports', 'Reports');
  await page.getByLabel('Compare with the period before').check();
  await button('Run report').click();
  await see('The one before');
  for (const [name, end] of [
    ['Spreadsheet', 'csv'],
    ['PDF', 'pdf'],
  ] as const) {
    const [file] = await Promise.all([page.waitForEvent('download'), button(name).click()]);
    expect(file.suggestedFilename().endsWith(`.${end}`)).toBe(true);
  }
  await page.getByLabel('Report name').fill('Where people come from');
  await button('Save report').click();
  await button('Email a report').click();
  await page.getByRole('checkbox', { name: 'Kim' }).check();
  await h.shot('report-email');
  await button('Start emailing').click();
  await see(/every Monday at 08:00/);
  await see(/Sam, Kim|Kim, Sam/);

  await page.getByLabel('How many', { exact: true }).fill('4');
  await button('Add goal').click();
  await see('1 of 4 (25%)');
  await see('Leaderboard');
  await h.shot('reports');
  await button('Stop emailing Where people come from').click();
  await see(/None yet\. SAM can email/);
  expect(h.errors).toEqual([]);
});
