import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createContact,
  createFieldJob,
  createInvoice,
  createQuote,
  createSupplier,
  createUser,
  finishFieldJob,
  getFieldJob,
  issueInvoice,
  listBills,
  listShifts,
  listUsers,
  receiveChatMessage,
  saveSettings,
  setJobLines,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

/** Running the business: who waits, the week, shifts, hours, bills, cash and profit. */
let h: Harness;
beforeAll(async () => {
  h = await startHarness();
  saveSettings(h.app.ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High St',
    timezone: 'UTC',
  });
}, 120_000);
afterAll(async () => {
  expect(h.errors).toEqual([]);
  await h.close();
});

const button = (name: string | RegExp) => h.page.getByRole('button', { name, exact: true });
const today = () => new Date().toISOString().slice(0, 10);
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

it('lists who waits and sets the alert', async () => {
  const { app, go, page, see, shot } = h;
  receiveChatMessage(app.ctx, { chat: 'c1', text: 'Hello?', name: 'Tia', key: 'k1' });
  await go('waiting', 'Who still waits');
  await page.getByRole('link', { name: 'Tia' }).waitFor();
  await page.getByLabel('Minutes without an answer').fill('30');
  await button('Switch the alert on').click();
  await button('Switch the alert off').waitFor();
  await shot('needs-waiting');
  await page.getByRole('link', { name: 'Tia' }).click();
  await see('Hello?');
});

it('plans shifts and moves a visit on the team’s week', async () => {
  const { app, go, page, see, shot } = h;
  const ctx = app.ctx;
  const me = listUsers(ctx)[0];
  const kim = createUser(ctx, {
    email: 'kim@x.com',
    name: 'Kim',
    role: 'staff',
    password: 'correct horse battery',
  });
  await go('shifts', 'Shifts');
  await page.getByLabel('Who works').selectOption({ label: 'Kim' });
  await page.getByLabel('Day', { exact: true }).fill(today());
  await page.getByLabel('From', { exact: true }).fill('08:00');
  await button('Add shift').click();
  await see(/08:00 to 17:00/);
  await shot('needs-shifts');
  expect(listShifts(ctx, today())).toMatchObject([{ userId: kim.id }]);
  const j = createFieldJob(ctx, {
    title: 'Fix tap',
    day: today(),
    atTime: '10:00',
    userId: me?.id ?? '',
  });
  await go('team-week', 'The team’s week');
  await button(/Fix tap/).click();
  await page.getByLabel('Who does it').selectOption({ label: 'Kim' });
  await page.getByLabel('At', { exact: true }).fill('11:30');
  await button('Move it').click();
  await see('11:30 to 12:30 Fix tap');
  await shot('needs-team-week');
  expect(getFieldJob(ctx, j.id)).toMatchObject({ userId: kim.id, atTime: '11:30' });
  // Dragging gives it back.
  await button(/Fix tap/).dragTo(page.locator('.team-week tbody tr td').nth(1));
  await expect.poll(() => getFieldJob(ctx, j.id).userId).not.toBe(kim.id);
});

it('clocks in and out, asks for a change and decides it', async () => {
  const { go, page, see, shot } = h;
  await go('clock', 'Clock in and out');
  await button('Clock in').click();
  await see(/^Working since/);
  await button('Take a break').click();
  await button('Back to work').click();
  await button('Clock out').click();
  await see('You are not working now.');
  await button('Put right').click();
  await page.getByLabel('Started').fill(`${today()}T00:00`);
  await page.getByLabel('Stopped').fill(`${today()}T08:00`);
  await page.getByLabel('What was wrong').fill('Came earlier');
  await button('Ask for a yes').click();
  await go('waiting', 'Who still waits');
  await go('clock', 'Clock in and out');
  await see('Changes that need your yes');
  await button('Yes').click();
  await page.getByRole('cell', { name: '8h 00m' }).first().waitFor();
  await shot('needs-clock');
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    button('Download the payroll file').click(),
  ]);
  expect(file.suggestedFilename()).toMatch(/^payroll-.*\.csv$/);
});

it('adds a bill, pays it, and shows the cash of 13 weeks', async () => {
  const { app, go, page, see, shot } = h;
  const ctx = app.ctx;
  createSupplier(ctx, { name: 'Landlord' });
  const ann = createContact(ctx, { firstName: 'Ann', email: 'ann@x.com' });
  const work = [{ name: 'Work', quantity: 1, unitPrice: 1500 }];
  issueInvoice(ctx, createInvoice(ctx, { contactId: ann.id, dueDays: 21, lines: work }).id);
  await go('bills', 'Bills to pay');
  await button('Add a bill').click();
  await page.getByLabel('Supplier').selectOption({ label: 'Landlord' });
  await page.getByLabel('Amount').fill('300');
  await page.getByLabel('Due on').fill(inDays(2));
  await page.getByLabel('Repeats (empty: once)').selectOption('month');
  await button('Save bill').click();
  await see('1 due this week or late.');
  await shot('needs-bills');
  await go('cash-flow', 'Cash flow');
  await page.getByLabel(/^Bank balance/).fill('200');
  await button('Work it out').click();
  await see('Below your limit');
  await page.getByRole('link', { name: 'INV-1001' }).first().waitFor();
  await shot('needs-cash-flow');
  await go('bills', 'Bills to pay');
  await button('Mark as paid').click();
  await see('Nothing is due this week.');
  expect(listBills(ctx, { paid: true })).toHaveLength(1);
});

it('shows what a job earned and what became of quotes', async () => {
  const { app, go, page, see, shot } = h;
  const ctx = app.ctx;
  const me = listUsers(ctx).find((u) => u.role === 'owner');
  const j = createFieldJob(ctx, { title: 'Service boiler', day: today(), userId: me?.id ?? '' });
  setJobLines(ctx, j.id, [{ name: 'Service', unitPrice: 80, quantity: 1 }]);
  finishFieldJob(ctx, j.id, { workDone: 'Done', signedName: null });
  await go('job-profit', 'Job profit');
  await see(/^Cost not filled in/);
  await page.getByLabel(me?.name ?? '', { exact: true }).fill('20');
  await button('Save costs').click();
  await page.getByRole('cell', { name: '$60.00' }).waitFor();
  await shot('needs-job-profit');
  const q = createQuote(ctx, {
    title: 'Roof',
    lines: [{ name: 'Roof', quantity: 1, unitPrice: 900 }],
  });
  ctx.db
    .prepare("UPDATE quotes SET status = 'sent', sent_at = ? WHERE id = ?")
    .run(new Date().toISOString(), q.id);
  await go('quote-report', 'Quote report');
  await page.getByRole('link', { name: 'Roof' }).waitFor();
  await shot('needs-quote-report');
});
