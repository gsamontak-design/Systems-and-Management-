import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createPurchaseOrder,
  isPartnerHook,
  listBills,
  listFirms,
  placePurchaseOrder,
  receiveFromPartner,
  runPartners,
  saveRelayConnection,
  saveSettings,
  setDelivered,
  listOrders,
  invoiceOrder,
  issueInvoice,
  type Ctx,
} from '@sam/core';
import { makeCtx } from '../../core/test/helpers.js';
import { startHarness, type Harness } from './harness.js';

/** Orders and bills between two firms: this screen on both sides, the other SAM beside it. */
let h: Harness;
let other: Ctx;
const site = (c: Ctx, name: string, id: string) => {
  saveSettings(c, {
    ...{ businessName: name, fromName: name, fromEmail: `hi@${id}.example` },
    ...{ postalAddress: '1 Market St', defaultCurrency: 'EUR' },
  });
  saveRelayConnection(c, {
    ...{ url: `https://${id}.example`, siteId: id.repeat(5), pullKey: 'k'.repeat(32) },
  });
};
const deps = {
  lookup: () => Promise.resolve(['93.184.216.34']),
  fetch: ((url: URL, init: RequestInit) => {
    const hook = url.pathname.split('/').at(-1) ?? '';
    const to = [h.app.ctx, other].find((c) => isPartnerHook(c, hook));
    if (to !== undefined) receiveFromPartner(to, hook, init.body as string);
    return Promise.resolve(new Response('{}', { status: to === undefined ? 404 : 202 }));
  }) as unknown as typeof fetch,
};
const wait = async () => {
  for (const c of [h.app.ctx, other, h.app.ctx, other]) await runPartners(c, deps);
};
beforeAll(async () => {
  h = await startHarness();
  other = { ...makeCtx(), now: () => new Date() };
  site(h.app.ctx, 'Bloom', 'bloom');
  site(other, 'Rosen', 'rosen');
}, 120_000);
afterAll(async () => {
  expect(h.errors).toEqual([]);
  await h.close();
});

it('connects two firms, and takes an order, a delivery and a bill across', async () => {
  const { page, go, see, shot, app } = h;
  const button = (name: string) => page.getByRole('button', { name });
  const { invitePartner, acceptPartner, acceptPartnerOrder, partnerWork } =
    await import('@sam/core');
  await go('firms-with-sam', 'Firms with SAM');
  await see('You have not connected with another firm yet.');
  await page.getByLabel('Name of the firm').fill('A shop');
  await button('Make the code').click();
  expect(await page.getByLabel('Code for them, shown once').inputValue()).toMatch(/^sam1-/);
  await button('No, take it back').click();
  await see('You stopped it.');

  // The other way round: a code from them.
  const { code } = invitePartner(other, { name: 'Bloom' });
  await page.getByLabel('Who starts').selectOption('use');
  await page.getByLabel('Their code').fill(code);
  await page.getByLabel('What you buy from them').selectOption('new');
  await button('Look who it is from').click();
  await button('Connect with Rosen').click();
  await see('They have to say yes too');
  await wait();
  const theirs = listFirms(other)[0];
  await see(theirs?.check ?? 'none');
  await shot('partners-check');
  acceptPartner(other, theirs?.id ?? '');
  await wait();

  const supplierId = listFirms(app.ctx).find((p) => p.status === 'active')?.supplierId ?? '';
  const lines = [{ name: 'Red roses', quantity: 10, unitCost: 2 }];
  placePurchaseOrder(app.ctx, createPurchaseOrder(app.ctx, { supplierId, lines }).id);
  // They order from us too.
  const back = listFirms(other)[0]?.id ?? '';
  const { createSupplier } = await import('@sam/core');
  const us = createSupplier(other, { name: 'Bloom' }).id;
  other.db.prepare('UPDATE partners SET supplier_id = ? WHERE id = ?').run(us, back);
  const vases = [{ name: 'Vases', quantity: 2, unitCost: 7 }];
  placePurchaseOrder(other, createPurchaseOrder(other, { supplierId: us, lines: vases }).id);
  await wait();
  const sale = acceptPartnerOrder(other, partnerWork(other).theirOrders[0]?.id ?? '');
  const [line] = sale.lines;
  setDelivered(other, sale.id, [{ lineId: line?.id ?? '', quantity: 10 }]);
  issueInvoice(other, invoiceOrder(other, sale.id).id);
  await wait();
  await go('bills', 'Bills to pay');
  await see('Rosen');
  await go('firms-with-sam', 'Firms with SAM');
  await see('2 × Vases, €7.00 each');
  await see('10 × Red roses');
  await shot('partners');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot('partners-phone');
  await page.setViewportSize({ width: 1400, height: 900 });
  await button('Accept the order of Rosen').click();
  await see('Deliver and invoice it');
  await button('It all arrived').click();
  await button('It all arrived').waitFor({ state: 'detached' });
  expect(listOrders(app.ctx)).toHaveLength(1);
  expect(listBills(app.ctx)).toHaveLength(1);
}, 90_000);
