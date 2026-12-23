import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { order, person, shopify, usd } from '../../core/test/fakeShopify.js';
import { startHarness, type Harness } from './harness.js';

const shop = shopify({
  customers: [person('ann@shop.example', 'SUBSCRIBED')],
  orders: [order('1001'), order('1002', { totalRefundedSet: usd('12.00') })],
});
let h: Harness;
beforeAll(async () => {
  h = await startHarness({ deps: { fetch: shop.deps.fetch } });
}, 120_000);
afterAll(async () => {
  await h.close();
});

const field = (name: string | RegExp) => h.page.getByLabel(name);
const button = (name: string | RegExp) => h.page.getByRole('button', { name, exact: true });
const fits = async () => {
  await h.page.setViewportSize({ width: 390, height: 800 });
  expect(await h.page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThan(400);
};
const wide = () => h.page.setViewportSize({ width: 1400, height: 900 });

describe('online shops', () => {
  it('connects a shop and shows what came in', async () => {
    const { page, see } = h;
    await h.go('shops', 'Online shops');
    await button('Connect Shopify').click();
    await field('Your shop’s address').fill('nonsense shop');
    await field('Client ID').fill('abc');
    await field('Client secret').fill('secret-secret');
    await h.shot('shops-connect');
    await page
      .getByRole('form', { name: 'Connect Shopify' })
      .getByRole('button', { name: 'Connect Shopify' })
      .click();
    await see(/must be your shop’s address/);
    await field('Your shop’s address').fill('bloom');
    await page
      .getByRole('form', { name: 'Connect Shopify' })
      .getByRole('button', { name: 'Connect Shopify' })
      .click();
    await see('#1002');
    await see('$12.00 sent back');
    await see('Connected');
  });

  it('switches the basket email on, and it stays on', async () => {
    const { page, see } = h;
    shop.held.abandonedCheckouts = [
      {
        id: 'b1',
        createdAt: new Date().toISOString(),
        completedAt: null,
        abandonedCheckoutUrl: 'https://bloom.myshopify.com/checkouts/b1',
        totalPriceSet: usd('30.00'),
        customer: person('ann@shop.example', 'SUBSCRIBED'),
        lineItems: { nodes: [{ title: 'Tulips', quantity: 3 }] },
      },
    ];
    await button('Check the shop now').click();
    await see(/Baskets left in the last 3 days: 1/);
    await field('Send one email about a basket left behind').check();
    await page.getByRole('link', { name: 'Change the email' }).waitFor();
    await field('Send it after').selectOption('24');
    await h.go('home', /./);
    await h.go('shops', 'Online shops');
    await expect.poll(() => field('Send it after').inputValue()).toBe('24');
    await h.shot('shops');
    await fits();
    await h.shot('shops-phone');
    await wide();
    await page.getByRole('link', { name: 'Change the email' }).click();
    await see(/Did you forget something/);
  });

  it('shows the orders with the person, and takes Etsy’s file', async () => {
    const { page, see } = h;
    await h.go('shops', 'Online shops');
    await page.getByRole('link', { name: 'Ann Lee' }).first().click();
    await see('Online shop orders');
    await see(/paid on 2 shop orders, from/);
    await h.shot('shop-orders-contact');
    await h.go('shops', 'Online shops');
    await field('Etsy’s orders file').setInputFiles({
      name: 'orders.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(
        'Sale Date,Order ID,Number of Items,Currency,Order Total,Adjusted Order Total\n11/28/26,3001,2,USD,20.50,\n',
      ),
    });
    await see('New orders: 1. Changed orders: 0.');
    await see('#3001');
    await button('Disconnect').click();
    await see('Not connected');
    expect(h.errors).toEqual([]);
  });
});
