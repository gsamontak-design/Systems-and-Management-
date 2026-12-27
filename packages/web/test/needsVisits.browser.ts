import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createContact,
  createForm,
  createProduct,
  createUser,
  listBookings,
  listFieldJobs,
  listInvoices,
  saveSettings,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
}, 120_000);
afterAll(() => h.close());

const button = (name: string | RegExp) => h.page.getByRole('button', { name });
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

it('takes a visit from plan to invoice', async () => {
  const { app, go, page, see, shot } = h;
  const ctx = app.ctx;
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High St',
  });
  createContact(ctx, { firstName: 'Ann', email: 'ann@x.com', phone: '+447700900001' });
  createProduct(ctx, { name: 'Valve', unitPrice: 30 });
  await go('visits', 'Visits');
  await button('New checklist').click();
  await page.getByLabel('Name of the checklist').fill('Boiler service');
  await page.getByLabel('Check 1', { exact: true }).fill('Pressure');
  await page.getByLabel('Check 1 needs').selectOption('reading');
  await button('Save checklist').click();
  await see('1 thing to check');
  await button('Plan a visit').click();
  await page.getByLabel('What needs doing').fill('Service boiler');
  await page.getByLabel(/^Person/).selectOption({ label: 'Ann' });
  await page.getByLabel('Repeat (empty: once)').selectOption('month 6');
  await button('Save visit').click();
  await see('Choose until which day');
  await page.getByLabel('Repeat until').fill(inDays(400));
  await button('Save visit').click();
  await page.getByRole('link', { name: 'Service boiler' }).click();
  await see('This visit repeats.');
  expect(listFieldJobs(ctx, {}).length).toBeGreaterThanOrEqual(2);
  await page.getByLabel('Use a checklist').selectOption({ label: 'Boiler service' });
  await page.getByLabel('Pressure: what you read off').fill('1.5 bar');
  await page.getByLabel('Pressure', { exact: true }).click();
  await page.getByLabel('Use another checklist').waitFor();
  await button('Add a product').click();
  await page.getByLabel('Line 1 product').selectOption({ label: 'Valve' });
  await button('Add time').click();
  await page.getByLabel('Line 2 price').fill('40');
  await button('Save products and time').click();
  await button('Save products and time').waitFor({ state: 'detached' });
  await shot('needs-visit');
  await page.getByLabel('What was done').fill('Serviced');
  await button('Finish without a signature').click();
  await button('Make the invoice').click();
  await see('For the visit');
  await button('Send by text').waitFor();
  await shot('needs-visit-invoice');
  expect(listInvoices(ctx)[0]?.totalCents).toBe(7000);
});

it('sets working hours, days off and lets customers choose a person', async () => {
  const { app, go, page, see, shot } = h;
  const ctx = app.ctx;
  createUser(ctx, {
    email: 'kim@x.com',
    name: 'Kim',
    role: 'staff',
    password: 'correct horse battery',
  });
  createForm(ctx, {
    id: 'about-job',
    name: 'About the job',
    fields: [
      { key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' },
      { key: 'pet', label: 'Any pets?', type: 'text' },
    ],
  });
  await go('team', 'Team');
  await page.getByLabel('Hours of').selectOption({ label: 'Kim' });
  await page.getByLabel('Has hours of their own').click();
  await page.getByLabel('Friday', { exact: true }).click();
  await button('Save working hours').click();
  await button('Save working hours').waitFor({ state: 'detached' });
  await page.getByLabel('First day off').fill(inDays(3));
  await button('Add days off').click();
  await button('Remove day off').waitFor();
  await shot('needs-hours');

  await go('bookings', 'Bookings');
  await button('New booking page').click();
  await page.getByLabel('Name of the meeting').fill('Haircut');
  await page.getByLabel('Kim', { exact: true }).click();
  await page.getByLabel('Customers choose who they book').click();
  await page.getByLabel(/Questions to ask/).selectOption({ label: 'About the job' });
  await button('Save booking page').click();
  await page.locator('.slots button').first().click();
  await page.getByLabel('Customer name').fill('Ann');
  await page.getByLabel('Customer email').fill('ann@x.com');
  await button(/^Book /).click();
  await see(/^Booked /);
  await go('bookings', 'Bookings');
  await button('Repeat').click();
  await page.getByLabel('Until', { exact: true }).fill(inDays(40));
  await button('Book the repeats').click();
  await see(/more booked/);
  await shot('needs-bookings');
  expect(listBookings(ctx, { status: 'confirmed' }).length).toBeGreaterThan(1);
  await button('Cancel this and later').first().click();
  await see('No bookings coming up.');
});

it('puts a picture on a product', async () => {
  const { app, go, page, shot } = h;
  await go('products', 'Products');
  await button('Edit Valve').click();
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  await page
    .getByLabel('Picture, shown on quotes')
    .setInputFiles({ name: 'valve.png', mimeType: 'image/png', buffer: png });
  await button('Remove picture').waitFor();
  await shot('needs-picture');
  await button('Save product').click();
  await button('Save product').waitFor({ state: 'detached' });
  const row = app.ctx.db.prepare('SELECT picture FROM products').pluck().get();
  expect(row).toMatch(/^data:image\/jpeg;base64,\/9j\//);
  expect(h.errors).toEqual([]);
});
