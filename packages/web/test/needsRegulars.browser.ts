import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createBookingPage,
  createContact,
  createInvoice,
  getBookingMore,
  getInvoice,
  getPayWays,
  giftCards,
  issueInvoice,
  joinWaitingList,
  listBookings,
  listPrepaid,
  saveContractTemplate,
  saveSettings,
  saveStripeAccount,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

/** Customers who come back: more on a booking, packs, memberships and gift cards. */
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

it('sets up more services, a waiting list, a waiver and a fee on a booking page', async () => {
  const { app, go, page, see, shot } = h;
  const ctx = app.ctx;
  saveContractTemplate(ctx, { name: 'Waiver', sections: [{ title: 'Risk', body: 'I know.' }] });
  const p = createBookingPage(ctx, { title: 'Cut', durationMinutes: 30 });
  await go(`bookings/${p.id}`, 'Cut');
  await button('Add a service').click();
  await page.getByLabel('Service', { exact: true }).fill('Colour');
  await page
    .getByLabel(/^Price/)
    .last()
    .fill('30');
  await button('Save services').click();
  await expect.poll(() => getBookingMore(ctx, p.id).addOns).toEqual([{ name: 'Colour', minutes: 30, price: 30 }]); // prettier-ignore
  await button('Switch the waiting list on').click();
  await button('Switch the waiting list off').waitFor();
  await page.getByLabel('Paper to sign, such as a waiver').selectOption({ label: 'Waiver' });
  await page.getByLabel(/^Fee for not coming/).fill('25');
  await button('Save').click();
  await expect.poll(() => getBookingMore(ctx, p.id)).toMatchObject({ waiting: true, noShowCents: 2500 }); // prettier-ignore
  joinWaitingList(ctx, { page: p.id, name: 'Bo', email: 'bo@x.com', day: '2099-01-05', part: 'morning' }); // prettier-ignore
  await go('bookings', 'Bookings');
  await go(`bookings/${p.id}`, 'Cut');
  await see('morning');
  await shot('needs-booking-more');
  await button('Take off the list').click();
  await page.getByText('Take off the list').waitFor({ state: 'detached' });
});

it('writes down who did not come', async () => {
  const { app, go, see, shot } = h;
  const ctx = app.ctx;
  const ann = createContact(ctx, { firstName: 'Ann', email: 'ann@x.com' });
  const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
  ctx.db
    .prepare(
      `INSERT INTO bookings (id, title, contact_id, name, email, starts_at, ends_at, status, created_at, updated_at)
       VALUES ('b1', 'Cut', ?, 'Ann', 'ann@x.com', ?, ?, 'confirmed', ?, ?)`,
    )
    .run(ann.id, at(-30), at(-29), at(-50), at(-50));
  await go('bookings', 'Bookings');
  await button('Did not come').click();
  await see('did not come');
  await shot('needs-no-show');
  expect(listBookings(ctx, { contactId: ann.id })[0]?.noShowAt).not.toBeNull();
});

it('sells a pack and takes a visit off', async () => {
  const { app, go, page, see, shot } = h;
  await go('prepaid', 'Packs and memberships');
  await button('New pack of visits').click();
  await page.getByLabel('Name', { exact: true }).fill('Five cuts');
  await page.getByLabel('Price', { exact: true }).fill('100');
  await page.getByLabel('Visits in it').fill('5');
  await button('Save').click();
  await see('Five cuts');
  await page.getByLabel('Customer', { exact: true }).selectOption({ label: 'Ann <ann@x.com>' });
  await page.getByLabel(/^Payment/).selectOption({ label: 'Paid now, in cash' });
  await button('Sell it').click();
  await see(/5 of 5 left/);
  await button('Take one off').click();
  await see(/4 of 5 left/);
  await button('Give one back').click();
  await see(/5 of 5 left/);
  await shot('needs-prepaid');
  await button('New membership').click();
  await page.getByLabel('Paid every').waitFor();
  const sold = listPrepaid(app.ctx, null)[0];
  await go(`contacts/${sold?.contactId ?? ''}`, 'Ann');
  await see(/5 of 5 left/);
});

it('sells a gift card and pays an invoice with it', async () => {
  const { app, go, page, see, shot } = h;
  const ctx = app.ctx;
  await go('gift-cards', 'Gift cards');
  await page.getByLabel(/^Amount/).fill('50');
  await page.getByLabel('Who it is for').fill('Eve');
  await button('It is paid, make the card').click();
  await see('The code is');
  await shot('needs-gift-cards');
  const code = giftCards(ctx).cards[0]?.code ?? '';
  const ann = listPrepaid(ctx, null)[0]?.contactId ?? '';
  const inv = issueInvoice(
    ctx,
    createInvoice(ctx, {
      contactId: ann,
      lines: [{ name: 'Cut', quantity: 1, unitPrice: 80 }],
    }).id,
  );
  await go(`money/${inv.id}`, /INV-/);
  await page.getByText('Pay with a gift card').click();
  await page.getByLabel('Code on the card').fill(code);
  await button('Use the card').click();
  await see('Gift card used.');
  expect(getInvoice(ctx, inv.id).balanceCents).toBe(3000);
  saveStripeAccount(ctx, { secretKey: 'sk_test_abcdefghijklmnop' });
  await go('ways-to-pay', 'Ways to pay');
  await page.getByLabel('In parts, with Klarna').check();
  await page.getByLabel('Tips customers can add').selectOption({ label: '10, 15 or 20 percent' });
  await button('Save ways to pay').click();
  await see(/Saved\. New card/);
  await shot('needs-pay-ways');
  expect(getPayWays(ctx)).toEqual({ bank: false, later: true, laterFrom: 100, tips: [10, 15, 20] });
});
