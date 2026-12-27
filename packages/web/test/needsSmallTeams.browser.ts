import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  addCallNote,
  branchOf,
  createBookingPage,
  createContact,
  createFieldJob,
  createSupplier,
  jobHelper,
  listContacts,
  noteRelayCan,
  saveRelayConnection,
  saveSecret,
  saveSettings,
  saveSmsAccount,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

/** Helpers from outside, several places, card scans, call tips, mail services, US texts. */
let h: Harness;
beforeAll(async () => {
  h = await startHarness();
  saveSettings(h.app.ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High St',
    timezone: 'UTC',
    defaultCurrency: 'GBP',
  });
}, 120_000);
afterAll(async () => {
  expect(h.errors).toEqual([]);
  await h.close();
});
const answer = (path: string, json: unknown) =>
  h.page.route(`**/api/${path}`, (r) =>
    r.fulfill({ contentType: 'application/json', body: Buffer.from(JSON.stringify(json)) }),
  );
const button = (name: string | RegExp) => h.page.getByRole('button', { name, exact: true });

it('sets up places, puts a booking page in one, and shows how each does', async () => {
  const { app, go, page, see, shot } = h;
  await go('places', 'Your places');
  for (const name of ['North', 'South']) {
    await button('Add a place').click();
    await page.getByLabel('Name', { exact: true }).fill(name);
    await page.getByLabel('Address').fill(`1 ${name} St`);
    await button('Save place').click();
    await button(`Change ${name}`).waitFor();
  }
  await see('How each place does');
  await shot('needs-places');
  const p = createBookingPage(app.ctx, { title: 'Cut', durationMinutes: 30 });
  await go(`bookings/${p.id}`, 'Cut');
  await page.getByLabel(/^Place/).selectOption({ label: 'North' });
  await expect.poll(() => branchOf(app.ctx, 'page', p.id)).not.toBeNull();
});

it('gives a visit to a helper from outside', async () => {
  const { app, go, page, see, shot } = h;
  const who = createContact(app.ctx, { firstName: 'Bo', email: 'bo@x.com' });
  createSupplier(app.ctx, { name: 'Pete', email: 'pete@x.com' });
  const job = createFieldJob(app.ctx, { title: 'Fix tap', day: '2030-01-07', contactId: who.id });
  await go(`visits/${job.id}`, 'Fix tap');
  await see(/This needs your website relay/);
  saveRelayConnection(app.ctx, { url: 'https://relay.example', siteId: 'site-0123456789abcd', pullKey: 'k'.repeat(43) }); // prettier-ignore
  noteRelayCan(app.ctx, { can: ['helpers'] });
  await go('visits', 'Visits');
  await go(`visits/${job.id}`, 'Fix tap');
  await button('Ask a helper').click();
  await page.getByLabel(/^Who(?! )/).selectOption({ label: 'Pete' });
  await page.getByLabel('What you pay them').fill('80');
  await button('Make their page').click();
  await see('Asked, no answer yet');
  await see('£80.00');
  await button('Email it to pete@x.com').waitFor();
  await shot('needs-helper');
  await button('Take them off').click();
  await button('Ask a helper').waitFor();
  expect(jobHelper(app.ctx, job.id)).toBeNull();
});

it('reads a business card and saves it only after a look', async () => {
  const { app, go, page, see, shot } = h;
  await answer('readCard', { firstName: 'Maria', lastName: 'Dyke', email: 'maria@acme.co.uk', phone: '+442079460958', jobTitle: 'Director', company: 'Acme', website: 'acme.co.uk', address: '', companyId: null }); // prettier-ignore
  await go('contacts', 'Contacts');
  await button('Scan a card').click();
  await page.getByLabel('Photo of the card').setInputFiles({ name: 'card.png', mimeType: 'image/png', buffer: Buffer.from('x') }); // prettier-ignore
  await see(/Nothing is saved yet/);
  expect(listContacts(app.ctx).items.some((c) => c.firstName === 'Maria')).toBe(false);
  await shot('needs-card');
  await button('Add contact').click();
  await page.getByRole('heading', { name: 'Maria Dyke' }).waitFor();
  await see(/Job title: Director/);
  await see('Acme');
});

it('gives tips after a call', async () => {
  const { app, go, see, shot } = h;
  const n = addCallNote(app.ctx, undefined, { kind: 'call', title: 'Tap call', transcript: 'It costs four hundred pounds.' }); // prettier-ignore
  await answer('coachCall', [
    { tip: 'Ask about their budget first.', quote: 'It costs four hundred pounds.' },
  ]);
  await go(`call-notes/${n.id}`, 'Tap call');
  await button('Give me two tips').click();
  await see('Ask about their budget first.');
  await shot('needs-tips');
});

it('explains mail services and texting people in the US', async () => {
  const { app, go, page, see, shot } = h;
  saveSmsAccount(app.ctx, { provider: 'twilio', accountSid: `AC${'a'.repeat(32)}`, authToken: 'b'.repeat(32), from: '+12025550100' }); // prettier-ignore
  createContact(app.ctx, { firstName: 'Al', phone: '+12025550123' });
  await go('texts', 'Texts');
  await see(/One person has a US or Canadian number/);
  saveSecret(app.ctx, 'mailbox_account', JSON.stringify({ smtp: { preset: 'gmail', user: 'hi@bloom.example', auth: { type: 'password', password: 'x' } }, imap: null, newMailTickets: false })); // prettier-ignore
  await go('settings', 'Settings');
  await page.getByLabel(/^Which service/).selectOption('ses');
  await see(/production access/);
  expect(await page.getByLabel('Address customers see').inputValue()).toBe('hi@bloom.example');
  await page.getByLabel(/^Region/).selectOption('eu-west-2');
  await page.getByText('Get the answers for the form').click();
  await page.getByLabel('Name of the business, as on its tax papers').fill('Bloom Ltd');
  await page.getByLabel('Website, starting with https://').fill('https://bloom.example');
  await page
    .getByLabel('How do people agree to get texts?')
    .fill('Customers tick a box on our booking page to get reminders.');
  await button('Write the answers').click();
  await see('Sample message 1');
  await shot('needs-us-texts');
});
