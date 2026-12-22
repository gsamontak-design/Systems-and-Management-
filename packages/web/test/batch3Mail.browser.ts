import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  builtInActions,
  createContact,
  createTemplate,
  createUser,
  createWorkflow,
  listMailboxes,
  logMail,
  neverSaveList,
  registerEmailActions,
  saveMail,
  saveSettings,
  setWorkflowStatus,
  type OutgoingEmail,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

const sent: OutgoingEmail[] = [];
let h: Harness;
beforeAll(async () => {
  h = await startHarness({
    deps: {
      makeSmtp: () => ({
        send: (e) => {
          sent.push(e);
          return Promise.resolve({ providerMessageId: 'p' });
        },
        verify: () => Promise.resolve(),
        close: () => undefined,
      }),
    },
  });
  saveSettings(h.app.ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
}, 120_000);
afterAll(() => h.close());

const button = (name: string | RegExp) => h.page.getByRole('button', { name, exact: true });

const write = (n: string, from: string, subject: string, text: string) =>
  saveMail(
    h.app.ctx,
    {
      messageId: `<${n}@mail.example>`,
      refs: [],
      from,
      to: ['hi@bloom.example'],
      cc: ['partner@mail.example'],
      subject,
      text,
      at: h.app.ctx.now(),
    },
    { sent: false, fresh: true, mailboxId: 'main' },
  );

it('connects mailboxes and chooses what is saved', async () => {
  const { page, go, see, shot, app } = h;
  await go('settings', /.*/);
  await button('Connect mailbox').click();
  await page.getByLabel('Email address').fill('hi@bloom.example');
  await page.getByLabel('App password').fill('secret');
  await button('Connect mailbox').click();
  const main = page.getByRole('form', { name: 'Mailbox Main mailbox' });
  await main.getByLabel(/^Save email with contacts/).check();
  await main.getByLabel('How far back to read').selectOption('90');
  await main.getByRole('button', { name: 'Save mailbox' }).click();
  await main
    .getByLabel('How far back to read')
    .locator('option')
    .filter({ hasText: 'as now' })
    .waitFor({ state: 'attached' });
  await button('Add another mailbox').click();
  await page.getByLabel('Email address').fill('weddings@bloom.example');
  await page.getByLabel('App password').fill('secret');
  await button('Connect this mailbox').click();
  const second = page.getByRole('form', { name: 'Mailbox weddings@bloom.example' });
  await second.getByLabel('What you call it').fill('Weddings');
  await second.getByRole('button', { name: 'Save mailbox' }).click();
  await page.getByRole('form', { name: 'Mailbox Weddings' }).waitFor();
  await page.getByLabel(/^Never save email/).fill('clinic.example');
  await button('Save private addresses').click();
  await see('Saved.');
  await shot('mail-settings');
  expect(neverSaveList(app.ctx)).toEqual(['clinic.example']);
  expect(listMailboxes(app.ctx)).toMatchObject([
    { id: 'main', isDefault: true, saveFrom: expect.any(String) as unknown },
    { name: 'Weddings', saveFrom: null },
  ]);
});

it('works through the team inbox: read, note, assign, answer, ticket', async () => {
  const { page, go, see, shot, app } = h;
  createContact(app.ctx, { email: 'ann@mail.example', firstName: 'Ann', lastName: 'Lee' });
  createContact(app.ctx, { email: 'bob@mail.example', firstName: 'Bob' });
  write('a', 'ann@mail.example', 'Roses for Friday', 'Do you have roses?\n\n> Our winter offer');
  write('b', 'bob@mail.example', 'Broken vase', 'It came broken.');
  await go('tickets', 'Support');
  await page.getByRole('link', { name: 'Team inbox', exact: true }).first().click();
  await go('inbox', 'Team inbox');
  await see('Roses for Friday');
  await shot('mail-inbox');
  await page.getByRole('link', { name: /Roses for Friday/ }).click();
  await see('Do you have roses?');
  await page.getByLabel('Who answers').selectOption({ label: 'Sam (me)' });
  await page.getByLabel('Internal note').check();
  await page.getByLabel('Your note').fill('We have 20 left');
  await button('Save note').click();
  await see(/Internal note by Sam/);
  await page.getByLabel(/^Answer to/).check();
  await page.getByLabel('Your answer').fill('Yes, we do!');
  await button('Add everyone on the last email').click();
  await shot('mail-conversation');
  await button('Send and mark as done').click();
  await see('Yes, we do!');
  await button('Open again').waitFor();
  expect(sent.at(-1)).toMatchObject({ to: 'ann@mail.example', cc: ['partner@mail.example'] });

  await go('inbox', 'Team inbox');
  await page.getByLabel('Search the inbox').fill('vase');
  await button('Search').click();
  await page.getByRole('link', { name: /Broken vase/ }).click();
  await see('It came broken.');
  await button('Make a ticket').click();
  await page.locator('h1').filter({ hasText: 'Broken vase' }).waitFor();
  await see('It came broken.');
});

it('asks before saving email nobody vouched for', async () => {
  const { page, go, see, shot, app } = h;
  logMail(
    app.ctx,
    {
      messageId: '<log@x>',
      refs: [],
      from: 'sam@bloom.example',
      to: ['hi+log@bloom.example'],
      cc: [],
      subject: 'Fwd: Order',
      text: 'From: cara@mail.example\nSubject: Order\n\nTwo dozen please',
      at: app.ctx.now(),
    },
    { checked: false },
  );
  await go('tickets', 'Support');
  await go('inbox', 'Team inbox');
  await see('Email to check before it is saved');
  await shot('mail-held');
  await button('Save it').click();
  await page.getByText('Email to check before it is saved').waitFor({ state: 'detached' });
  const cara = app.ctx.db
    .prepare("SELECT id FROM contacts WHERE email = 'cara@mail.example'")
    .pluck()
    .get() as string;
  await go(`contacts/${cara}`, /cara/);
  await see(/they wrote/);
  await shot('mail-timeline');
});

it("starts a sequence in a colleague's name", async () => {
  const { page, go, see, shot, app } = h;
  const { ctx } = app;
  createUser(ctx, {
    email: 'kim@bloom.example',
    name: 'Kim',
    role: 'staff',
    password: 'correct horse battery',
  });
  const t = createTemplate(ctx, { name: 'T', subject: 'Hello', body: 'Hi', kind: 'transactional' });
  const registry = registerEmailActions(builtInActions(), {
    send: () => Promise.reject(new Error()),
  });
  const wf = createWorkflow(ctx, registry, {
    name: 'Follow up',
    definition: {
      trigger: { type: 'manual' },
      entry: 'a',
      nodes: [
        { id: 'a', type: 'action', action: 'send_email', params: { templateId: t.id }, next: null },
      ],
    },
  });
  setWorkflowStatus(ctx, registry, wf.id, 'active');
  const dan = createContact(ctx, { email: 'dan@mail.example', firstName: 'Dan' });
  await go('tickets', 'Support'); // a contact page that was open keeps its list of automations
  await go(`contacts/${dan.id}`, /Dan/);
  await page.getByLabel('Automation to start').selectOption({ label: 'Follow up' });
  await page.getByLabel('Its emails come from').selectOption({ label: 'Kim' });
  await page.getByLabel('Copy each email to (optional)').fill('boss@else.example');
  await see(/Signed by Kim/);
  await shot('mail-sequence');
  await button('Start').click();
  await expect
    .poll(() => sent.find((e) => e.to === 'dan@mail.example'), { timeout: 10_000 })
    .toMatchObject({ from: { name: 'Kim' }, cc: ['boss@else.example'] });
});

it('fits a phone', async () => {
  const { page, go, see, shot, errors } = h;
  await page.setViewportSize({ width: 390, height: 844 });
  const wide = () => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  await go('inbox', 'Team inbox');
  await page.getByLabel('Show conversations').selectOption('');
  await see('Roses for Friday');
  expect(await wide()).toBe(false);
  await shot('mail-phone-inbox');
  await page.getByRole('link', { name: /Roses for Friday/ }).click();
  await see('Do you have roses?');
  expect(await wide()).toBe(false);
  await shot('mail-phone-conversation');
  await go('settings', /.*/);
  await see('Your mailboxes');
  expect(await wide()).toBe(false);
  await shot('mail-phone-settings');
  expect(errors).toEqual([]);
});
