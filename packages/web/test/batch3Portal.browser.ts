import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createContact,
  createDeal,
  createInvoice,
  createPortalLink,
  createQuote,
  createTicket,
  getDealPlan,
  issueInvoice,
  listExpenses,
  listFiles,
  listNotifications,
  listWorkflows,
  relayPublicBaseUrl,
  relaySetupRequest,
  saveRelayConnection,
  saveSettings,
  setPaymentLink,
  type ChatModel,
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

/** A real 1 × 1 picture, so the browser can show it. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const lines = (...text: string[]) => [
  text.map((t, i) => ({ text: t, x: 0, y: 0.95 - i * 0.05, h: 0.03 })),
];
const model: ChatModel = {
  name: 'fake',
  chat: () => Promise.resolve({ content: '{}', toolCalls: [] }),
};

let h: Harness;
let base = '';
let relay: Server;
let customers: Browser;
let customer: Page;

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
const customerShot = async (name: string) => {
  if (process.env.SAM_SCREENSHOTS !== undefined)
    await customer.screenshot({
      path: `${process.env.SAM_SCREENSHOTS}/${name}.png`,
      fullPage: true,
    });
};
/** Looks again until it is so: the background work collects what customers send. */
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 100 && !ok(); i++) {
    await h.app.background.runJob('relay');
    await h.app.background.runJob('answers');
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(ok()).toBe(true);
};

beforeAll(async () => {
  h = await startHarness({
    model,
    deps: {
      fetch,
      readers: {
        pdf: () => Promise.resolve({ pages: 1, text: [''] }),
        picture: () =>
          Promise.resolve(
            lines(
              'The Flower Market',
              '12 Covent Garden, London',
              'Date: 01/12/2025',
              'Roses 35.00',
              'VAT 20% 7.00',
              'TOTAL £42.00',
            ),
          ),
      },
    },
  });
  saveSettings(h.app.ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hello@bloom.example',
    postalAddress: '1 Market Street',
    timezone: 'Europe/London',
    defaultCurrency: 'GBP',
  });
  base = await connectRelay();
  customers = await chromium.launch();
  customer = await customers.newPage({ viewport: { width: 390, height: 800 } });
}, 120_000);
afterAll(async () => {
  await customers.close();
  relay.close();
  await h.close();
});

it('shares files with a customer, who also sees their own money and sends a file back', async () => {
  const { app, page, go, see, shot } = h;
  const { ctx } = app;
  const mia = createContact(ctx, { firstName: 'Mia', lastName: 'Moss', email: 'mia@m.example' });
  const bo = createContact(ctx, { firstName: 'Bo', email: 'bo@b.example' });
  const inv = issueInvoice(
    ctx,
    createInvoice(ctx, {
      contactId: mia.id,
      lines: [{ name: 'Wedding flowers', quantity: 1, unitPrice: 420 }],
    }).id,
  );
  setPaymentLink(ctx, inv.id, {
    id: 'pl_1',
    url: 'https://buy.stripe.com/test_1',
    cents: inv.totalCents,
  });
  createInvoice(ctx, { contactId: mia.id, lines: [{ name: 'Draft', quantity: 1, unitPrice: 1 }] });
  issueInvoice(
    ctx,
    createInvoice(ctx, {
      contactId: bo.id,
      lines: [{ name: 'Secret of Bo', quantity: 1, unitPrice: 5 }],
    }).id,
  );
  const q = createQuote(ctx, {
    contactId: mia.id,
    title: 'Table flowers',
    lines: [{ name: 'Tables', quantity: 10, unitPrice: 30 }],
  });
  ctx.db.prepare("UPDATE quotes SET status = 'sent' WHERE id = ?").run(q.id);
  createTicket(ctx, { subject: 'Which day?', contactId: mia.id });
  const url = createPortalLink(ctx, mia.id).url ?? '';
  expect(url.startsWith(base)).toBe(true);

  await go(`contacts/${mia.id}`, 'Mia Moss');
  await page.getByLabel('Add a file').setInputFiles({
    name: 'Mood board.png',
    mimeType: 'image/png',
    buffer: PNG,
  });
  const share = page.getByLabel('Show Mood board.png in the customer portal');
  await share.waitFor();
  await share.check();
  await until(() => ctx.db.prepare('SELECT count(*) FROM portal_shares').pluck().get() === 1);
  await h.app.background.runJob('publish');
  await shot('portal-contact');

  await customer.goto(url);
  await customer.getByText('Mood board.png').first().waitFor();
  await customerShot('portal-phone');
  const text = (await customer.locator('body').textContent()) ?? '';
  expect(text).toContain('£420.00');
  expect(text).toContain('Table flowers');
  expect(text).not.toContain('Secret of Bo');
  expect(await customer.getByRole('link', { name: /^Pay/ }).getAttribute('href')).toContain(
    'buy.stripe.com',
  );
  const down = customer.waitForEvent('download');
  await customer.getByText('Mood board.png').first().click();
  expect((await down).suggestedFilename()).toBe('Mood board.png');

  await customer.getByLabel(/A picture or PDF/).setInputFiles({
    name: 'our venue.png',
    mimeType: 'image/png',
    buffer: PNG,
  });
  await customer.getByRole('button', { name: 'Send file' }).click();
  await customer.getByText(/Thank/).first().waitFor();
  await customerShot('portal-thanks');
  await until(() => listFiles(ctx, 'contact', mia.id).some((f) => f.name === 'our venue.png'));
  const me = ctx.db.prepare("SELECT id FROM users WHERE name = 'Sam'").pluck().get() as string;
  expect(listNotifications(ctx, me).items.map((n) => n.type)).toContain('portal.file');
  await go('contacts', 'Contacts');
  await go(`contacts/${mia.id}`, 'Mia Moss');
  await see('our venue.png');
  await shot('portal-contact-after');

  // The whole invoice, as a page of its own.
  await customer.goto(url);
  await customer
    .getByRole('link', { name: /^Open INV/ })
    .first()
    .click();
  await customer.getByText('Wedding flowers').first().waitFor();
  await customerShot('portal-invoice');

  // Not shared any more: gone from the page.
  await page.getByLabel('Show Mood board.png in the customer portal').uncheck();
  await until(() => ctx.db.prepare('SELECT count(*) FROM portal_shares').pluck().get() === 0);
  await h.app.background.runJob('publish');
  await customer.goto(url);
  expect(await customer.locator('body').textContent()).not.toContain('Mood board.png');
});

it('makes a plan with the buyer, who ticks their step through a private link', async () => {
  const { app, page, go, see, shot } = h;
  const { ctx } = app;
  const deal = createDeal(ctx, { name: 'Autumn wedding' });
  await go(`deals/${deal.id}`, 'Autumn wedding');
  await page.getByLabel('What has to be done').fill('Send the samples');
  await page.getByLabel('By (optional)').fill('2027-01-10');
  await button('Add step').click();
  await see('Send the samples');
  await page.getByText('Add a step').click();
  await page.getByLabel('What has to be done').fill('Pick a day');
  await page.getByLabel('Who does it').selectOption('buyer');
  await button('Add step').click();
  await page.getByRole('checkbox', { name: 'Pick a day' }).waitFor();
  await page.getByRole('checkbox', { name: 'Send the samples' }).check();
  await see(/done .* by Sam/);
  await button('Change step Pick a day').click();
  await page.getByLabel('What has to be done').first().fill('Pick the day');
  await button('Save step').click();
  await page.getByRole('checkbox', { name: 'Pick the day' }).waitFor();
  await page.getByLabel('What the buyer sees it is called').fill('Our wedding plan');
  await button('Save name').click();
  await button('Make a private link to the plan').click();
  const link = await page.getByLabel(/^Link to the plan/).inputValue();
  expect(link.startsWith(base)).toBe(true);
  await shot('plan-deal');

  await customer.goto(link);
  await customer.getByText('Our wedding plan').first().waitFor();
  await customerShot('plan-phone');
  await customer.getByRole('button', { name: 'Mark as done: Pick the day' }).click();
  await customer.getByText(/Thank/).first().waitFor();
  await until(() => getDealPlan(ctx, deal.id).steps.every((s) => s.doneAt !== null));
  await go('deals', 'Deals');
  await go(`deals/${deal.id}`, 'Autumn wedding');
  await see(/by the buyer/);
  await button('Stop the plan’s link').click();
  await button('Make a private link to the plan').waitFor();
  await customer.goto(link);
  expect(await customer.locator('body').textContent()).not.toContain('Pick the day');
  await button('Remove step Send the samples').click();
  await page.getByRole('checkbox', { name: 'Send the samples' }).waitFor({ state: 'detached' });
});

it('reads a receipt, lets a person check it, and warns about the same one again', async () => {
  const { app, page, go, see, shot } = h;
  await go('expenses', 'Expenses');
  const add = async () => {
    await button('Add from a receipt').click();
    await page.getByLabel('Photo or PDF of the receipt').setInputFiles({
      name: 'market.png',
      mimeType: 'image/png',
      buffer: PNG,
    });
    await see('Please check what SAM read');
    await page.getByLabel('Category').fill('Flowers');
  };
  await add();
  expect(await page.getByLabel('Shop').inputValue()).toBe('The Flower Market');
  expect(await page.getByLabel('Tax in the amount').inputValue()).toBe('7.00');
  expect(await page.getByLabel('Paid on').inputValue()).toBe('2025-12-01');
  await shot('receipt-form');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot('receipt-form-phone');
  await page.setViewportSize({ width: 1400, height: 900 });
  await button('Save expense').click();
  await button(/^Download the receipt for Flowers/).waitFor();
  expect(listExpenses(app.ctx, {})[0]).toMatchObject({ amountCents: 4200, taxCents: 700 });
  const down = page.waitForEvent('download');
  await button(/^Download the receipt for Flowers/).click();
  const path = (await (await down).path()) ?? '';
  expect(readFileSync(path).equals(PNG)).toBe(true);

  await add();
  await button('Save expense').click();
  await see('You may have saved this one already:');
  await shot('receipt-twice');
  expect(listExpenses(app.ctx, {})).toHaveLength(1);
  await button('Save it anyway').click();
  await button(/^Download the receipt for Flowers/)
    .nth(1)
    .waitFor();
  await shot('receipt-list');
});

it('offers “Read a document” as a step, and the new events to start from', async () => {
  const { app, page, go, see, shot, errors } = h;
  await go('automations', 'Automations');
  await button('New automation').click();
  await page.getByLabel('Name').fill('Read bills');
  await button('Read a document').click();
  await page.getByLabel('Fact 1', { exact: true }).fill('Invoice number');
  await button('Look for one more').click();
  await page.getByLabel('Fact 2', { exact: true }).fill('Total');
  await see(/invoiceNumber}}, .*total}}/);
  await shot('read-document-step');
  await button('Create draft').click();
  await button('Switch on').waitFor();
  expect(listWorkflows(app.ctx)[0]?.definition.nodes[0]).toMatchObject({
    action: 'read_document',
    params: {
      facts: [{ name: 'invoiceNumber', description: 'Invoice number' }, { name: 'total' }],
    },
  });
  expect(errors).toEqual([]);
});
