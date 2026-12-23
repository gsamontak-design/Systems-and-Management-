import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  addNote,
  createContact,
  createDeal,
  createProduct,
  createUser,
  ensureDefaultPipeline,
  getQuote,
  listSignatures,
  relayPublicBaseUrl,
  relaySetupRequest,
  saveRelayConnection,
  saveSettings,
  sha256,
  type ChatModel,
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

/** What the local AI would find in the note below; one item is not something Bloom sells. */
const model: ChatModel = {
  name: 'fake',
  chat: () =>
    Promise.resolve({
      content: JSON.stringify({
        title: 'Wedding flowers',
        items: [
          { said: 'ten table posies', product: 'Table posy', quantity: 10 },
          { said: 'a chocolate fountain', product: null, quantity: 1 },
        ],
      }),
      toolCalls: [],
    }),
};

const MAILBOX = {
  preset: 'gmail',
  user: 'hello@bloom.example',
  password: 'pw',
};

let h: Harness;
let relay: Server;
let customers: Browser;
let customer: Page;
const mails: OutgoingEmail[] = [];
const customerErrors: string[] = [];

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
/** The newest email whose text has it; the background work sends them. */
const mailed = async (what: RegExp) => {
  for (let i = 0; i < 100; i++) {
    const found = mails.findLast((m) => what.test(m.text))?.text.match(what)?.[1];
    if (found !== undefined) return found;
    await h.app.background.runJob('relay');
    await h.app.background.runJob('publish');
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`No email with ${String(what)}`);
};
const saved = async (press: string | RegExp) => {
  const waiting = h.page.waitForEvent('download');
  await button(press).click();
  const d = await waiting;
  return { name: d.suggestedFilename(), bytes: readFileSync((await d.path()) ?? '') };
};
/** No page may be wider than a phone. */
const fits = async (page: Page) => {
  const wide = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(wide).toBeLessThanOrEqual(1);
};
/** Opens the link in the newest email and signs, as the customer would on a phone. */
async function customerSigns(name: string, shot?: string) {
  const link = await mailed(/(https?:\/\/\S+\/sign\/\S+)/);
  await customer.goto(link);
  await customer.getByText('Read and sign').first().waitFor();
  mails.length = 0;
  await customer.getByRole('button', { name: 'Email me a code' }).click();
  const code = await mailed(/\b(\d{3} ?\d{3})\b/);
  // The page learns the code's check a moment after the email is sent.
  await h.app.background.runJob('publish');
  await customer.getByLabel(/6-digit code/).fill(code);
  await customer.getByLabel(/Type your full name/).fill(name);
  // A first try, taken away again.
  await customer.locator('#sheet').click();
  await customer.getByRole('button', { name: 'Clear the drawing' }).click();
  const box = await customer.locator('#sheet').boundingBox();
  if (box === null) throw new Error('nowhere to draw');
  await customer.mouse.move(box.x + 40, box.y + 60);
  await customer.mouse.down();
  await customer.mouse.move(box.x + 120, box.y + 20, { steps: 6 });
  await customer.mouse.move(box.x + 220, box.y + 70, { steps: 6 });
  await customer.mouse.up();
  await customer.getByLabel(/I agree to sign it electronically/).check();
  await fits(customer);
  if (shot !== undefined) await customerShot(shot);
  await customer.getByRole('button', { name: 'Sign', exact: true }).click();
  await customer.getByText(`Thank you, ${name}`).first().waitFor();
  if (shot !== undefined) await customerShot(`${shot}-done`);
}

beforeAll(async () => {
  h = await startHarness({
    model,
    deps: {
      fetch,
      makeSmtp: () => ({
        send: (m: OutgoingEmail) => {
          mails.push(m);
          return Promise.resolve({ providerMessageId: `p${String(mails.length)}` });
        },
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
    timezone: 'Europe/London',
    defaultCurrency: 'GBP',
  });
  await h.app.background.connections.saveMailbox(h.app.ctx, MAILBOX);
  await connectRelay();
  customers = await chromium.launch();
  customer = await customers.newPage({ viewport: { width: 390, height: 800 } });
  customer.on('pageerror', (e) => customerErrors.push(e.message ?? ''));
  customer.on('console', (m) => {
    if (m.type?.() === 'error' && !/status of 4\d\d/.test(m.text?.() ?? ''))
      customerErrors.push(m.text?.() ?? '');
  });
}, 120_000);
afterAll(async () => {
  await customers.close();
  relay.close();
  await h.close();
});

it('a contract: clause, template, text with fields, versions, signed online and checked', async () => {
  const { app, page, go, see, shot } = h;
  const { ctx } = app;
  const mia = createContact(ctx, { firstName: 'Mia', lastName: 'Moss', email: 'mia@m.example' });
  await go('contracts-to-sign', 'Contracts to sign');
  await button('New clause').click();
  await page.getByLabel('Clause title').fill('Payment');
  await page.getByLabel('Text', { exact: true }).fill('You pay within 14 days.');
  await button('Save clause').click();
  await button('Edit Payment').waitFor();

  await button('New template').click();
  await page.getByLabel('Template name').fill('Flower care');
  await page.getByLabel('Heading 1').fill('The work');
  await page.getByLabel('Text 1').fill('We look after the flowers of ');
  await page.getByLabel('Put in a field').selectOption({ label: 'Customer: name' });
  await page.getByLabel('Add a clause').selectOption({ label: 'Payment' });
  await page.getByLabel('Text 2').waitFor();
  expect(await page.getByLabel('Text 1').inputValue()).toContain('{{customer.name}}');
  await shot('contract-template');
  await button('Save template').click();
  await button('Edit Flower care').waitFor();
  await shot('contracts');

  // From the customer's own page, with the customer filled in.
  await go(`contacts/${mia.id}`, 'Mia Moss');
  await page.getByLabel('Start from').selectOption({ label: 'Flower care' });
  await button('Write a contract').click();
  await page.getByRole('heading', { name: 'C-1001 Flower care' }).waitFor();
  await see('We look after the flowers of Mia Moss');

  await button('Edit text').click();
  await button('Add section').click();
  await page.getByLabel('Heading 3').fill('Dates');
  await page.getByLabel('Text 3').fill('It starts on {{contract.start}}.');
  await button('Move section 3 up').click();
  expect(await page.getByLabel('Heading 2').inputValue()).toBe('Dates');
  await button('Save text').click();
  await see('Saved as a new version.');
  await see(/Nothing to fill in yet for: Contract: start date/);
  await see('Fill in the missing details first.');
  await page.getByLabel('Starts', { exact: true }).fill('2027-02-01');
  await button('Save details').click();
  await see('Details saved.');
  await button('Show version 1').click();
  await button('Use this text again').waitFor();
  await see('We look after the flowers of [Customer: name]');
  await shot('contract');
  const pdf = await saved('Download C-1001 PDF');
  expect(pdf.bytes.subarray(0, 5).toString()).toBe('%PDF-');

  await button('Send to sign').click();
  await see('Sent. You are told when they sign.');
  await button('Withdraw').waitFor();
  await customerSigns('Mia Moss', 'sign-page');
  await mailed(/(Thank you for signing)/);

  await go('contracts-to-sign', 'Contracts to sign');
  await page.getByRole('link', { name: /C-1001/ }).click();
  await button('Download certificate').waitFor();
  await button('Check it is unchanged').click();
  await see(/exactly as they were when it was signed/);
  await page.getByText('What kind of signature is this?').click();
  await see(/not a “qualified” signature/);
  expect(await button('Edit text').count()).toBe(0);
  await shot('contract-signed');
  const signed = await saved('Download document');
  const certificate = await saved('Download certificate');
  expect(certificate.name).toContain('certificate');

  // The same file is recognised; one changed byte is not.
  await go('contracts-to-sign', 'Contracts to sign');
  const check = (bytes: Buffer) =>
    page
      .getByLabel('Signed PDF')
      .setInputFiles({ name: 'x.pdf', mimeType: 'application/pdf', buffer: bytes });
  await check(signed.bytes);
  await see(/This is .*C-1001.*signed by Mia Moss/);
  await check(Buffer.concat([signed.bytes, Buffer.from(' ')]));
  await see(/No match/);
  await shot('contract-check');
}, 120_000);

it('a quote: made from a note by the AI, checked by a person, and signed online', async () => {
  const { app, page, go, see, shot } = h;
  const { ctx } = app;
  createProduct(ctx, { name: 'Table posy', unitPrice: 12 });
  const eve = createContact(ctx, { firstName: 'Eve', lastName: 'Ash', email: 'eve@e.example' });
  addNote(ctx, {
    contactId: eve.id,
    body: 'Eve rang. She wants ten table posies and a chocolate fountain.',
  });
  await go('quotes', 'Quotes');
  await button('From a note or email').click();
  await page.getByLabel('Customer', { exact: true }).selectOption(eve.id);
  const texts = page.getByLabel('Call, note or email to read');
  await texts.locator('option').nth(1).waitFor({ state: 'attached' });
  await texts.selectOption((await texts.locator('option').nth(1).getAttribute('value')) ?? '');
  expect(await page.getByLabel('What the customer said').inputValue()).toContain('ten table');
  await button('Find the items').click();
  await page.getByLabel('Product 2').waitFor();
  await see('No price');
  await see(/1 without a product is left out/);
  await shot('quote-from-note');
  await button('Make a draft quote').click();
  await page.getByRole('heading', { name: /^Q-\d+ Wedding flowers/ }).waitFor();
  const id = ctx.db.prepare('SELECT id FROM quotes').pluck().get() as string;
  expect(getQuote(ctx, id)).toMatchObject({ status: 'draft', subtotalCents: 12_000 });

  mails.length = 0;
  await button('Send to sign').click();
  await see('Sent. You are told when they sign.');
  await customerSigns('Eve Ash');
  await mailed(/(Thank you for signing)/);
  expect(getQuote(ctx, id).status).toBe('accepted');
  const [request] = listSignatures(ctx, { quoteId: id });
  await go('quotes', 'Quotes');
  await page.getByRole('link', { name: /^Q-/ }).first().click();
  await button('Check it is unchanged').waitFor();
  expect(sha256((await saved('Download document')).bytes)).toBe(request?.sha256);
  await shot('quote-signed');
}, 120_000);

it('commission: rules with a higher rate, who sees it, the report and its export', async () => {
  const { app, page, go, see, shot, errors } = h;
  const { ctx } = app;
  const kim = createUser(ctx, {
    name: 'Kim',
    email: 'kim@bloom.example',
    password: 'correct horse battery',
    role: 'staff',
  });
  const won = ensureDefaultPipeline(ctx).stages.find((s) => s.outcome === 'won')?.id ?? '';
  const buyer = createContact(ctx, { firstName: 'Bo' });
  createDeal(ctx, {
    name: 'Office flowers',
    contactId: buyer.id,
    amount: 1500,
    ownerId: kim.id,
    stageId: won,
  });
  await go('commission', 'Commission');
  await see('No rules yet, so nobody earns commission.');
  await button('New rule').click();
  await page.getByLabel('Rule name').fill('Sellers');
  await page.getByLabel('Who earns it').selectOption({ label: 'Kim' });
  await page.getByLabel('Percentage', { exact: true }).fill('10');
  await button('Add a higher rate').click();
  await page.getByLabel('Higher rate 1: above').fill('1000');
  await page.getByLabel('Higher rate 1: percentage').fill('20');
  await shot('commission-rule');
  await button('Save rule').click();
  // 10% of the first 1,000 and 20% of the other 500.
  await see('£200.00');
  await see(/Sellers.*: Kim, 10%, 20% above £1,000.00 when a deal is won/);
  await page.getByText('How commission is worked out').click();
  await see(/rounded to the nearest cent/);
  await page.getByLabel('Kim', { exact: true }).check();
  await shot('commission');
  const csv = await saved('Export');
  expect(csv.bytes.toString()).toContain('Office flowers');

  await button('Edit Sellers').click();
  await page.getByLabel('Kind').selectOption({ label: 'A fixed amount each time' });
  await page.getByLabel(/^Amount/).fill('50');
  await button('Save rule').click();
  await see(/£50.00 each time/);

  await page.setViewportSize({ width: 390, height: 800 });
  await fits(page);
  await shot('commission-phone');
  for (const [path, title] of [
    ['contracts-to-sign', 'Contracts to sign'],
    ['quotes', 'Quotes'],
  ] as const) {
    await go(path, title);
    await page.waitForTimeout(300);
    await fits(page);
    await shot(`${path}-phone`);
  }
  await page.setViewportSize({ width: 1400, height: 900 });
  await go('commission', 'Commission');
  await button('Delete Sellers').click();
  await see('No rules yet, so nobody earns commission.');
  expect(errors).toEqual([]);
  expect(customerErrors).toEqual([]);
});
