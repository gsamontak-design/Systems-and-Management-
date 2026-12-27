import type { Server } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  chatMessages,
  createBookingPage,
  createContact,
  createDeal,
  createFieldJob,
  createProduct,
  createSnippet,
  getContact,
  getFieldJob,
  listBlockedTimes,
  listBookings,
  listDeals,
  listInvoices,
  listNotes,
  listPipelines,
  listQuotes,
  listTasks,
  listUsers,
  receiveChatMessage,
  saveSettings,
  saveVisitChecklist,
  setJobLines,
  useChecklist as applyChecklist,
} from '@sam/core';
import { connectRelay } from './batch5Relay.kit.js';
import { startHarness, type Harness, type Page } from './harness.js';

/** A day's work on the phone alone (needs 12 to 16). */
let h: Harness;
let relay: Server;
let phone: Page;
const errors: string[] = [];
const button = (name: string | RegExp) => phone.getByRole('button', { name, exact: true });
const tab = (name: string) => phone.locator('nav').getByRole('button', { name }).click();
const said = async (text: string | RegExp) => {
  try {
    await phone.getByText(text).first().waitFor({ timeout: 10_000 });
  } catch (e) {
    await h.shotOf(phone, 'failed');
    throw e;
  }
};
const heading = (name: string | RegExp) => phone.getByRole('heading', { name }).first().waitFor();
const shot = async (name: string) => {
  expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  for (const word of ['null', 'undefined', '[object Object]'])
    expect(await phone.getByText(word, { exact: true }).count(), word).toBe(0);
  await h.shotOf(phone, name);
};
const today = () => {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
};

beforeAll(async () => {
  h = await startHarness({
    deps: {
      fetch,
      makeSmtp: () => ({
        send: () => Promise.resolve({ providerMessageId: 'p' }),
        verify: () => Promise.resolve(),
        close: () => undefined,
      }),
    },
  });
  const { ctx } = h.app;
  const business = {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  };
  saveSettings(ctx, business);
  const connected = await connectRelay(ctx);
  relay = connected.relay;
  saveSettings(ctx, { ...business, publicBaseUrl: connected.base });
  await h.app.background.connections.saveMailbox(ctx, {
    preset: 'gmail',
    user: 'hello@bloom.example',
    password: 'pw',
  });
  const me = listUsers(ctx)[0];
  if (me === undefined) throw new Error('no owner');
  const ann = createContact(ctx, {
    firstName: 'Ann',
    lastName: 'Lee',
    email: 'ann@x.example',
    phone: '+447700900001',
  });
  createDeal(ctx, { name: 'New boiler', amount: 900, contactId: ann.id });
  createProduct(ctx, { name: 'Valve', unitPrice: 30 });
  createSnippet(ctx, { shortcut: 'hours', body: 'We are open 9 to 5.' });
  const job = createFieldJob(ctx, {
    title: 'Service boiler',
    day: today(),
    atTime: '10:00',
    contactId: ann.id,
    address: '2 High St',
    userId: me.id,
  });
  setJobLines(ctx, job.id, [{ name: 'Service', unitPrice: 80, quantity: 1 }]);
  const list = saveVisitChecklist(ctx, {
    name: 'Boiler',
    items: [{ text: 'Pressure', needs: 'reading' }, { text: 'Clean up' }],
  });
  applyChecklist(ctx, job.id, list.id);
  createBookingPage(ctx, {
    title: 'First talk',
    durationMinutes: 30,
    availability: { days: [0, 1, 2, 3, 4, 5, 6], start: '09:00', end: '17:00' },
  });
  receiveChatMessage(ctx, { chat: 'c1', text: 'Are you open today?', name: 'Tia', key: 'k1' });

  await h.go('outside', 'Phones and other computers');
  await h.page.getByRole('button', { name: 'Open the way in for phones' }).click();
  await h.page.getByRole('button', { name: 'Connect my phone' }).click();
  const code = (await h.page.locator('.code-big').textContent()) ?? '';
  phone = await h.phone();
  phone.on('pageerror', (e) => errors.push(e.message ?? ''));
  phone.on('console', (m) => {
    if (m.type?.() === 'error') errors.push(m.text?.() ?? '');
  });
  await phone.goto(await h.page.getByLabel('Address for your phone').inputValue());
  await phone.getByLabel('Code from SAM').fill(code);
  await phone.getByLabel('Name of this phone').fill('Test phone');
  await button('Connect').click();
  await phone.getByLabel('PIN (6 to 12 numbers)').fill('480913');
  await phone.getByLabel('The same PIN again').fill('480913');
  await button('Save').click();
  await phone.getByRole('link', { name: 'Service boiler' }).waitFor();
}, 120_000);
afterAll(async () => {
  await h.close();
  relay.close();
  expect(errors).toEqual([]);
});

it('works a visit: map, checklist, photo, signature, invoice, cash', async () => {
  const { ctx } = h.app;
  const id = listOne(ctx.db.prepare('SELECT id FROM field_jobs').all() as { id: string }[]).id;
  await shot('needs-phone-today');
  await phone.getByRole('link', { name: 'Service boiler' }).click();
  await heading('Service boiler');
  expect(await phone.getByRole('link', { name: /2 High St/ }).getAttribute('href')).toContain(
    '2%20High%20St',
  );
  await phone.getByLabel('Pressure: what you read off').fill('1.5 bar');
  await phone.getByLabel('Pressure', { exact: true }).check();
  await expect.poll(() => getFieldJob(ctx, id).checks[0]?.reading).toBe('1.5 bar');
  await phone.getByLabel('Clean up').check();
  await expect.poll(() => getFieldJob(ctx, id).checks[1]?.done).toBe(true);
  const big = await phone.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 3000;
    c.height = 2000;
    const g = c.getContext('2d');
    for (let i = 0; i < 400; i++) {
      if (g) g.fillStyle = `hsl(${String(i * 7)} 80% 50%)`;
      g?.fillRect((i * 137) % 3000, (i * 91) % 2000, 300, 200);
    }
    return c.toDataURL('image/png').split(',')[1] ?? '';
  });
  await phone.getByLabel('What was done').fill('Serviced it');
  await phone
    .locator('#photo')
    .setInputFiles({ name: 'big.png', mimeType: 'image/png', buffer: Buffer.from(big, 'base64') });
  await heading('Photos: 1');
  await phone.getByLabel(/^Name of the customer who signs/).fill('Ann Lee');
  const pad = phone.locator('svg.sign');
  await pad.scrollIntoViewIfNeeded();
  const box = await pad.boundingBox();
  if (box === null) throw new Error('no pad');
  await phone.mouse.move(box.x + 20, box.y + 20);
  await phone.mouse.down();
  await phone.mouse.move(box.x + 120, box.y + 60, { steps: 5 });
  await phone.mouse.up();
  await shot('needs-phone-visit');
  // Looking at the map in between does not lose what was typed.
  await hide(true);
  expect(await phone.locator('main').isVisible()).toBe(false);
  await hide(false);
  await phone.getByLabel('What was done').waitFor();
  expect(await phone.getByLabel('What was done').inputValue()).toBe('Serviced it');
  await button('Mark as done').click();
  await said('The visit is done.');
  expect(getFieldJob(ctx, id)).toMatchObject({ status: 'done', signedName: 'Ann Lee' });
  expect(getFieldJob(ctx, id).signedDrawing).toMatch(/^\d+,\d+ /);
  await button('Make the invoice').click();
  await heading(/^Invoice INV-/);
  await button('Send by email').click();
  await said('Sent.');
  await phone.getByLabel('Cash you got').fill('80');
  await button('Save the payment').click();
  await said('Saved.');
  await shot('needs-phone-invoice');
  expect(listInvoices(ctx)[0]?.status).toBe('paid');
}, 60_000);

it('answers a chat with a ready-made answer', async () => {
  await tab('Messages');
  await phone.getByRole('link', { name: /Tia/ }).click();
  await said('Are you open today?');
  await phone.getByLabel('Ready-made answers').selectOption({ label: 'hours' });
  await expect.poll(() => phone.getByLabel('Your answer').inputValue()).toBe('We are open 9 to 5.');
  await shot('needs-phone-chat');
  await button('Send').click();
  await said('Sent.');
  expect(chatMessages(h.app.ctx, 'c1').at(-1)).toMatchObject({
    direction: 'out',
    text: 'We are open 9 to 5.',
  });
  await button('Nothing more to do').click();
  await said('Nobody is waiting for an answer.');
}, 60_000);

it('adds, moves and cancels a booking, and blocks time', async () => {
  const { ctx } = h.app;
  await tab('Calendar');
  await button('Add a booking').click();
  await phone.getByLabel('Name of the customer').fill('Bo');
  await phone.getByLabel('Their email').fill('bo@x.example');
  await button('Choose a time').click();
  await phone.locator('main .row button').first().click();
  await said(/^Booked for/);
  await shot('needs-phone-calendar');
  const before = listBookings(ctx)[0]?.startsAt;
  await phone.getByRole('link', { name: 'First talk with Bo' }).click();
  await button('Move').click();
  await phone.locator('main .row button').nth(3).click();
  await said(/^Moved to/);
  expect(listBookings(ctx)[0]?.startsAt).not.toBe(before);
  phone.on('dialog', (d) => void d.accept?.());
  await phone.getByRole('link', { name: 'First talk with Bo' }).click();
  await button('Cancel the booking').click();
  await said('Cancelled.');
  await button('Block out time').click();
  await phone.getByLabel(/^Why/).fill('Dentist');
  await phone.getByLabel('Until').fill('23:59');
  await button('Block this time').click();
  await said('Nobody can book that time now.');
  await said(/Dentist/);
  expect(listBlockedTimes(ctx)).toHaveLength(1);
  await button('Open it again').first().click();
  await phone
    .getByText(/Dentist/)
    .first()
    .waitFor({ state: 'detached' });
  expect(listBlockedTimes(ctx)).toEqual([]);
}, 60_000);

it('adds a contact, a note, a task and a quote, and moves a deal', async () => {
  const { ctx } = h.app;
  await tab('Contacts');
  await button('New contact').click();
  await phone.getByLabel('First name').fill('Cy');
  await phone.getByLabel('Phone').fill('+447700900002');
  await button('Save').click();
  await heading('Cy');
  await button('Change').click();
  await phone.getByLabel('Last name').fill('Dow');
  await button('Save').click();
  await heading('Cy Dow');
  await button('Add a note').click();
  await phone.getByRole('textbox', { name: 'Note' }).fill('Likes tea');
  await button('Save').click();
  await said('Likes tea');
  await button('Add a task').click();
  await phone.getByLabel('What needs doing').fill('Call back');
  await phone.getByLabel('Due on').fill(today());
  await button('Save').click();
  await heading('Cy Dow');
  const cy = ctx.db.prepare("SELECT id FROM contacts WHERE first_name = 'Cy'").get() as {
    id: string;
  };
  expect(getContact(ctx, cy.id).lastName).toBe('Dow');
  expect(listNotes(ctx, { contactId: cy.id })).toHaveLength(1);
  expect(listTasks(ctx, { contactId: cy.id }).items).toHaveLength(1);
  await shot('needs-phone-contact');
  await button('New quote').click();
  await phone.getByLabel('What is it for?').fill('New tap');
  await phone.getByRole('combobox', { name: /^What/ }).first().selectOption({ index: 1 });
  await button('Add another line').click();
  await phone.getByLabel('Name it').last().fill('Fitting');
  await phone.getByLabel('Price each').last().fill('45.50');
  await shot('needs-phone-quote');
  await button('Make the quote').click();
  await heading('New tap');
  expect(listQuotes(ctx)[0]?.totalCents).toBe(7550);
  await tab('More');
  await button('Quotes and invoices').click();
  await phone.getByRole('link', { name: /New tap/ }).waitFor();
  await shot('needs-phone-money');
  await tab('Contacts');
  await phone.getByRole('link', { name: 'Ann Lee' }).click();
  await phone.getByLabel('Stage').selectOption({ index: 1 });
  await button('Move the deal').click();
  await said('Moved.');
  const pipe = listPipelines(ctx)[0];
  expect(listDeals(ctx).items[0]?.stageId).toBe(pipe?.stages[1]?.id);
}, 60_000);

const hide = (hidden: boolean) =>
  phone.evaluate((value: boolean) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);

function listOne<T>(rows: T[]): T {
  const [row] = rows;
  if (row === undefined) throw new Error('nothing there');
  return row;
}
