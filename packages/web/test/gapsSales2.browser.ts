import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createCompany,
  createContact,
  createDeal,
  createProduct,
  createQuote,
  createUser,
  decideQuote,
  defineCustomField,
  ensureDefaultPipeline,
  getContact,
  getDeal,
  getCompany,
  issueInvoice,
  createInvoice,
  listCompanies,
  moveDeal,
  recordPayment,
  saveSettings,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
}, 120_000);
afterAll(() => h.close());

const button = (name: string | RegExp) => h.page.getByRole('button', { name });

it('gives a company its own prices and uses them on an invoice', async () => {
  const { page, go, see, app } = h;
  createProduct(app.ctx, { name: 'Vase', unitPrice: 10, currency: 'USD' });
  const shop = createCompany(app.ctx, { name: 'Corner Shop' });
  const ann = createContact(app.ctx, { email: 'ann@shop.example', companyId: shop.id });
  await go('products', 'Products');
  await button('New price list').click();
  await page.getByLabel('Price list name').fill('Trade');
  await page.getByLabel('Price 1 product').selectOption({ label: 'Vase' });
  await page.getByLabel('Price 1 each').fill('8');
  await button('Add price').click();
  await page.getByLabel('Price 2 product').selectOption({ label: 'Vase' });
  await page.getByLabel('Price 2 from how many').fill('10');
  await page.getByLabel('Price 2 each').fill('6');
  await button('Save price list').click();
  await see(/each from 10/);
  await h.shot('price-lists');

  await go(`companies/${shop.id}`, 'Corner Shop');
  await button('Edit').click();
  await page.getByLabel('Price list').selectOption({ label: 'Trade' });
  await page.getByLabel('Country').fill('Spain');
  await button('Save company').click();
  await see('Trade');
  await see('Spain');

  await go('money', 'Money');
  await button('New invoice').click();
  await page.getByLabel('Customer', { exact: true }).selectOption(ann.id);
  await page.getByLabel('Line 1 product').selectOption({ label: 'Vase' });
  await see('Trade');
  await page.getByLabel('Line 1 quantity').fill('12');
  await page.locator('input[aria-label="Line 1 price"][placeholder="6.00"]').waitFor();
  await h.shot('invoice-own-price');
  await button('Save invoice').click();
  await see(/72\.00/);
  expect(getContact(app.ctx, ann.id).companyId).toBe(shop.id);
  expect(h.errors).toEqual([]);
});

it('credits part of a paid invoice, says who sends the refund, and downloads PDFs', async () => {
  const { page, go, see, app } = h;
  saveSettings(app.ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High Street',
  });
  const bea = createContact(app.ctx, { email: 'bea@x.example' });
  const invoice = createInvoice(app.ctx, {
    contactId: bea.id,
    lines: [{ name: 'Chair', quantity: 4, unitPrice: 25 }],
  });
  issueInvoice(app.ctx, invoice.id);
  recordPayment(app.ctx, invoice.id, { amount: 100, method: 'cash' });
  const label = `INV-${String(invoice.number)}`;
  await go(`money/${invoice.id}`, label);
  await button('New credit note').click();
  await see(/does not send any money back/);
  await page.getByLabel('What to credit').selectOption('lines');
  await page.getByLabel(/How many Chair to credit/).fill('1');
  await page.getByLabel(/^Reason/).fill('One was broken');
  await button('Save credit note').click();
  await see('One was broken');
  await see(/SAM does not move money: send the refund yourself/);
  await h.shot('credit-note');
  for (const name of [label, 'CN-1001']) {
    const [file] = await Promise.all([
      page.waitForEvent('download'),
      button(`Download ${name} PDF`).click(),
    ]);
    expect(file.suggestedFilename()).toBe(`${name}.pdf`);
  }
  expect(h.errors).toEqual([]);
});

it('takes an accepted quote through deliveries to an invoice', async () => {
  const { page, go, see, app } = h;
  const cy = createContact(app.ctx, { email: 'cy@x.example' });
  const quote = createQuote(app.ctx, {
    title: 'Office tables',
    contactId: cy.id,
    lines: [{ name: 'Table', quantity: 4, unitPrice: 50 }],
  });
  app.ctx.db.prepare("UPDATE quotes SET status = 'sent' WHERE id = ?").run(quote.id);
  decideQuote(app.ctx, quote.id, { decision: 'accepted', by: 'Cy' });
  await go(`quotes/${quote.id}`, /Office tables/);
  await button('Make order').click();
  await page.getByLabel('Table delivered so far').fill('1');
  await button('Save deliveries').click();
  await see('part delivered');
  await h.shot('sales-order');
  await page.getByLabel('Table to invoice now').fill('1');
  await button('Make invoice').click();
  await see(/^INV-/);
  await see(/50\.00/);
  await go('sales-orders', 'Sales orders');
  await page.getByRole('link', { name: 'SO-1001' }).click();
  expect(await page.getByLabel('Table to invoice now').inputValue()).toBe('3');
  expect(h.errors).toEqual([]);
});

it('shares a deal’s credit, scores it and edits its own fields', async () => {
  const { page, go, see, app } = h;
  createUser(app.ctx, {
    email: 'dee@x.example',
    name: 'Dee',
    role: 'staff',
    password: 'correct horse battery',
  });
  defineCustomField(app.ctx, { objectType: 'deal', key: 'venue', label: 'Venue', type: 'text' });
  const deal = createDeal(app.ctx, { name: 'Big wedding', amount: 900 });
  await go(`deals/${deal.id}`, 'Big wedding');
  await see(/Not enough history yet/);
  await button('Share the credit').click();
  await page.getByRole('combobox', { name: 'Person 1' }).selectOption({ label: 'Sam' });
  await page.getByLabel('Share 1 (%)').fill('70');
  await page.getByRole('combobox', { name: 'Person 2' }).selectOption({ label: 'Dee' });
  await see(/120% shared: it must add up to 100%/);
  await page.getByLabel('Share 2 (%)').fill('30');
  await button('Save shares').click();
  await see('Dee 30%');
  await button('Edit fields').click();
  await page.getByLabel('Venue').fill('Old mill');
  await button('Save fields').click();
  await see('Old mill');
  expect(getDeal(app.ctx, deal.id).custom).toEqual({ venue: 'Old mill' });
  await h.shot('deal-sales');

  const stages = ensureDefaultPipeline(app.ctx).stages;
  for (let i = 0; i < 20; i++) {
    const outcome = i % 2 === 0 ? 'won' : 'lost';
    const d = createDeal(app.ctx, { name: `Old ${String(i)}`, amount: 100 });
    moveDeal(app.ctx, d.id, stages.find((s) => s.outcome === outcome)?.id ?? '');
  }
  await go('deals', 'Deals');
  await go(`deals/${deal.id}`, 'Big wedding');
  await see('out of 100');
  await h.shot('deal-score');
  expect(h.errors).toEqual([]);
});

it('sets up a territory and shows a reapply before doing it', async () => {
  const { page, go, see, app } = h;
  const old = createContact(app.ctx, { email: 'old@lyon.example', country: 'France' });
  await go('team', 'Team');
  await button('New territory').click();
  await page.getByLabel('Territory name').fill('France');
  await page.getByLabel('Goes to').selectOption({ label: 'Dee' });
  await page.getByLabel(/^Countries/).fill('France, Monaco');
  await button('See who fits today').click();
  await see(/1 contact and 0 companies fit, for example old@lyon\.example/);
  await button('Save territory').click();
  await see('Countries: France, Monaco');
  await button('Show what would change').click();
  await page.getByRole('row', { name: /old@lyon\.example — Dee France/ }).waitFor();
  expect(getContact(app.ctx, old.id).ownerId).toBeNull();
  await h.shot('territories');
  await button('Change 1 owner').click();
  await see('Done: 1 changed.');
  expect(getContact(app.ctx, old.id).ownerId).not.toBeNull();
  expect(h.errors).toEqual([]);
});

it('asks for what must be filled in, and edits a company’s own fields', async () => {
  const { page, go, see, app } = h;
  defineCustomField(app.ctx, { objectType: 'company', key: 'vat', label: 'VAT no', type: 'text' });
  await go('fields', 'Fields');
  await page.getByLabel('Customer needs Postcode').check();
  await button('Save what is needed').click();
  await see('Saved.');
  await h.shot('entry-rules');
  await page.getByLabel('Record type').selectOption('company');
  await page.getByLabel('Every company needs VAT no').check();
  await button('Save what is needed').click();
  await see('Saved.');

  await go('contacts', 'Contacts');
  await button('New contact').click();
  await page.getByLabel('Email').fill('new@x.example');
  await page.getByLabel('Stage').nth(1).selectOption('customer');
  await page.getByLabel('Postcode').fill('AB1 2CD');
  await button('Add contact').click();
  await see('AB1 2CD');

  await go('companies', 'Companies');
  await button('New company').click();
  await page.getByLabel('Company name').fill('Mill Ltd');
  await button('Add company').click();
  await see(/VAT no/);
  await page.locator('[role="alert"]').first().waitFor();
  await page.getByLabel('VAT no').fill('GB123');
  await button('Add company').click();
  await see('GB123');
  const made = listCompanies(app.ctx, { search: 'Mill Ltd' }).items[0];
  expect(getCompany(app.ctx, made?.id ?? '').custom).toEqual({ vat: 'GB123' });
  expect(h.errors).toEqual([]);
});

it('shows how people move through the funnel', async () => {
  const { page, go, app } = h;
  const eve = createContact(app.ctx, { email: 'eve@x.example' });
  createDeal(app.ctx, { name: 'Eve’s party', contactId: eve.id });
  await go('reports', 'Reports');
  const table = page.getByRole('table', { name: 'Funnel' });
  await table.getByRole('row', { name: /Had a deal 1 / }).waitFor();
  await page.getByLabel('Visited your website').check();
  await table.getByRole('row', { name: /Visited your website 0/ }).waitFor();
  await h.shot('funnel');
  expect(h.errors).toEqual([]);
});
