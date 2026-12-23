import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createCompany,
  createContact,
  createContract,
  createDeal,
  createInvoice,
  createQuote,
  chargeLateFees,
  ensureDefaultPipeline,
  getInvoice,
  getQuote,
  getRenewal,
  getStock,
  issueInvoice,
  listInvoices,
  listQuotes,
  listRefunds,
  moveDeal,
  recordPayment,
  recordQuoteOpened,
  quoteLink,
  saveSettings,
  saveStockSettings,
  saveStripeAccount,
  sendQuote,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

const refundCalls: string[] = [];
let h: Harness;
beforeAll(async () => {
  h = await startHarness({
    deps: {
      // A pretend Stripe. Everything else stays offline.
      fetch: ((input: string, init: RequestInit) => {
        const url = new URL(input);
        const reply = (body: unknown) =>
          Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
        if (url.pathname.startsWith('/v1/checkout/sessions/'))
          return reply({ payment_intent: 'pi_1' });
        if (url.pathname === '/v1/refunds' && init.method === 'POST') {
          refundCalls.push(init.body as string);
          return reply({ id: 're_1', status: 'succeeded' });
        }
        return Promise.reject(new Error('offline in tests'));
      }) as unknown as typeof fetch,
    },
  });
  saveSettings(h.app.ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High Street',
    publicBaseUrl: 'https://bloom.example',
    defaultCurrency: 'GBP',
  });
}, 120_000);
afterAll(() => h.close());

const button = (name: string | RegExp) => h.page.getByRole('button', { name });
const transport = { send: () => Promise.resolve({ providerMessageId: 'p' }) };

it('takes stock when an invoice is issued, after a warning', async () => {
  const { page, go, see, app } = h;
  await go('products', 'Products');
  await button('New product').click();
  await page.getByLabel('Name').fill('Vase');
  await page.getByLabel('Price', { exact: true }).fill('20');
  await page.getByLabel(/What it costs you/).fill('12');
  await page.getByLabel('Tax %').fill('20');
  await button('Save product').click();
  await see('£12.00');
  await h.shot('money-products');
  const vase = app.ctx.db.prepare("SELECT id FROM products WHERE name = 'Vase'").get() as {
    id: string;
  };
  saveStockSettings(app.ctx, vase.id, { tracked: true });
  const inv = createInvoice(app.ctx, { lines: [{ productId: vase.id, quantity: 3 }] });
  await go(`money/${inv.id}`, 'INV-1001');
  await see(/Not enough in stock: Vase/);
  await h.shot('money-shortage');
  // Editing a draft keeps its product, so stock still follows it.
  await button('Edit').click();
  await page.getByLabel('Line 1 quantity').fill('2');
  await button('Save invoice').click();
  await see(/you have 0, this needs 2/);
  await button('Issue').click();
  await see(/Issued: it has a number/);
  expect(getStock(app.ctx, vase.id).onHand).toBe(-2);
  await go('stock', 'Stock');
  await see(/Issuing an invoice/);
  await button(/Vase|Changes|Open/)
    .first()
    .click();
  await see('INV-1001');
  await h.shot('money-stock');
  expect(h.errors).toEqual([]);
});

it('builds a quote with choices, previews it, and records what was accepted', async () => {
  const { page, go, see, app } = h;
  const ann = createContact(app.ctx, { email: 'ann@x.example', firstName: 'Ann' });
  await go('quotes', 'Quotes');
  await button('New quote').click();
  await page.getByLabel('Customer', { exact: true }).selectOption(ann.id);
  await page.getByLabel('Title').fill('Garden');
  const line = async (n: number, name: string, price: string) => {
    if (n > 1) await button('Add line').click();
    await page.getByLabel(`Line ${String(n)} item`).fill(name);
    await page.getByLabel(`Line ${String(n)} price`).fill(price);
  };
  await line(1, 'Design', '100');
  await line(2, 'Lights', '30');
  await page.getByLabel('Line 2 customer picks').selectOption('extra');
  for (const [n, name, price] of [
    [3, 'Silver', '200'],
    [4, 'Gold', '300'],
  ] as const) {
    await line(n, name, price);
    await page.getByLabel(`Line ${String(n)} customer picks`).selectOption('package');
    await page.getByLabel(`Line ${String(n)} group`).fill('Package');
  }
  await h.shot('money-quote-editor');
  await button('Save quote').click();
  await see(/Package, chosen/);
  await button('Save as template').click();
  await button('Save template').click();
  await see(/Find it under Quotes/);
  const q = listQuotes(app.ctx)[0];
  if (q === undefined) throw new Error('no quote');
  expect(q.totalCents).toBe(30000);
  await sendQuote(app.ctx, transport, q.id);
  await go('quotes', 'Quotes');
  await see('Quote templates');
  await h.shot('money-templates');

  await go(`quotes/${q.id}`, 'Q-1001 Garden');
  await see(/has not opened it online yet/);
  const href = await page
    .getByRole('link', { name: 'Preview as the customer' })
    .getAttribute('href');
  await page.goto(`${app.url}${href ?? ''}`);
  await see('This is a preview.');
  await h.shot('money-preview');
  expect(getQuote(app.ctx, q.id).openedAt).toBeNull();
  // The customer's own page.
  await page.goto(`${app.url}${(href ?? '').replace('?preview=1', '')}`);
  await page.getByLabel(/Lights/).check();
  await page.getByLabel(/Gold/).check();
  await button('Update total').click();
  await see(/£430\.00/);
  await h.shot('money-customer-page');
  await page.getByLabel('Your name').fill('Ann');
  await button('Accept quote').click();
  await see('Thank you, Ann');
  recordQuoteOpened(app.ctx, quoteLink(app.ctx, q)?.split('/q/')[1] ?? '');

  await go(`quotes/${q.id}`, 'Q-1001 Garden');
  await see(/Opened by the customer on/);
  await see('£430.00');
  await h.shot('money-quote-accepted');

  // Two stages that add up, and an invoice for the first.
  await button('Split into stages').click();
  await page.getByLabel('Stage 1 percent').fill('33.33');
  await see(/It must be 100%/);
  await page.getByLabel('Stage 2 percent').fill('66.67');
  await h.shot('money-stages-edit');
  await button('Save stages').click();
  await see('All stages');
  await h.shot('money-stages');
  await button('Make invoice for Deposit').click();
  await see(/Deposit: 33.33% of Q-1001/);
  expect(listInvoices(app.ctx, { status: 'draft' })[0]?.totalCents).toBe(14332);

  await go('quotes', 'Quotes');
  await button('Use Garden').click();
  await page.getByLabel('Title').fill('Garden two');
  await button('Start quote from Garden').click();
  await page.locator('h1').filter({ hasText: 'Q-1002 Garden two' }).waitFor();
  expect(h.errors).toEqual([]);
});

it('records choices the customer gave by phone', async () => {
  const { page, go, see, app } = h;
  const bea = createContact(app.ctx, { email: 'bea@x.example' });
  const q = createQuote(app.ctx, {
    title: 'Party',
    contactId: bea.id,
    lines: [
      { name: 'Tent', quantity: 1, unitPrice: 50 },
      { name: 'Band', quantity: 1, unitPrice: 25, optional: true },
      { name: 'Tea', quantity: 1, unitPrice: 5, choice: 'Drinks' },
      { name: 'Wine', quantity: 1, unitPrice: 9, choice: 'Drinks' },
    ],
  });
  await sendQuote(app.ctx, transport, q.id);
  await go(`quotes/${q.id}`, /Party/);
  await page.getByLabel(/Band/).check();
  await page.getByLabel(/Wine/).check();
  await see('£84.00');
  await h.shot('money-accept-by-phone');
  await button('Mark accepted with these choices').click();
  await see('Marked accepted.');
  expect(getQuote(app.ctx, q.id)).toMatchObject({ status: 'accepted', totalCents: 8400 });
  expect(h.errors).toEqual([]);
});

it('shows tax and profit, and downloads the spreadsheet', async () => {
  const { page, go, see } = h;
  await go('money-reports', 'Tax and profit');
  await see(/goes by the date on each invoice/);
  await see('20%');
  await see('Profit for each product');
  await see('40%');
  await h.shot('money-reports');
  const file = page.waitForEvent('download');
  await button('Download spreadsheet').click();
  expect((await file).suggestedFilename()).toMatch(/^Tax .*\.csv$/);
  await page.getByLabel('Period').selectOption('own');
  await page.getByLabel('First day').fill('2020-01-01');
  await page.getByLabel('Last day').fill('2020-02-01');
  await see('No invoices or credit notes in this period.');
  await page.getByLabel('Period').selectOption('last_quarter');
  expect(h.errors).toEqual([]);
});

it('shows a customer statement and downloads it', async () => {
  const { page, go, see, app } = h;
  const shop = createCompany(app.ctx, { name: 'Corner Shop' });
  const cat = createContact(app.ctx, {
    email: 'cat@x.example',
    firstName: 'Cat',
    companyId: shop.id,
  });
  const inv = createInvoice(app.ctx, {
    contactId: cat.id,
    lines: [{ name: 'Chair', quantity: 1, unitPrice: 80 }],
  });
  issueInvoice(app.ctx, inv.id);
  recordPayment(app.ctx, inv.id, { amount: 30, method: 'cash' });
  await go(`contacts/${cat.id}`, /Cat/);
  await button('Show statement').click();
  await see('Still to pay');
  await see('£50.00');
  await h.shot('money-statement');
  const file = page.waitForEvent('download');
  await button('Download statement PDF').click();
  expect((await file).suggestedFilename()).toBe('Statement.pdf');
  // No mailbox is connected here, so it says what to do.
  await button('Email statement').click();
  await see(/Connect your mailbox/);
  await go(`companies/${shop.id}`, 'Corner Shop');
  await button('Show statement').click();
  await see('Still to pay');
  expect(h.errors).toEqual([]);
});

it('turns on late fees and shows the fee', async () => {
  const { page, go, see, app } = h;
  await go('settings', 'Settings');
  await page.getByLabel('Add late fees').check();
  await page.getByRole('combobox', { name: /^Fee/ }).selectOption('fixed');
  await page.getByLabel(/^Amount \(GBP\)/).fill('15');
  await page.getByLabel(/Days to wait/).fill('0');
  await button('Save late fees').click();
  await see('Saved.');
  await h.shot('money-late-fee-rule');
  const dan = createContact(app.ctx, { email: 'dan@x.example' });
  const inv = createInvoice(app.ctx, {
    contactId: dan.id,
    lines: [{ name: 'Desk', quantity: 1, unitPrice: 90 }],
  });
  issueInvoice(app.ctx, inv.id);
  // Ten days late, under a rule that was on all along.
  app.ctx.db
    .prepare("UPDATE invoices SET due_date = date('now', '-10 days') WHERE id = ?")
    .run(inv.id);
  app.ctx.db
    .prepare(
      "UPDATE workspace_meta SET value = json_set(value, '$.since', date('now', '-30 days')) WHERE key = 'late_fee_rule'",
    )
    .run();
  expect(chargeLateFees(app.ctx)).toBe(1);
  await go(`money/${inv.id}`, `INV-${String(inv.number)}`);
  await see(/Added by your late fee rule/);
  await see('£15.00');
  await h.shot('money-late-fee');
  expect(h.errors).toEqual([]);
});

it('repeats a deal, plans a contract renewal and lists them', async () => {
  const { page, go, see, app } = h;
  const { stages } = ensureDefaultPipeline(app.ctx);
  const deal = createDeal(app.ctx, { name: 'Yearly care', amount: 500 });
  await go(`deals/${deal.id}`, 'Yearly care');
  await button('Repeat this deal').click();
  await page.getByRole('spinbutton', { name: 'Months' }).fill('6');
  await button('Save repeat').click();
  await see(/It waits until this deal is won/);
  await h.shot('money-repeat-deal');
  moveDeal(app.ctx, deal.id, stages.find((s) => s.outcome === 'won')?.id ?? '');
  const eve = createContact(app.ctx, { email: 'eve@x.example', firstName: 'Eve' });
  createContract(app.ctx, {
    name: 'Gold care',
    contactId: eve.id,
    unit: 'hours',
    included: 5,
    endsOn: '2099-01-31',
  });
  await go('contracts', 'Service contracts');
  await button('Edit Gold care').click();
  await button('Plan a renewal deal').click();
  await page.getByLabel('Days before the contract ends').fill('30');
  await button('Save renewal').click();
  await see(/30 days before the contract ends/);
  await h.shot('money-contract-renewal');
  await go('deals', 'Deals');
  await page.getByRole('link', { name: 'Renewals' }).click();
  await see('Gold care');
  await h.shot('money-renewals');
  await button('Make it now').first().click();
  await page.getByRole('link', { name: 'Open the next deal' }).first().waitFor();
  expect(getRenewal(app.ctx, { dealId: deal.id })?.status).toBe('made');
  expect(h.errors).toEqual([]);
});

it('refunds part of a card payment only after a clear yes', async () => {
  const { page, go, see, app } = h;
  saveStripeAccount(app.ctx, { secretKey: 'sk_test_abcdefghijklmnop' });
  const fay = createContact(app.ctx, { email: 'fay@x.example' });
  const inv = createInvoice(app.ctx, {
    contactId: fay.id,
    lines: [{ name: 'Sofa', quantity: 1, unitPrice: 200 }],
  });
  issueInvoice(app.ctx, inv.id);
  recordPayment(app.ctx, inv.id, { amount: 200, method: 'stripe', reference: 'cs_1' });
  await go(`money/${inv.id}`, `INV-${String(inv.number)}`);
  await button('Refund').click();
  await page.getByLabel(/Amount to send back/).fill('50');
  await page.getByLabel(/Reason \(shown on the credit note\)/).fill('Scratched');
  expect(await button('Send £50.00 back').getAttribute('disabled')).not.toBeNull();
  await page.getByLabel(/Yes, send £50\.00/).check();
  await h.shot('money-refund-form');
  await button('Send £50.00 back').click();
  await see('sent back');
  await see(/£150\.00 not refunded/);
  await h.shot('money-refunded');
  expect(refundCalls).toHaveLength(1);
  expect(listRefunds(app.ctx, inv.id)).toHaveLength(1);
  expect(getInvoice(app.ctx, inv.id).balanceCents).toBe(0);
  expect(h.errors).toEqual([]);
});
