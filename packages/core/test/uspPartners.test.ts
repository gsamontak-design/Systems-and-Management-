import { beforeEach, describe, expect, it } from 'vitest';
import type { Ctx } from '../src/crm/context.js';
import { listTasks } from '../src/crm/activities.js';
import { getCompany } from '../src/crm/companies.js';
import { saveRelayConnection } from '../src/relay/relay.js';
import { listBills, payBill } from '../src/revenue/bills.js';
import { invoiceOrder, listOrders, setDelivered } from '../src/revenue/orders.js';
import { issueInvoice, voidInvoice } from '../src/revenue/invoices.js';
import { storePayDetails } from '../src/revenue/payDetails.js';
import { createProduct } from '../src/revenue/products.js';
import {
  cancelPurchaseOrder,
  createPurchaseOrder,
  getPurchaseOrder,
  placePurchaseOrder,
} from '../src/revenue/purchaseOrders.js';
import {
  acceptPartner,
  acceptPartnerOrder,
  declinePartnerOrder,
  getFirm,
  invitePartner,
  isPartnerHook,
  joinPartner,
  listFirms,
  partnerDeliveryArrived,
  partnerWork,
  readPartnerCode,
  receiveFromPartner,
  runPartners,
  stopPartner,
} from '../src/revenue/partners.js';
import { updateQuote } from '../src/revenue/quotes.js';
import { saveSettings } from '../src/settings/settings.js';
import { makeCtx } from './helpers.js';

/** Two firms, each with its own SAM and its own relay. */
type Firm = ReturnType<typeof makeCtx>;
let shop: Firm; // Bloom buys flowers.
let farm: Firm; // Rosen grows them.
let posted: { url: string; body: string }[];
let down: boolean;

function firm(businessName: string, site: string): Firm {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName,
    fromName: businessName,
    fromEmail: `hello@${site}.example`,
    postalAddress: '1 Market St',
    defaultCurrency: 'EUR',
  });
  saveRelayConnection(ctx, {
    url: `https://${site}.example`,
    siteId: site.repeat(4),
    pullKey: 'k'.repeat(32),
  });
  return ctx;
}
const deps = {
  lookup: () => Promise.resolve(['93.184.216.34']),
  fetch: ((url: URL, init: RequestInit) => {
    if (down) return Promise.reject(new Error('no internet'));
    posted.push({ url: String(url), body: init.body as string });
    const hook = url.pathname.split('/').at(-1) ?? '';
    const to = [shop, farm].find((c) => isPartnerHook(c, hook));
    if (to === undefined) return Promise.resolve(new Response('{}', { status: 404 }));
    receiveFromPartner(to, hook, init.body as string);
    return Promise.resolve(new Response('{}', { status: 202 }));
  }) as unknown as typeof fetch,
};
/** A few minutes go by, in which both SAMs do their work. */
async function wait() {
  for (const ctx of [shop, farm, shop, farm]) await runPartners(ctx, deps);
}
/** Both say yes: the shop orders from the farm. */
async function connect() {
  const { code } = invitePartner(farm, { name: 'The shop' });
  joinPartner(shop, { code, supplierId: 'new' });
  await wait();
  const [asked] = listFirms(farm);
  acceptPartner(farm, asked?.id ?? '');
  await wait();
  const [supplier] = listFirms(shop);
  return supplier?.supplierId ?? '';
}
const order = (ctx: Ctx, supplierId: string, unitCost = 2) =>
  placePurchaseOrder(
    ctx,
    createPurchaseOrder(ctx, {
      supplierId,
      lines: [
        { name: 'Red roses', quantity: 10, unitCost },
        { name: 'Vases', quantity: 3, unitCost: 5 },
      ],
    }).id,
  );

beforeEach(() => {
  posted = [];
  down = false;
  shop = firm('Bloom', 'shop');
  farm = firm('Rosen', 'farm');
});

describe('two firms with SAM', () => {
  it('do order, delivery and bill with no typing', async () => {
    createProduct(farm, { name: 'red roses', unitPrice: 9, currency: 'EUR', taxPercent: 9 });
    storePayDetails(farm, null, {
      banks: [{ currency: 'EUR', holder: 'Rosen', iban: 'NL91ABNA0417164300' }],
      upi: null,
      paypal: null,
    });
    const supplierId = await connect();
    const po = order(shop, supplierId);
    await wait();

    // It arrives as a draft sale, with their prices and our tax.
    const [theirs] = partnerWork(farm).theirOrders;
    expect(theirs).toMatchObject({ partner: 'Bloom', state: 'new', number: po.number });
    expect(theirs?.totalCents).toBe(2180 + 1500);
    expect(listTasks(farm, {}).items.map((t) => t.title)).toContain('Look at an order from Bloom');
    const sale = acceptPartnerOrder(farm, theirs?.id ?? '');
    expect(getCompany(farm, sale.companyId ?? '').name).toBe('Bloom');
    await wait();
    expect(partnerWork(shop).ourOrders[0]).toMatchObject({ state: 'accepted', onTheWay: [] });

    // Part of it goes out; the shop says it arrived with one press.
    setDelivered(farm, sale.id, [{ lineId: sale.lines[0]?.id ?? '', quantity: 6 }]);
    await wait();
    const [ours] = partnerWork(shop).ourOrders;
    expect(ours?.onTheWay).toMatchObject([{ name: 'Red roses', quantity: 6 }]);
    partnerDeliveryArrived(shop, ours?.id ?? '');
    expect(getPurchaseOrder(shop, po.id)).toMatchObject({ status: 'part_received' });
    expect(() => partnerDeliveryArrived(shop, ours?.id ?? '')).toThrow(/nothing new/);

    // The invoice arrives as a bill, with the account to pay to.
    const inv = issueInvoice(farm, invoiceOrder(farm, sale.id).id);
    await wait();
    await wait();
    const bills = listBills(shop);
    expect(bills).toHaveLength(1);
    expect(bills[0]).toMatchObject({
      payee: 'Rosen',
      amountCents: inv.totalCents,
      dueOn: inv.dueDate,
      purchaseOrderId: po.id,
      payTo: 'NL91ABNA0417164300',
      note: null,
    });
    // They take it back: said on the bill, and nothing is deleted.
    voidInvoice(farm, inv.id);
    await wait();
    expect(listBills(shop)[0]?.note).toMatch(/Don’t pay it/);
    // All of it was sealed on the way.
    expect(posted.map((p) => p.body).join()).not.toMatch(/roses|Bloom|Rosen/);
  });

  it('needs a yes from both, and shows both the same six digits', async () => {
    const { code, partner } = invitePartner(farm, { name: 'The shop' });
    expect(readPartnerCode(`Here it is: ${code}`)).toMatchObject({ name: 'Rosen' });
    expect(() => joinPartner(farm, { code })).toThrow(/your own code/);
    const mine = joinPartner(shop, { code, supplierId: 'new' });
    expect(mine.status).toBe('waiting');
    expect(() => joinPartner(shop, { code })).toThrow(/already/);
    order(shop, mine.supplierId ?? '');
    await wait();
    const asked = getFirm(farm, partner.id);
    expect(asked).toMatchObject({ status: 'asked', name: 'Bloom' });
    expect(asked.check).toMatch(/^\d{6}$/);
    expect(asked.check).toBe(getFirm(shop, mine.id).check);
    expect(partnerWork(farm).theirOrders).toEqual([]);
    expect(() => acceptPartner(shop, mine.id)).toThrow(/nothing to say yes/);
    for (const ctx of [shop, farm]) ctx.advance(60_000);
    acceptPartner(farm, partner.id);
    await wait();
    expect(getFirm(shop, mine.id)).toMatchObject({ status: 'active', check: null });
    // What was ordered before they agreed went another way.
    await wait();
    expect(partnerWork(farm).theirOrders).toEqual([]);
  });

  it('can say no, and cancel', async () => {
    const supplierId = await connect();
    const first = order(shop, supplierId);
    const second = order(shop, supplierId);
    await wait();
    const [b, a] = partnerWork(farm).theirOrders;
    declinePartnerOrder(farm, a?.id ?? '');
    expect(() => {
      declinePartnerOrder(farm, a?.id ?? '');
    }).toThrow(/answered already/);
    updateQuote(farm, b?.quoteId ?? '', {
      lines: [{ name: 'Red roses', quantity: 1, unitPrice: 3 }],
    });
    expect(() => acceptPartnerOrder(farm, b?.id ?? '')).toThrow(/changed the lines/);
    await wait();
    expect(listTasks(shop, {}).items.map((t) => t.title)).toContain(
      `Rosen can’t deliver purchase order ${String(a?.number)}`,
    );
    cancelPurchaseOrder(shop, first.id);
    cancelPurchaseOrder(shop, second.id);
    await wait();
    const states = partnerWork(farm).theirOrders.map((o) => o.state);
    expect(states).toEqual(['cancelled', 'declined']);
  });

  it('says when an invoice is for more than was ordered, and leaves a paid bill alone', async () => {
    const supplierId = await connect();
    order(shop, supplierId, 0);
    await wait();
    const sale = acceptPartnerOrder(farm, partnerWork(farm).theirOrders[0]?.id ?? '');
    // Their price list says otherwise by the time the invoice is made.
    farm.db.prepare('UPDATE sales_order_lines SET unit_price_cents = 700').run();
    const inv = issueInvoice(farm, invoiceOrder(farm, sale.id).id);
    await wait();
    const [bill] = listBills(shop);
    expect(bill?.note).toMatch(/more than you ordered/);
    payBill(shop, bill?.id ?? '');
    voidInvoice(farm, inv.id);
    await wait();
    expect(listBills(shop, { paid: true })[0]?.note).toMatch(/more than you ordered/);
    expect(listOrders(farm)).toHaveLength(1);
  });

  it('either side can stop, and then nothing comes in', async () => {
    const supplierId = await connect();
    stopPartner(farm, listFirms(farm)[0]?.id ?? '');
    await wait();
    expect(listFirms(shop)[0]).toMatchObject({ status: 'stopped', stoppedBy: 'them' });
    order(shop, supplierId);
    await wait();
    expect(partnerWork(farm).theirOrders).toEqual([]);
    expect(stopPartner(farm, listFirms(farm)[0]?.id ?? '').stoppedBy).toBe('us');
  });

  it('tries again when the other can’t be reached, and does nothing twice', async () => {
    const supplierId = await connect();
    order(shop, supplierId);
    down = true;
    await wait();
    expect(listFirms(shop)[0]?.problem).toMatch(/can’t be reached/);
    down = false;
    await wait();
    expect(listFirms(shop)[0]?.problem).toBeNull();
    expect(partnerWork(farm).theirOrders).toHaveLength(1);
    const last = posted.at(-1);
    const hook = last?.url.split('/').at(-1) ?? '';
    receiveFromPartner(farm, hook, last?.body ?? '');
    expect(partnerWork(farm).theirOrders).toHaveLength(1);
    expect(() => {
      receiveFromPartner(farm, hook, `${(last?.body ?? '').slice(0, -6)}AAAAAA`);
    }).toThrow(/Not sealed/);
  });

  it('refuses a code that is old or not one', () => {
    const { code } = invitePartner(farm, { name: 'The shop' });
    expect(() => readPartnerCode('hello')).toThrow(/not a code/);
    expect(() => readPartnerCode('sam1-e30')).toThrow(/not a code/);
    shop.advance(8 * 86_400_000);
    expect(() => joinPartner(shop, { code })).toThrow(/too old/);
  });
});
