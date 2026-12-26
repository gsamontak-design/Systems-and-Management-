import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createContact,
  createContract,
  createInvoice,
  documentCode,
  getInvoice,
  issueInvoice,
  listContracts,
  payPageUrl,
  relayPublicBaseUrl,
  relaySetupRequest,
  saveRelayConnection,
  saveSettings,
  sendInvoice,
  withdrawUrl,
  type OutgoingEmail,
} from '@sam/core';
import { startHarness, type Browser, type Harness, type Page } from './harness.js';

type SqlValue = string | number | null | ArrayBuffer;
interface Fetcher {
  fetch: (r: Request, env?: unknown) => Promise<Response>;
}
// Loaded by address: the relay is written for Cloudflare, so its types don't fit the browser's.
const relayModule = new URL('../../relay/src/worker.ts', import.meta.url).href;
const { default: worker, RelaySite } = (await import(relayModule)) as {
  default: Fetcher;
  RelaySite: new (state: unknown) => Fetcher;
};
const { chromium } = createRequire(import.meta.url)('playwright') as {
  chromium: { launch: () => Promise<Browser> };
};

let h: Harness;
let relay: Server;
let customers: Browser;
let customer: Page;
const sent: OutgoingEmail[] = [];
const email = {
  send: (m: OutgoingEmail) => {
    sent.push(m);
    return Promise.resolve({ providerMessageId: `p${String(sent.length)}` });
  },
};

/** The relay on its own address, connected to this SAM (as in batch1Forms.browser.ts). */
async function connectRelay(): Promise<string> {
  const db = new Database(':memory:');
  const sql = {
    exec: (query: string, ...bindings: SqlValue[]) => {
      const st = db.prepare(query);
      const args = bindings.map((b) => (b instanceof ArrayBuffer ? Buffer.from(b) : b));
      if (!st.reader) {
        st.run(...args);
        return { toArray: () => [] };
      }
      const rows = (st.all(...args) as Record<string, unknown>[]).map((r) =>
        Object.fromEntries(
          Object.entries(r).map(([k, v]) => [k, Buffer.isBuffer(v) ? new Uint8Array(v).buffer : v]),
        ),
      );
      return { toArray: () => rows };
    },
  };
  const site = new RelaySite({ storage: { sql } });
  const env = {
    ADMIN_TOKEN: 'admin-token-that-is-long-enough-1234567890',
    SITES: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => site.fetch(r) }) },
  };
  let url = '';
  relay = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const r = await worker.fetch(
        new Request(`${url}${req.url ?? '/'}`, {
          method: req.method ?? 'GET',
          headers: req.headers as Record<string, string>,
          ...(chunks.length === 0 ? {} : { body: new Uint8Array(Buffer.concat(chunks)) }),
        }),
        env,
      );
      res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
      res.end(Buffer.from(await r.arrayBuffer()));
    })();
  });
  await new Promise<void>((r) => relay.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${String((relay.address() as AddressInfo).port)}`;
  const res = await fetch(`${url}/v1/sites`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}` },
    body: JSON.stringify(relaySetupRequest(h.app.ctx)),
  });
  const { siteId, pullKey } = (await res.json()) as { siteId: string; pullKey: string };
  return relayPublicBaseUrl(saveRelayConnection(h.app.ctx, { url, siteId, pullKey }));
}

const button = (name: string | RegExp) => h.page.getByRole('button', { name });
/** No screen may be wider than a phone. */
const fits = (p: Page) =>
  p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

beforeAll(async () => {
  h = await startHarness({
    deps: {
      // Only this computer: nothing here reaches the internet.
      fetch: (input: string | URL | Request, init?: RequestInit) =>
        new URL(input instanceof Request ? input.url : input).hostname === '127.0.0.1'
          ? fetch(input, init)
          : Promise.reject(new Error('offline')),
      makeSmtp: () => ({
        ...email,
        verify: () => Promise.resolve(),
        close: () => undefined,
      }),
    },
  });
  saveSettings(h.app.ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hello@bloom.example',
    postalAddress: '1 Market Street',
    timezone: 'Europe/Berlin',
    defaultCurrency: 'EUR',
  });
  const base = await connectRelay();
  saveSettings(h.app.ctx, { publicBaseUrl: base });
  await h.app.background.connections.saveMailbox(h.app.ctx, {
    preset: 'gmail',
    user: 'hello@bloom.example',
    password: 'pw',
  });
  customers = await chromium.launch();
  customer = await customers.newPage({ viewport: { width: 390, height: 800 } });
}, 120_000);
afterAll(async () => {
  await customers.close();
  relay.close();
  await h.close();
});

const invoiceFor = (firstName: string, unitPrice: number) => {
  const { ctx } = h.app;
  const c = createContact(ctx, { firstName, email: `${firstName.toLowerCase()}@mail.example` });
  const draft = createInvoice(ctx, {
    contactId: c.id,
    currency: 'EUR',
    lines: [{ name: 'Roses', quantity: 1, unitPrice }],
  });
  return issueInvoice(ctx, draft.id);
};

it('shows how to pay into the bank account, and proves an invoice is real', async () => {
  const { app, page, go, shot, see } = h;
  const { ctx } = app;
  await app.background.runJob('publish');
  await go('ways-to-pay', 'Ways to pay');
  await button('Add a bank account').click();
  await page.getByLabel('Currency').fill('EUR');
  await page.getByLabel('Name on the account').fill('Bloom GmbH');
  await page.getByLabel(/^IBAN/).fill('DE89 3704 0044 0532 0130 01');
  await page.getByLabel(/Your SAM password/).fill('correct horse battery');
  await button('Save the ways to pay').click();
  await see('The IBAN is not a right account number');
  await page.getByLabel(/^IBAN/).fill('DE89 3704 0044 0532 0130 00');
  await page.getByLabel(/^PayPal.me name/).fill('bloomflowers');
  await button('Save the ways to pay').click();
  await see(/and 1 got an email/);
  expect(sent.at(-1)?.text).toContain('EUR account ending 3000');
  await button('Switch the pages on').click();
  await see('These pages are on.');
  await shot('ways-to-pay');

  const inv = invoiceFor('Ann', 119);
  await sendInvoice(ctx, email, inv.id);
  await app.background.runJob('publish');
  await go(`money/${inv.id}`, 'INV-1001');
  await see('No card fee. Your bank may have its own charges.');
  await page.getByRole('img', { name: 'Scan this with your banking app' }).waitFor();
  await shot('invoice-ways');

  await customer.goto(payPageUrl(ctx, inv.id) ?? '');
  await customer.getByText('DE89 3704 0044 0532 0130 00').waitFor();
  expect(await fits(customer)).toBe(true);
  await h.shotOf(customer, 'pay-page');
  // Looking at the page pays nothing.
  expect(getInvoice(ctx, inv.id).status).toBe('open');

  const code = documentCode(ctx, 'invoice', inv.id)?.code ?? '';
  const check = (payPageUrl(ctx, inv.id) ?? '').replace(/pay\/.*/, 'check');
  await customer.goto(check);
  await customer.getByLabel('The code on the invoice or quote').fill('WRONG-CODE');
  await customer.getByRole('button', { name: 'Check it' }).click();
  await customer.getByText('We can’t confirm this').waitFor();
  await h.shotOf(customer, 'check-unknown');
  await customer.getByLabel('The code on the invoice or quote').fill(code);
  await customer.getByRole('button', { name: 'Check it' }).click();
  await customer.getByText('Yes, this is from us').waitFor();
  expect(await fits(customer)).toBe(true);
  await h.shotOf(customer, 'check-real');

  // Another account: whoever has the old one can be told, after a person says so.
  await go('ways-to-pay', 'Ways to pay');
  await page.getByLabel(/^IBAN/).fill('NL91 ABNA 0417 1643 00');
  await page.getByLabel(/Your SAM password/).fill('correct horse battery');
  await button('Save the ways to pay').click();
  await see('Customers who still have your old account');
  await shot('old-account');
  await button('Email 1 customer').click();
  await see('Sent to 1.');
  expect(sent.at(-1)?.to).toBe('ann@mail.example');
  expect(sent.at(-1)?.text).toContain('NL91 ABNA 0417 1643 00');
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await fits(page)).toBe(true);
  await shot('ways-to-pay-phone');
  await page.setViewportSize({ width: 1400, height: 900 });
  expect(h.errors).toEqual([]);
});

const bankFile = (name: string, text: string) => ({
  name,
  mimeType: 'text/plain',
  buffer: Buffer.from(text),
});

it('reads a bank file, records what fits with one click, and undoes it', async () => {
  const { app, page, go, shot, see } = h;
  const { ctx } = app;
  const [ben, cleo] = [invoiceFor('Ben', 80), invoiceFor('Cleo', 45)];
  const today = new Date().toISOString().slice(0, 10);
  const csv = [
    'Date;Payer;Text;Amount',
    `${today};Someone;INV-${String(ben.number)};80,00`,
    `${today};Cleo;flowers INV-${String(cleo.number)};50,00`,
    `${today};Shop;paper;-12,00`,
  ].join('\n');
  await go('bank-payments', 'Bank payments');
  await see('Nothing is waiting.');
  await page.getByLabel('The file from your bank').setInputFiles(bankFile('bank.csv', csv));
  await see('Which column is what?');
  await page.getByLabel(/^Date/).selectOption({ label: 'Date' });
  await page.getByLabel('Amount (or money in)').selectOption({ label: 'Amount' });
  await page.getByLabel('How amounts are written').selectOption({ label: '1.234,56' });
  await page.getByLabel('Who paid').selectOption({ label: 'Payer' });
  await page.getByLabel('Text or reference').selectOption({ label: 'Text' });
  await page.getByLabel('Currency of this account').fill('EUR');
  await shot('bank-columns');
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await fits(page)).toBe(true);
  await page.setViewportSize({ width: 1400, height: 900 });
  await button('Read the file').click();
  await see('2 new payments found. 1 left out: money that went out or back.');
  await shot('bank-waiting');
  await page.getByLabel(/^Record €50\.00/).check();
  await button('Record 2 payments').click();
  await see('2 payments recorded. There is a task for what was paid too much.');
  expect(getInvoice(ctx, ben.id).status).toBe('paid');
  expect(getInvoice(ctx, cleo.id).status).toBe('paid');
  await shot('bank-done');

  await page.getByLabel('The file from your bank').setInputFiles(bankFile('bank.csv', csv));
  await see('Nothing new in this file. 2 already known, not counted again.');
  await page.getByRole('button', { name: 'Undo' }).first().click();
  await see('Undone.');
  const open = [ben, cleo].filter((i) => getInvoice(ctx, i.id).status === 'open');
  expect(open).toHaveLength(1);
  await button('Choose invoices').click();
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await fits(page)).toBe(true);
  await shot('bank-phone');
  await page.setViewportSize({ width: 1400, height: 900 });
  expect(h.errors).toEqual([]);
});

it('makes the accounting files once the codes are set, and leaves out what was put in', async () => {
  const { app, page, go, shot, see } = h;
  invoiceFor('Dora', 100);
  await go('accounting', 'Accounting files');
  await page.getByLabel('Period', { exact: true }).selectOption({ label: 'This year' });
  await page.getByLabel('Your accounting program').selectOption({ label: 'Sage 50' });
  await see('Fill in below first');
  await page.getByLabel('Account for sales').fill('4000');
  await page.getByLabel('Bank account').fill('1200');
  await page.getByLabel('Customer account for all sales from SAM').fill('SAMWEB');
  await page.getByLabel(/^Tax code for sales/).fill('T1');
  await button('Save the codes').click();
  await see('Saved.');
  await button('Download the files').waitFor();
  await shot('accounting');
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await fits(page)).toBe(true);
  await page.setViewportSize({ width: 1400, height: 900 });
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    button('Download the files').click(),
  ]);
  expect(file.suggestedFilename()).toMatch(/^sage .*\.zip$/);
  await button('Mark these as put in').click();
  await see('marked as put in');
  expect(app.ctx.db.prepare('SELECT count(*) FROM accounting_sent').pluck().get()).not.toBe(0);
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await fits(page)).toBe(true);
  await shot('accounting-phone');
  await page.setViewportSize({ width: 1400, height: 900 });
  expect(h.errors).toEqual([]);
});

it('lets a customer withdraw in two steps, with a receipt, a task and a mark', async () => {
  const { app, page, go, shot, see } = h;
  const { ctx } = app;
  const inv = invoiceFor('Emma', 60);
  await go('withdrawals', 'Withdrawals');
  await see('Nobody has withdrawn.');
  await page.getByLabel(/Other things bought/).check();
  await page.getByLabel(/^What is excluded/).fill('things made to your measure');
  await button('Save').click();
  await see('Please read the note first');
  await page.getByLabel('I have read this').check();
  await button('Save').click();
  await see('Saved, and online.');
  await shot('withdraw-settings');

  const url = withdrawUrl(ctx) ?? '';
  await customer.goto(url);
  await customer.getByLabel('Your name').fill('Emma');
  await customer.getByLabel(/^Which contract/).fill(`INV-${String(inv.number)}`);
  await customer.getByLabel(/^Your email address/).fill('emma@mail.example');
  expect(await fits(customer)).toBe(true);
  await h.shotOf(customer, 'withdraw-1');
  await customer.getByRole('button', { name: 'Continue' }).click();
  await customer.getByRole('button', { name: 'Confirm withdrawal' }).waitFor();
  await h.shotOf(customer, 'withdraw-2');
  await customer.getByRole('button', { name: 'Confirm withdrawal' }).click();
  await customer.getByText('Your withdrawal is received').waitFor();
  expect(await fits(customer)).toBe(true);
  await h.shotOf(customer, 'withdraw-receipt');

  await app.background.runJob('relay');
  await app.background.runJob('bookings');
  expect(sent.at(-1)?.to).toBe('emma@mail.example');
  expect(sent.at(-1)?.text).toContain('This is your receipt');
  await go(`money/${inv.id}`, `INV-${String(inv.number)}`);
  await see(/Emma withdrew from/);
  await go('withdrawals', 'Withdrawals');
  await see('14 days after that is');
  await shot('withdrawals');
  await button('Mark as dealt with').click();
  await button('Open it again').waitFor();
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await fits(page)).toBe(true);
  await shot('withdrawals-phone');
  await page.setViewportSize({ width: 1400, height: 900 });
  // Nothing was paid back or cancelled.
  expect(getInvoice(ctx, inv.id).status).toBe('open');
  expect(h.errors).toEqual([]);
});

it('pauses a contract, tells the customer, and reports what contracts bring in', async () => {
  const { app, page, go, shot, see } = h;
  const c = createContact(app.ctx, { firstName: 'Finn', email: 'finn@mail.example' });
  createContract(app.ctx, {
    name: 'Garden care',
    contactId: c.id,
    startsOn: '2026-01-01',
    endsOn: '2031-12-31',
    unit: 'hours',
    included: 5,
    monthly: 40,
  });
  await go('contracts', 'Service contracts');
  await see('What contracts bring in');
  await button('Edit Garden care').click();
  await page.getByLabel('First paused day').fill('2031-03-01');
  await page.getByLabel('Last paused day').fill('2031-03-10');
  await page.getByLabel('Tell Finn by email').check();
  await button('Pause').click();
  await see('and the customer was told by email.');
  expect(sent.at(-1)?.to).toBe('finn@mail.example');
  expect(listContracts(app.ctx)[0]?.endsOn).toBe('2032-01-10');
  await shot('contract-pause');
  await button('End this pause').click();
  await see('The pause has ended.');
  expect(listContracts(app.ctx)[0]?.endsOn).toBe('2031-12-31');
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await fits(page)).toBe(true);
  await shot('contract-phone');
  await page.setViewportSize({ width: 1400, height: 900 });
  expect(h.errors).toEqual([]);
});
