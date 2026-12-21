import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createCompany,
  createContact,
  createProduct,
  createProject,
  createTicket,
  getSettings,
  getStock,
  listChangeRequests,
  listContracts,
  listExpenses,
  listFiles,
  listFileLinks,
  listStatusServices,
  logTime,
  listUsers,
  receiveFileOpen,
  saveRelayConnection,
  saveSettings,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

/** Business hours, contracts, stock, changes, status page, expenses, health, shared documents. */
let h: Harness;

beforeAll(async () => {
  h = await startHarness();
  saveSettings(h.app.ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
}, 120_000);

afterAll(async () => {
  await h.close();
});

const button = (name: string | RegExp, exact = true) => h.page.getByRole('button', { name, exact });
const field = (name: string) => h.page.getByLabel(name, { exact: true });
const combo = (name: string) => h.page.getByRole('combobox', { name, exact: true });
const badge = (text: string) => h.page.locator('.badge').filter({ hasText: text }).first();

describe('service, stock and customer screens', () => {
  it('business hours: set them and clear them', async () => {
    await h.go('targets', 'Response targets');
    await h.see(/count day and night/);
    await field('Always open').uncheck();
    await field('Opens at').fill('08:30');
    await field('Sat').check();
    await h.shot('business-hours');
    await button('Save business hours').click();
    await h.see(/only the time inside these hours/);
    await h.see(/Time on them does not count/);
    expect(getSettings(h.app.ctx)?.businessHours).toEqual({
      days: [1, 2, 3, 4, 5, 6],
      start: '08:30',
      end: '17:00',
    });
    await field('Always open').check();
    await button('Save business hours').click();
    await h.see(/count day and night/);
    expect(getSettings(h.app.ctx)?.businessHours).toBeUndefined();
    expect(h.errors).toEqual([]);
  }, 60_000);

  it('contracts: new, edit, what is left, and covered on the ticket', async () => {
    const { ctx } = h.app;
    const acme = createCompany(ctx, { name: 'Acme Ltd' });
    const ann = createContact(ctx, {
      email: 'ann@acme.example',
      firstName: 'Ann',
      companyId: acme.id,
    });
    const ticket = createTicket(ctx, { subject: 'Printer jams', contactId: ann.id });
    await h.go(`tickets/${ticket.id}`, /Printer jams/);
    await h.see('No service contract for this customer.');
    await h.go('contracts', 'Service contracts');
    await h.see('No service contracts yet.');
    await button('New contract').click();
    await field('Contract name').fill('Care plan');
    await combo('Company').selectOption({ label: 'Acme Ltd' });
    await field('How many').fill('2');
    await button('Save contract').click();
    await h.see(/2h left of 2h/);
    logTime(ctx, listUsers(ctx)[0]?.id ?? '', { ticketId: ticket.id, minutes: 100 });
    await button('Edit Care plan').click();
    await field('Notes').fill('Ask Ann first');
    await button('Save contract').click();
    await badge('Nearly used up').waitFor();
    await h.shot('contracts');
    expect(listContracts(ctx)[0]).toMatchObject({ notes: 'Ask Ann first', included: 120 });
    await h.go(`tickets/${ticket.id}`, /Printer jams/);
    await badge('Covered').waitFor();
    await h.shot('ticket-covered');
    await h.go(`companies/${acme.id}`, 'Acme Ltd');
    await h.see('Service contracts (1)');
    expect(h.errors).toEqual([]);
  }, 60_000);

  it('suppliers, stock and purchase orders', async () => {
    const { ctx } = h.app;
    const vase = createProduct(ctx, { name: 'Vase', unitPrice: 20 });
    await h.go('suppliers', 'Suppliers');
    await button('New supplier').click();
    await field('Supplier name').fill('Glassworks');
    await button('Save supplier').click();
    await button('Edit Glassworks').click();
    await field('Phone').fill('0123');
    await button('Save supplier').click();
    await h.page.getByRole('cell', { name: '0123' }).waitFor();
    await h.shot('suppliers');

    await h.go('stock', 'Stock');
    await field('Count a product').selectOption({ label: 'Vase' });
    await h.see('Vase: 0 in stock');
    await field('Warn when this many are left').fill('2');
    await button('Save warning').click();
    await badge('Low').waitFor();

    await h.go('purchase-orders', 'Purchase orders');
    await button('New order').click();
    await combo('Supplier').selectOption({ label: 'Glassworks' });
    await field('Product on line 1').selectOption({ label: 'Vase' });
    await field('Quantity on line 1').fill('5');
    await field('Cost each on line 1').fill('4.50');
    await button('Add a line').click();
    await field('Description of line 2').fill('Delivery');
    await field('Cost each on line 2').fill('10');
    await h.shot('order-form');
    await button('Save order').click();
    await h.see('← All orders');
    await h.see(/Total .*32\.50/);
    await button('Mark as ordered').click();
    await field('Vase (5 to come)').fill('3');
    await field('Delivery (1 to come)').fill('0');
    await button('Record delivery').click();
    await field('Vase (2 to come)').waitFor();
    expect(getStock(ctx, vase.id).onHand).toBe(3);
    await h.shot('order');
    await button('Record delivery').click();
    await badge('Arrived').waitFor();
    expect(getStock(ctx, vase.id).onHand).toBe(5);

    await h.go('stock', 'Stock');
    await button('Open stock of Vase').click();
    await field('Quantity').fill('1');
    await button('Save stock change').click();
    await h.see('Vase: 4 in stock');
    await h.page.getByRole('link', { name: 'order 1' }).first().waitFor();
    await h.shot('stock');
    expect(h.errors).toEqual([]);
  }, 60_000);

  it('change requests: plan, ask, approve, finish', async () => {
    const { ctx } = h.app;
    const ticket = createTicket(ctx, { subject: 'Calls drop' });
    await h.go('changes', 'Change requests');
    await button('New change request').click();
    await field('What will change').fill('New router');
    await field('Why').fill('The old one drops calls');
    await field('Planned start').fill('2030-01-10T18:00');
    await button('Save change request').click();
    await h.see('← All change requests');
    await button('Ask for approval').click();
    await h.see(/how to undo it/);
    await button('Edit').click();
    await field('How to undo it if it goes wrong').fill('Plug the old one back in');
    await button('Save change request').click();
    await h.page.locator('dd').filter({ hasText: 'Plug the old one' }).waitFor();
    expect(listChangeRequests(ctx)[0]?.startsAt).toBe(new Date('2030-01-10T18:00').toISOString());
    await field('Link a ticket').selectOption({ label: `#${String(ticket.number)} Calls drop` });
    await button('Unlink Calls drop').waitFor();
    await button('Ask for approval').click();
    await badge('Waiting for a yes').waitFor();
    await h.go('approvals', 'Approvals');
    await h.see('Change requests waiting for you');
    await h.shot('change-approval');
    await button('Approve').click();
    await h.see('Nothing is waiting.');
    await h.go(`tickets/${ticket.id}`, /Calls drop/);
    await h.page.getByRole('link', { name: 'New router' }).click();
    await field('How it went (optional)').fill('All calm');
    await button('Mark as done').click();
    await h.see(/All calm/);
    await h.shot('change');
    expect(listChangeRequests(ctx)[0]?.status).toBe('done');
    expect(h.errors).toEqual([]);
  }, 60_000);

  it('status page: services, a problem, updates', async () => {
    const { ctx } = h.app;
    await h.go('status', 'Status page');
    await h.see(/Connect the relay/);
    await button('Add a service').click();
    await field('Service name').fill('Web shop');
    await button('Save service').click();
    await field('State of Web shop').selectOption('maintenance');
    await badge('Maintenance').waitFor();
    await button('Report a problem').click();
    await field('What is wrong, in a few words').fill('Checkout is slow');
    await combo('Which service (empty: all)').selectOption({ label: 'Web shop' });
    await combo('State of that service').selectOption('slow');
    await field('First update').fill('We are looking into it.');
    await button('Publish problem').click();
    await badge('Happening now').waitFor();
    expect(listStatusServices(ctx)[0]?.state).toBe('slow');
    await button('Add an update to Checkout is slow').click();
    await field('Update').fill('Fixed.');
    await field('This is solved').check();
    await button('Publish update').click();
    await badge('Solved').waitFor();
    await h.shot('status-page');
    expect(listStatusServices(ctx)[0]?.state).toBe('working');
    expect(h.errors).toEqual([]);
  }, 60_000);

  it('expenses: add, bill, totals, on the project', async () => {
    const { ctx } = h.app;
    const co = createCompany(ctx, { name: 'Oak Cafe' });
    const project = createProject(ctx, { name: 'Shop fit', companyId: co.id });
    await h.go('expenses', 'Expenses');
    await button('Add an expense').click();
    await field('Amount').fill('120.50');
    await field('Category').fill('Materials');
    await combo('Project').selectOption({ label: 'Shop fit' });
    await field('The customer pays this back').check();
    await button('Save expense').click();
    await badge('To bill').waitFor();
    await h.see('Totals by project');
    await h.page.getByLabel(/^Choose Materials/).check();
    await h.shot('expenses');
    await button('Put on a new invoice').click();
    await h.see(/^Materials/);
    await h.page.locator('h1').filter({ hasText: 'Expenses' }).waitFor({ state: 'hidden' });
    expect(listExpenses(ctx)[0]?.invoiceId).not.toBeNull();
    await h.go(`projects/${project.id}`, 'Shop fit');
    await h.see(/of it for the customer to pay back/);
    expect(h.errors).toEqual([]);
  }, 60_000);

  it('customer health: the list and the card', async () => {
    await h.go('health', 'Customer health');
    await h.page.getByRole('link', { name: 'Acme Ltd' }).click();
    await h.page.locator('h1').filter({ hasText: 'Acme Ltd' }).waitFor();
    await h.see('Customer health');
    await h.see(/^Not counted:/);
    await h.shot('company-health');
    await h.go('health', 'Customer health');
    await h.shot('health');
    expect(h.errors).toEqual([]);
  }, 60_000);

  it('documents: share a file, see opens, turn it off', async () => {
    const { ctx } = h.app;
    // Nothing listens there: the link is made, and goes online later.
    saveRelayConnection(ctx, {
      url: 'https://relay.invalid',
      siteId: 'site_abcdefghijklmnop',
      pullKey: 'k'.repeat(32),
    });
    const bea = createContact(ctx, { firstName: 'Bea' });
    await h.go(`contacts/${bea.id}`, 'Bea');
    await h.page
      .getByLabel('Add a file')
      .setInputFiles({ name: 'offer.txt', mimeType: 'text/plain', buffer: Buffer.from('Hello') });
    await button('Share offer.txt').click();
    await field('Link works for (days)').fill('7');
    await button('Make a private link').click();
    await h.see(/Not opened yet/);
    const url = await h.page
      .getByLabel(/^Private link/)
      .first()
      .inputValue();
    const file = listFiles(ctx, 'contact', bea.id)[0];
    const id = createHash('sha256')
      .update(url.split('/').at(-1) ?? '')
      .digest('hex');
    receiveFileOpen(ctx, { id }, { key: 'one', at: ctx.now() });
    await h.go('contacts', 'Contacts');
    await h.go(`contacts/${bea.id}`, 'Bea');
    await button('Share offer.txt').click();
    await h.see(/Opened once/);
    await h.shot('document-link');
    await button('Turn off').click();
    await h.see(/Turned off on/);
    expect(listFileLinks(ctx, file?.id ?? '')[0]?.live).toBe(false);
    expect(h.errors).toEqual([]);
  }, 60_000);
});
