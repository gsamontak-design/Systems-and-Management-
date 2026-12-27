import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createAsset,
  createContact,
  createProject,
  createTask,
  createTicket,
  createUser,
  defineCustomField,
  getTask,
  getTicket,
  listFieldJobs,
  readTicketMood,
  replyToTicket,
  saveSettings,
  setPlace,
  ticketPresence,
  updateTicket,
  type ChatModel,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

let h: Harness;
/** The codes that went out by email. */
const mail: string[] = [];
let answer: unknown = {};
const model: ChatModel = {
  name: 'fake',
  chat: () =>
    Promise.resolve({
      content: typeof answer === 'string' ? answer : JSON.stringify(answer),
      toolCalls: [],
    }),
};
beforeAll(async () => {
  h = await startHarness({
    model,
    deps: {
      makeSmtp: () => ({
        send: (m: { text: string }) => {
          mail.push(m.text);
          return Promise.resolve({ providerMessageId: 'p1' });
        },
        verify: () => Promise.resolve(),
        close: () => undefined,
      }),
    },
  });
}, 120_000);
afterAll(() => h.close());

const button = (name: string | RegExp) => h.page.getByRole('button', { name });
/** On a phone no page may be wider than the screen. */
const fitsPhone = async (name: string) => {
  await h.page.setViewportSize({ width: 390, height: 844 });
  await h.page.waitForTimeout(200);
  await h.shot(`${name}-phone`);
  const wide = await h.page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  await h.page.setViewportSize({ width: 1400, height: 900 });
  expect(wide, `${name} is wider than a phone`).toBeLessThanOrEqual(0);
};
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

it('keeps kinds of ticket with their own details, plans and views', async () => {
  const { app, go, page, see, shot } = h;
  defineCustomField(app.ctx, {
    objectType: 'ticket',
    key: 'serial',
    label: 'Serial number',
    type: 'text',
  });
  await go('ticket-kinds', 'Kinds of ticket');
  await button('New kind').click();
  await page.getByLabel('Name of the kind').fill('Repair');
  await page.getByLabel('Ask for Serial number').check();
  await page.getByLabel('Serial number is needed before it is solved').check();
  await button('Save kind').click();
  await see('Serial number (needed)');
  await button('New rule').click();
  await shot('kinds');
  await fitsPhone('kinds');

  await go('tickets', 'Support');
  await page.getByLabel('New ticket subject').fill('Heater broken');
  await page.getByLabel('Kind of ticket').selectOption({ label: 'Repair' });
  await button('Open ticket').click();
  await page.getByRole('link', { name: 'Heater broken' }).click();
  await see('Your own fields');
  await page.getByLabel('Answer', { exact: true }).fill('Fixed');
  await page.getByLabel('Then mark as').selectOption('solved');
  await button('Send answer').click();
  await see('Before this is solved, fill in: Serial number');
  await page.getByLabel(/Serial number/).fill('A-1');
  await button('Save fields').click();
  await see('Saved.');
  await button('Send answer').click();
  await see('Saved (no way to reach the customer is set up).');

  await go('tickets', 'Support');
  await page.getByText(/^Filter and sort/).click();
  await page.getByLabel('Only this priority').selectOption('urgent');
  await see('No tickets like this.');
  await page.getByLabel('Call this view').fill('Urgent ones');
  await button('Save view').click();
  await page.getByLabel('Saved view').locator('option').filter({ hasText: 'Urgent ones' }).waitFor({
    state: 'attached',
  });
  await shot('ticket-views');
  await fitsPhone('ticket-views');
});

it('shows who else is here and stops an answer when a colleague was faster', async () => {
  const { app, go, page, see, shot } = h;
  const kim = createUser(app.ctx, {
    email: 'kim@bloom.example',
    name: 'Kim',
    role: 'owner',
    password: 'correct horse battery',
  });
  const t = createTicket(app.ctx, { subject: 'Late parcel', channel: 'manual' });
  ticketPresence(app.ctx, t.id, kim, true);
  await go(`tickets/${t.id}`, /Late parcel/);
  await see('Kim is writing an answer here right now.');
  await page.getByLabel('Answer', { exact: true }).fill('On its way');
  replyToTicket(app.ctx, t.id, { body: 'It comes today', author: 'Kim' });
  await button('Send answer').click();
  await see(/Kim answered this customer while you were writing/);
  await shot('collision');
  await button('Send anyway').click();
  await see('Saved (no way to reach the customer is set up).');
});

it('opens a ticket from equipment, checks a caller and plans a visit', async () => {
  const { app, go, page, see, shot } = h;
  saveSettings(app.ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hello@bloom.example',
    postalAddress: '1 Market St',
  });
  const ann = createContact(app.ctx, { firstName: 'Ann', email: 'ann@mail.example' });
  const boiler = createAsset(app.ctx, { name: 'Boiler', kind: 'Boiler', contactId: ann.id });
  await go(`equipment/${boiler.id}`, 'Boiler');
  await button('Open a ticket').click();
  await page.locator('h1').filter({ hasText: 'Problem with Boiler' }).waitFor();
  await see('Is it really them?');
  // No mailbox yet: a plain sentence, and nothing counted.
  await button('Email a code to ann@mail.example').click();
  await see(/Connect/);
  await button('Set a question for when no code can be sent').click();
  await page.getByLabel('A question the customer chose').fill('First pet?');
  await page.getByLabel('Their answer').fill('Tibbles');
  await button('Save question').click();
  await button('Ask their question').click();
  await page.getByLabel('First pet?').fill('Rex');
  await button('Check it').click();
  await see('2 tries left. The check ends after 10 minutes.');
  await shot('caller-check');
  await page.getByLabel('First pet?').fill('tibbles');
  await button('Check it').click();
  await see('Right: it is them');

  await button('Plan a visit to them').click();
  await button('Save visit').click();
  await page.getByRole('link', { name: 'Problem with Boiler', exact: true }).waitFor();
  await fitsPhone('ticket');
  await page.getByRole('link', { name: 'Problem with Boiler', exact: true }).click();
  await see('Finish the visit');
  await page.getByLabel('Add a photo (up to 10 MB)').setInputFiles({
    name: 'after.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    ),
  });
  await button('Show after.png').click();
  await page.locator('img.visit-photo').waitFor();
  await page.getByLabel('What was done').fill('New valve');
  await page.getByLabel(/^Name of the customer who signs/).fill('Ann');
  await page.getByRole('img', { name: 'Sheet to sign on' }).scrollIntoViewIfNeeded();
  const sheet = await page.getByRole('img', { name: 'Sheet to sign on' }).boundingBox();
  if (sheet === null) throw new Error('no sheet');
  await page.mouse.move(sheet.x + 40, sheet.y + 40);
  await page.mouse.down();
  await page.mouse.move(sheet.x + 200, sheet.y + 90, { steps: 5 });
  await page.mouse.up();
  await shot('visit-sign');
  await fitsPhone('visit');
  await button('Sign and finish').click();
  await see('Done and signed');
  await page.getByRole('img', { name: 'The signature' }).waitFor();
  await shot('visit-signed');
  expect(listFieldJobs(app.ctx, {})[0]?.signedDrawing).toMatch(/^\d+,\d+ /);
});

it('puts the visits of a day in a short order on a drawn map', async () => {
  const { app, go, page, see, shot } = h;
  const people = (
    [
      ['West', -0.3],
      ['East', 0.1],
      ['Middle', -0.1],
    ] as const
  ).map(([name, lng]) => {
    const c = createContact(app.ctx, { firstName: name });
    setPlace(app.ctx, { type: 'contact', id: c.id, text: `51.5, ${String(lng)}` });
    return { name, id: c.id };
  });
  await go('visits', 'Visits');
  await page.getByLabel('Day', { exact: true }).fill('2030-05-06');
  for (const { name, id } of people) {
    await button('Plan a visit').click();
    await page.getByLabel('What needs doing').fill(`Fix ${name}`);
    await page.getByLabel(/^Person/).selectOption(id);
    await button('Save visit').click();
    await page.getByRole('link', { name: `Fix ${name}` }).waitFor();
  }
  const order = () => listFieldJobs(app.ctx, { day: '2030-05-06' }).map((j) => j.title);
  expect(order()).toEqual(['Fix West', 'Fix East', 'Fix Middle']);
  await button('Work out a short order').click();
  await see(/^Order saved/);
  expect(order()[1]).toBe('Fix Middle');
  await see(/in straight lines\. Roads are longer/);
  await shot('visits');
  await fitsPhone('visits');
  const [first] = order();
  await button(`${first ?? ''}: later`).click();
  await page.waitForTimeout(500);
  expect(order()[1]).toBe(first);
});

it('lets the AI guess and propose, and a person decide', async () => {
  const { app, go, page, see, shot } = h;
  answer = { mood: 'angry', intent: 'cancel' };
  const make = (subject: string) =>
    createTicket(app.ctx, { subject, channel: 'email', body: `${subject}. Ann, ann@mail.example` });
  const a = make('Login page is blank');
  await go('tickets', 'Support');
  await page.getByLabel(/Let the AI guess how customers feel/).check();
  await page.waitForTimeout(500);
  // The background would take its next turn in half a minute; this is the same work.
  await readTicketMood(app.ctx, model, a.id);
  await go('projects', 'Projects');
  await go('tickets', 'Support');
  await see(/seems angry, may want to cancel/);
  await go(`tickets/${a.id}`, /Login page is blank/);
  await see('It can be wrong.');
  await button('Not right').click();
  await page.getByText('It can be wrong.').waitFor({ state: 'detached' });
  const b = make('White login page');
  await go('tickets', 'Support');
  answer = { groups: [{ about: 'Blank login page', tickets: [a.number, b.number] }] };
  await button('Find tickets about the same problem').click();
  await see('Blank login page');
  await shot('groups');
  await fitsPhone('groups');
  await button('Link the ticked ones').click();
  await page.waitForTimeout(500);
  expect(getTicket(app.ctx, b.id).problemId).toBe(a.id);

  replyToTicket(app.ctx, a.id, { body: 'Reload the page', author: 'Kim' });
  updateTicket(app.ctx, a.id, { status: 'solved' });
  answer = 'Title: Why is my login page blank?\n\nAnn saw a blank page.\n\n1. Reload the page.';
  await go(`tickets/${a.id}`, /Login page is blank/);
  await button('Draft a help article with AI').click();
  await see(/SAM took out the names/);
  await shot('article');
  await button('Save as a draft').click();
  await page.locator('h1').filter({ hasText: 'Why is my login page blank?' }).waitFor();
});

it('leads a major problem and looks back on it', async () => {
  const { app, go, page, see, shot } = h;
  const t = createTicket(app.ctx, { subject: 'All sites down', channel: 'manual' });
  await go(`tickets/${t.id}`, /All sites down/);
  await button('This is a major problem…').click();
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await see('Going on now');
  await page.getByLabel('Update on the problem').fill('We are looking');
  await page.getByLabel('Put these words on your public status page too').check();
  await page.getByLabel('Public name of the problem').fill('Sites down');
  await button('Add update').first().click();
  await see(/not online yet/);
  await go('tickets', 'Support');
  await see('Major problems');
  await go(`tickets/${t.id}`, /All sites down/);
  await page.getByLabel('Update on the problem').fill('Fixed');
  await page.getByLabel('Put these words on your public status page too').check();
  await button('Add update: it is over').click();
  await page.getByLabel('Why it happened').fill('Full disk');
  await page.getByLabel('What went well').fill('Fast');
  await page.getByLabel(/^What we change/).fill('An alarm');
  await shot('major');
  await fitsPhone('major');
  await button('Save the look back').click();
  await see(/Looked back on/);
});

it('claims a journey at the rate the owner set', async () => {
  const { go, page, see, shot } = h;
  await go('expenses', 'Expenses');
  await button('Claim a journey').click();
  await page.getByLabel('You pay (in your own currency)').fill('0.5');
  await button('Save rate').click();
  await page.getByLabel('From', { exact: true }).nth(1).fill('Shop');
  await page.getByLabel('To', { exact: true }).nth(1).fill('Ann');
  await page.getByLabel(/^How many miles/).fill('12.5');
  await shot('mileage');
  await fitsPhone('mileage');
  await button('Save journey').click();
  await see(/Shop to Ann, 12.5 miles at 0.5/);
  await button('Edit').click();
  await page.getByLabel('Distance in miles').fill('20');
  await button('Save distance').click();
  await see(/Shop to Ann, 20 miles/);
  await see(/10\.00/);
});

it('moves tasks on the timeline by keyboard and by date', async () => {
  const { app, go, page, see, shot } = h;
  const p = createProject(app.ctx, { name: 'Garden', startsOn: inDays(1), dueOn: inDays(20) });
  const dig = createTask(app.ctx, { title: 'Dig', projectId: p.id });
  const plant = createTask(app.ctx, { title: 'Plant', projectId: p.id, waitsFor: [dig.id] });
  await go(`projects/${p.id}`, 'Garden');
  await button('Show timeline').click();
  await button('Plant: no dates yet').click();
  await see('Waits for');
  await page.getByLabel('Starts on').fill(inDays(3));
  await page.getByLabel('Due on').fill(inDays(5));
  await button('Save dates').click();
  const bar = button(/^Plant: .* to /);
  await bar.waitFor();
  await bar.press('ArrowRight');
  await bar.press('Shift+ArrowRight');
  await see(/Enter saves, Escape puts it back/);
  await shot('timeline');
  await bar.press('Enter');
  await see(/^Click a bar to change its dates/);
  await expect
    .poll(() => getTask(app.ctx, plant.id).dueAt?.slice(0, 10), { timeout: 5000 })
    .toBe(inDays(7));
  await bar.press('ArrowLeft');
  await bar.press('Escape');
  await see(/^Click a bar to change its dates/);
  await fitsPhone('timeline');
  await go('projects', 'Projects');
  await button('Show timeline').click();
  await button(/^Garden: .* to /).waitFor();
  await shot('timeline-projects');
});

it('leaves no errors in the console', () => {
  expect(h.errors).toEqual([]);
  expect(mail).toEqual([]);
});
