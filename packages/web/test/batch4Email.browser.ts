import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addToList,
  createContact,
  createDeal,
  createForm,
  createHandPickedList,
  createInvoice,
  createProduct,
  createTemplate,
  createTopic,
  defineCustomField,
  issueInvoice,
  recordEvent,
  saveSettings,
  type OutgoingEmail,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

let h: Harness;
let ann: string;
let deals: string;
let wedding: string;
const sent: OutgoingEmail[] = [];

beforeAll(async () => {
  h = await startHarness({
    deps: {
      makeSmtp: () => ({
        send: (e: OutgoingEmail) => {
          sent.push(e);
          return Promise.resolve({ providerMessageId: 'p' });
        },
        verify: () => Promise.resolve(),
        close: () => undefined,
      }),
    },
  });
  const { ctx } = h.app;
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    publicBaseUrl: 'https://go.bloom.example',
  });
  ann = createContact(ctx, { firstName: 'Ann', email: 'ann@x.example' }).id;
  const list = createHandPickedList(ctx, { name: 'Regulars' });
  addToList(ctx, { id: list.id, contactIds: [ann] });
  defineCustomField(ctx, { objectType: 'contact', key: 'page', label: 'Own page', type: 'text' });
  wedding = createDeal(ctx, { name: 'Wedding', contactId: ann }).id;
  createDeal(ctx, { name: 'Party', contactId: ann });
  deals = createTemplate(ctx, {
    name: 'About your deal',
    subject: 'ACT NOW FRIEND!!',
    body: 'Hi {{firstName | there}}, about {{deal.name}}.\n\n>> [See it](https://bloom.example)',
    kind: 'transactional',
  }).id;
  createForm(ctx, {
    id: 'signup',
    name: 'Sign up',
    fields: [{ key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' }],
  });
  const tulips = createProduct(ctx, { name: 'Tulips', unitPrice: 12 });
  for (const n of ['b', 'c']) {
    const c = createContact(ctx, { email: `${n}@x.example` });
    const inv = createInvoice(ctx, {
      contactId: c.id,
      lines: [{ productId: tulips.id, quantity: 1 }],
    });
    issueInvoice(ctx, inv.id);
  }
  createTopic(ctx, { name: 'News' });
  await h.app.background.connections.saveMailbox(ctx, {
    preset: 'gmail',
    user: 'hi@bloom.example',
    password: 'pw',
  });
}, 120_000);
afterAll(async () => {
  await h.close();
});

const field = (name: string | RegExp, exact = true) => h.page.getByLabel(name, { exact });
const button = (name: string | RegExp) => h.page.getByRole('button', { name, exact: true });
/** Nothing may stick out at the side on a phone. */
async function fitsPhone(name: string) {
  await h.page.setViewportSize({ width: 390, height: 800 });
  await h.shot(`${name}-phone`);
  expect(await h.page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThan(400);
  await h.page.setViewportSize({ width: 1400, height: 900 });
}

const inbox = () =>
  h.page.evaluate(() => {
    document.querySelector('iframe[title="Inbox preview"]')?.scrollIntoView({ block: 'center' });
  });

describe('email marketing', () => {
  it('writes an email with a saved block, suggestions and a personal link', async () => {
    const { see } = h;
    await h.go('emails', 'Marketing');
    await button('New email').click();
    await field('Name (only you see this)').fill('Spring');
    await field('Subject').fill('Spring flowers');
    await button('+ Button').click();
    await field('Block 2 button label').fill('Your page');
    await field('Block 2 button link').fill('https://bloom.example/all');
    await field('Block 2 button link from a field').selectOption('custom.page');
    expect(await field('Block 2 button link for people without one').inputValue()).toBe(
      'https://bloom.example/all',
    );
    await button('+ Text').click();
    await field('Block 3 text').fill('Ten percent off');
    await button('Save block 3 for other emails').click();
    await field('Saved block name').fill('Offer');
    await button('Save block').click();
    await field('Block 3 saved block').waitFor();
    await button('+ Suggested products').click();
    await see(/first what customers who bought the same/);
    await h.shot('email-designer');
    await button('Save email').click();
    await h.page.getByRole('heading', { name: 'Spring', exact: true }).first().waitFor();
    const body = h.app.ctx.db
      .prepare("SELECT body FROM email_templates WHERE name = 'Spring'")
      .pluck()
      .get() as string;
    expect(body).toContain('>> [Your page]({{custom.page | https://bloom.example/all}})');
    expect(body).toMatch(/:: saved \S+\n\n:: suggested 3$/);

    await h.go('emails', 'Marketing');
    await see('in Spring');
    await button('Change Offer').click();
    await field('Block 1 text').fill('Half price');
    await h.shot('saved-block');
    await button('Save everywhere').click();
    await button('Save everywhere').waitFor({ state: 'hidden' });
    await fitsPhone('emails');
  });

  it('sorts emails and forms into folders', async () => {
    await h.go('emails', 'Marketing');
    await button('New folder').click();
    await field('Folder name').fill('Weddings');
    await button('Save folder').click();
    await field('Show folder').selectOption('');
    await field('Folder for Spring').selectOption({ label: 'Weddings' });
    await field('Show folder').selectOption({ label: 'Weddings (1)' });
    await h.page.getByRole('link', { name: 'About your deal' }).waitFor({ state: 'hidden' });
    await h.shot('folders');
    await h.go('forms', 'Forms');
    await field('Folder for Sign up').selectOption({ label: 'Weddings' });
    await field('Show folder').selectOption({ label: 'Weddings (1)' });
    await fitsPhone('forms');
    await h.go('emails', 'Marketing');
    await field('Show folder').selectOption({ label: 'Weddings (1)' });
    await button('Rename folder').click();
    await field('Folder name').fill('Big days');
    await button('Save folder').click();
    await field('Show folder').selectOption({ label: 'Big days (1)' });
    await button('Delete folder').click();
    await field('Show folder').waitFor({ state: 'hidden' });
    await h.page.getByRole('link', { name: 'Spring', exact: true }).waitFor();
  });

  it('checks, previews and sends an email about one deal', async () => {
    const { see, page } = h;
    await h.go(`emails/${deals}`, 'About your deal');
    await see('The subject is nearly all capitals. Write it normally.');
    await see(/“act now”/);
    await field('Person').selectOption(ann);
    await field('Deal the email is about', false).selectOption(wedding);
    await button('Preview').click();
    await see('Uses details of the deal “Wedding”.');
    await see(/It is not a picture of the real Gmail/);
    await h.page
      .getByRole('group', { name: 'In the list of emails' })
      .filter({ hasText: 'about Wedding' })
      .waitFor();
    await inbox();
    await h.page.screenshot({ path: `${process.env.SAM_SCREENSHOTS ?? tmpdir()}/inbox-g.png` });
    await h.shot('inbox-gmail');
    await button('Outlook').click();
    await button('On a phone').click();
    await field('In dark mode').check();
    await field('Pictures off').check();
    await see(/shows them all flipped/);
    await inbox();
    await h.page.screenshot({ path: `${process.env.SAM_SCREENSHOTS ?? tmpdir()}/inbox-o.png` });
    await h.shot('inbox-outlook-dark-phone');
    await fitsPhone('email');
    await button('Send now').click();
    await see('Sent.');
    expect(sent.at(-1)?.text).toContain('about Wedding');
    expect(await page.getByText('Would not be sent').count()).toBe(0);
  });

  it('tests several subject lines, and keeps robots out of the results', async () => {
    const { see } = h;
    await h.go(`emails/${deals}`, 'About your deal');
    await field('List').selectOption({ label: 'Regulars (1)' });
    await field('Test another subject line (optional)').fill('One');
    await button('Test one more').click();
    await field('Subject line C to test').fill('Two');
    await see(/Each of the 3 subject lines goes to about/);
    await see(/the result can easily be luck/);
    await field('Test on % of the list', false).selectOption('100');
    await field('Send at the best time for each person').check();
    await see(/get it around 10:00/);
    await h.shot('subject-tests');
    const id = h.app.ctx.db
      .prepare("SELECT id FROM messages WHERE status = 'sent' LIMIT 1")
      .pluck()
      .get();
    recordEvent(h.app.ctx, {
      type: 'robot.email_opened',
      contactId: ann,
      source: 'tracking',
      properties: { messageId: id },
    });
    await h.go('emails', 'Marketing');
    await h.go(`emails/${deals}`, 'About your deal');
    await see(/Left out: 1 opened only by a program/);
  });

  it('shows one person’s suggestions and preferences link', async () => {
    const { see } = h;
    await h.go(`contacts/${ann}`, /Ann/);
    await see('2 customers bought this');
    await see(/about Wedding/);
    await button('Get their link').click();
    expect(await field('Their own link', false).inputValue()).toMatch(
      /^https:\/\/go\.bloom\.example\/u\//,
    );
    await see(/choose which topics they get/);
    await h.shot('contact-email');
    await fitsPhone('contact');
  });

  it('offers birthday, age and gender as fields to ask for', async () => {
    const { see } = h;
    await h.go('fields', 'Fields');
    await see(/SAM never guesses these/);
    await button('Add “Birthday”').click();
    await see('Birthday: added');
    await h.shot('personal-details');
    expect(h.errors).toEqual([]);
  });
});
