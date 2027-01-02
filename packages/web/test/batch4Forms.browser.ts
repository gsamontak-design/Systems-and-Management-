import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createBookingPage,
  createContact,
  createForm,
  createGathering,
  createInvoice,
  createRecurringInvoice,
  findContactByEmail,
  issueInvoice,
  listCardAgreements,
  listFiles,
  listLandingPages,
  relayPublicBaseUrl,
  relaySetupRequest,
  saveRelayConnection,
  saveSettings,
  saveStripeAccount,
  type OutgoingEmail,
} from '@sam/core';
import { pretendStripe } from '../../core/test/batch4Forms.stripe.js';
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
let h: Harness;
let base = '';
let relay: Server;
let customers: Browser;
let customer: Page;
const stripe = pretendStripe(() => new Date());
const sent: OutgoingEmail[] = [];

const website = (input: string | URL | Request) => {
  const { pathname } = new URL(input instanceof Request ? input.url : input);
  const pages: Record<string, string> = {
    '/': '<title>Bloom</title><h1>Bloom</h1><a href="/roses">Roses</a><img src="a.jpg">',
    '/roses': '<title>Bloom</title><h1>Roses</h1><h2>Do you deliver?</h2>',
  };
  const body = pages[pathname];
  return new Response(body ?? '', {
    status: body === undefined ? 404 : 200,
    headers: { 'content-type': 'text/html' },
  });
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

let started = 0;
beforeAll(async () => {
  // Only the pretend Stripe and this computer: nothing here reaches the internet.
  const some = ((input: string | URL | Request, init?: RequestInit) => {
    const { host, hostname } = new URL(input instanceof Request ? input.url : input);
    if (host === 'api.stripe.com') return stripe.fetchImpl(input, init);
    // An address set aside for examples, as the business's own website.
    if (host === '203.0.113.5') return Promise.resolve(website(input));
    return hostname === '127.0.0.1' ? fetch(input, init) : Promise.reject(new Error('offline'));
  }) as typeof fetch;
  h = await startHarness({
    model: {
      name: 'fake',
      chat: () =>
        Promise.resolve({
          content: JSON.stringify({
            title: 'Wedding flowers',
            description: 'Flowers for your day',
            intro: 'We make bouquets with you.',
            parts: [
              { heading: 'Fresh', text: 'Cut that morning.' },
              { heading: 'Yours', text: 'Made with you.' },
            ],
            points: [],
            products: [],
          }),
          toolCalls: [],
        }),
    },
    deps: {
      fetch: some,
      makeSmtp: () => ({
        send: (m) => {
          sent.push(m);
          return Promise.resolve({ providerMessageId: 'p1' });
        },
        verify: () => Promise.resolve(),
        close: () => undefined,
      }),
    },
  });
  started = Date.now();
  saveSettings(h.app.ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hello@bloom.example',
    postalAddress: '1 Market Street',
    timezone: 'Europe/London',
    defaultCurrency: 'GBP',
  });
  base = await connectRelay();
  saveSettings(h.app.ctx, { publicBaseUrl: base });
  customers = await chromium.launch();
  customer = await customers.newPage({ viewport: { width: 390, height: 800 } });
}, 120_000);
afterAll(async () => {
  await customers.close();
  relay.close();
  await h.close();
});

it('asks for a file on a form, and keeps it with the person who sent it', async () => {
  const { app, page, go, shot } = h;
  await go('forms', 'Forms');
  await button('New form').click();
  await page.getByLabel('Form name').fill('Apply');
  await button('Add a question').click();
  await page.getByLabel('Question 3', { exact: true }).fill('Your drawing');
  await page.getByLabel('Answer type 3').selectOption({ label: 'A picture or PDF' });
  await page.getByText('Saved with the person’s files').waitFor();
  await page.getByLabel('Required').nth(2).check();
  await shot('form-file-editor');
  await button('Save form').click();
  await page.getByText(/are saved on the person who sent them/).waitFor();
  await shot('form-file-page');

  // The code to paste, on a page of its own like on the business's website.
  const code = await page.getByLabel('Code to paste into your website').inputValue();
  expect(code).toContain(`${base}/f/apply`);
  await customer.route('https://bloom.example/apply', (r) =>
    r.fulfill({ contentType: 'text/html', body: Buffer.from(`<h1>Apply</h1>${code}`) }),
  );
  await customer.goto('https://bloom.example/apply');
  await customer.getByLabel('Email *').fill('mia@m.example');
  await customer.getByLabel('Your drawing *').setInputFiles({
    name: 'plan.png',
    mimeType: 'image/png',
    buffer: PNG,
  });
  await customerShot('form-file-visitor');
  await customer.waitForTimeout(2100);
  await customer.getByRole('button', { name: 'Send' }).click();
  await customer.getByText('We got your details.').waitFor();
  const saved = () => {
    const mia = findContactByEmail(app.ctx, 'mia@m.example');
    return mia === null ? [] : listFiles(app.ctx, 'contact', mia.id).map((f) => f.name);
  };
  await until(() => saved().includes('plan.png'));
});

it('a repeat invoice is paid from a saved card, until the customer stops it', async () => {
  const { page, app, go, shot } = h;
  // Every job runs by itself 5 seconds after the start. An invoice made then, before the customer
  // agrees below, is rightly never charged to the card.
  await page.waitForTimeout(Math.max(0, started + 6000 - Date.now()));
  const { ctx } = app;
  saveStripeAccount(ctx, { secretKey: 'sk_test_abcdefghijklmnop' });
  await app.background.connections.saveMailbox(ctx, {
    preset: 'gmail',
    user: 'hello@bloom.example',
    password: 'pw',
  });
  await app.background.runJob('publish');
  const ann = createContact(ctx, { email: 'ann.card@m.example', firstName: 'Ann' });
  createRecurringInvoice(ctx, {
    contactId: ann.id,
    name: 'Weekly bunch',
    unit: 'week',
    dueDays: 0,
    autoSend: true,
    lines: [{ name: 'Flowers', quantity: 1, unitPrice: 40 }],
  });
  await go('repeat', 'Repeat invoices');
  await button('Card payments').click();
  await page.getByText('The customer pays each invoice themselves.').waitFor();
  await button('Ask to pay by card automatically').click();
  await page.getByText(/We emailed the customer a link/).waitFor();
  await shot('cards-asked');

  stripe.saveCard();
  await app.background.runJob('stripe');
  await app.background.runJob('invoices');
  await app.background.runJob('stripe');
  await button('Close').click();
  await button('Card payments').click();
  await page.getByText(/paid from the customer’s Visa ending 4242/).waitFor();
  await page.getByRole('cell', { name: 'paid', exact: true }).waitFor();
  await shot('cards-on');
  expect(stripe.charged()).toHaveLength(1);

  const link = () => sent.flatMap((m) => /https?:\/\/\S+\/card\/\S+/.exec(m.text) ?? []).at(-1);
  await until(() => link() !== undefined);
  await customer.goto(link() ?? '');
  await customerShot('cards-stop');
  await customer.getByRole('button', { name: 'Yes, stop them' }).click();
  await customer.getByText('We got it').waitFor();
  await until(() => listCardAgreements(ctx)[0]?.status === 'stopped');
  await button('Close').click();
  await button('Card payments').click();
  await page.getByText('Earlier agreements (1)').click();
  await page.getByText(/the customer stopped it/).waitFor();
});

it('people pay on a form, for an event, and a deposit for a booking', async () => {
  const { page, app, go, shot } = h;
  const { ctx } = app;
  createForm(ctx, {
    id: 'class',
    name: 'Rose class',
    fields: [{ key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' }],
  });
  const event = createGathering(ctx, {
    name: 'Open garden',
    startsAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
  });
  createBookingPage(ctx, { title: 'Haircut', durationMinutes: 60 });

  await go('forms/class', 'Rose class');
  await page.getByText('This form is free to answer.').waitFor();
  await page.getByLabel('Amount (GBP)').fill('25');
  await button('Save amount').click();
  await page.getByText(/^£25\.00\. After sending the form/).waitFor();
  expect(await page.getByText('not asked yet').count()).toBe(0);

  await customer.route('https://bloom.example/class', (r) =>
    r.fulfill({
      contentType: 'text/html',
      body: Buffer.from(
        `<form method="post" action="${base}/f/class"><input name="email" value="bo.pay@m.example"><button>Send</button></form>`,
      ),
    }),
  );
  await customer.goto('https://bloom.example/class');
  await customer.getByRole('button', { name: 'Send' }).click();
  const link = customer.getByRole('link', { name: 'Pay £25.00 by card' });
  await link.waitFor();
  await customerShot('pay-form');
  const url = new URL((await link.getAttribute('href')) ?? '');
  await until(() => findContactByEmail(ctx, 'bo.pay@m.example') !== null);
  const [id] = [...stripe.links.values()].filter((l) => l.url === url.origin + url.pathname);
  stripe.pay(id?.id ?? '', 2500, 'GBP', url.searchParams.get('client_reference_id'));
  await app.background.runJob('stripe');
  await go('forms', 'Forms');
  await go('forms/class', 'Rose class');
  await page.getByText('paid', { exact: true }).waitFor();
  await page.getByRole('link', { name: 'Invoice' }).waitFor();
  await shot('pay-form-screen');

  await go(`gatherings/${event.id}`, 'Open garden');
  await page.getByLabel('Amount (GBP)').fill('12.50');
  await button('Save amount').click();
  await page.getByText(/^£12\.50\. People who sign up/).waitFor();

  await go('bookings', 'Bookings');
  await page.getByRole('link', { name: 'Haircut' }).first().click();
  await page.getByText('People book without paying.').waitFor();
  await page.getByLabel('Amount (GBP)').fill('10');
  await button('Save amount').click();
  await page.getByText(/^£10\.00\. After picking a time/).waitFor();
  await shot('pay-deposit-screen');
  await customer.goto(`${base}/book/haircut`);
  await customer.getByText(/£10\.00 to pay when you book/).waitFor();
  await button('Ask for nothing').click();
  await page.getByText('People book without paying.').waitFor();
});

it('asks your own questions, and shows what people said', async () => {
  const { page, app, go, shot } = h;
  createContact(app.ctx, { email: 'cy.asks@m.example', firstName: 'Cy', lastName: 'Asks' });
  await go('surveys', 'Surveys');
  await button('New survey').click();
  await page.getByLabel('Survey name (people see it)').fill('After the class');
  await page.getByLabel('Question 1', { exact: true }).fill('How was the class?');
  await button('Add a question').click();
  await page.getByLabel('Question 2', { exact: true }).fill('What did you like?');
  await page.getByLabel('How people answer question 2').selectOption('choices');
  await page.getByLabel('Answers to question 2, one on each line').fill('Flowers\nTea');
  await button('Add a question').click();
  await page.getByLabel('Question 3', { exact: true }).fill('Anything else?');
  await shot('survey-edit');
  await button('Save survey').click();
  await page.getByRole('heading', { name: 'After the class', exact: true }).waitFor();
  await page.getByText('Nobody has answered yet.').waitFor();

  await page.getByLabel('Find who to ask').fill('Cy Asks');
  await page
    .getByLabel('Who to ask', { exact: true })
    .selectOption({ label: 'Cy Asks <cy.asks@m.example>' });
  await button('Email the survey').click();
  await page.getByText('Survey sent.').waitFor();
  const link = sent.flatMap((m) => /https?:\/\/\S+\/ask\/\S+/.exec(m.text) ?? []).at(-1);
  await customer.goto(link ?? '');
  await customer.getByLabel('4', { exact: true }).check();
  await customer.getByLabel('Flowers').check();
  await customer.getByLabel('Tea').check();
  await customer.getByLabel('Anything else?').fill('More tea please');
  await customerShot('survey-page');
  await customer.getByRole('button', { name: 'Send' }).click();
  await customer.getByRole('heading', { name: 'Thank you!' }).waitFor();
  await app.background.runJob('relay');
  await go('surveys', 'Surveys');
  await page.getByRole('link', { name: 'After the class' }).click();
  await page.getByText('More tea please').waitFor();
  await page.getByRole('link', { name: 'Cy Asks' }).waitFor();
  await page.getByText('1 of 1 answered, 4 on average').waitFor();
  await shot('survey-results');
});

it('checks the website, and keeps what AI services said', async () => {
  const { page, go, shot } = h;
  await go('found', 'Being found online');
  await page.getByText('Not checked yet.').waitFor();
  await page.getByLabel('Address of your website').fill('203.0.113.5');
  expect(await button('Check website').getAttribute('disabled')).not.toBeNull();
  await page.getByLabel('This is our website, or one we look after').check();
  await button('Check website').click();
  await page.getByText(/Reading your website/).waitFor();
  await page.getByText(/2 pages looked at/).waitFor();
  await page.getByText(/2 pages share a title/).waitFor();
  await page.getByLabel('A question a customer might ask').fill('Who is a good florist?');
  await button('Add question').click();
  await button('Write down an answer').click();
  await page.getByLabel('Did the answer name you?').selectOption('yes');
  await page.getByLabel('Who else was named (optional)').fill('Petal Co');
  await button('Save answer').click();
  await page.getByText(/Also named: Petal Co/).waitFor();
  await page.getByText('1 (100%)').waitFor();
  await shot('found');
});

it('writes a page from a sentence, and shows the richer blocks', async () => {
  const { page, app, go, shot } = h;
  await go('pages', 'Landing pages');
  await button('Write a page with AI').click();
  await page.getByLabel('What is the page for?').fill('A page for our wedding flowers');
  await button('Write the page').click();
  await page.getByText('The page “Wedding flowers” is saved as a draft.').waitFor();
  await page.getByRole('link', { name: 'Read and change it' }).click();
  await button('Edit').click();
  const add = async (kind: string) => {
    await page.getByLabel('Block to add').selectOption(kind);
    await button('Add block').click();
  };
  await add('video');
  await page.getByLabel('Video address, block 4').fill('https://youtu.be/abc');
  await page.getByLabel('What the video shows, block 4').fill('Our shop');
  await add('reviews');
  await page.getByLabel('Words of block 5, review 1').fill('So kind');
  await page.getByLabel('Who wrote block 5, review 1').fill('Ann');
  await page.getByLabel('Stars of block 5, review 1').selectOption('5');
  await add('map');
  await page.getByLabel('Address, block 6').fill('1 Market Street');
  await add('prices');
  await page.getByLabel('What block 7, price 1 is for').fill('Posy');
  await page.getByLabel('Amount of block 7, price 1').fill('£25');
  await add('columns');
  await page.getByLabel('Text of block 8, column 1').fill('Left');
  await page.getByLabel('Text of block 8, column 2').fill('Right');
  await shot('page-blocks');
  await button('Save page').click();
  await button('Publish').click();
  await page.getByText('Updated on the internet.').waitFor();
  const asked: string[] = [];
  await customer.route('https://**', (r) => {
    asked.push('outside');
    return r.fulfill({ contentType: 'text/html', body: Buffer.from('') });
  });
  await customer.goto(`${base}/p/${listLandingPages(app.ctx)[0]?.slug ?? ''}`);
  await customer.getByText('Watch on YouTube').waitFor();
  await customer.getByRole('link', { name: 'Open the map (OpenStreetMap)' }).waitFor();
  await customerShot('page-blocks-phone');
  expect(asked).toEqual([]);
});

it('says which room a booking takes', async () => {
  const { page, app, go, shot } = h;
  const massage = createBookingPage(app.ctx, { title: 'Massage', durationMinutes: 60 });
  await go(`bookings/${massage.id}`, 'Massage');
  await page.getByText('This page uses none.').waitFor();
  await page.getByLabel('New room or equipment').fill('Blue room');
  await button('Add to the list').click();
  await page.getByLabel('Blue room (you have 1)').check();
  await button('Save rooms and equipment').click();
  await page.getByText('This page uses Blue room.').waitFor();
  await page.getByText('Change the list').click();
  await page.getByText('Used by Massage').waitFor();
  await shot('rooms');
});

it('fills in the details and saves an e-invoice', async () => {
  const { page, app, go, shot } = h;
  const contact = createContact(app.ctx, { email: 'eva@m.example', firstName: 'Eva' });
  const inv = createInvoice(app.ctx, {
    contactId: contact.id,
    lines: [{ name: 'Training', quantity: 1, unitPrice: 100 }],
  });
  issueInvoice(app.ctx, inv.id);
  await go(`money/${inv.id}`, `INV-${String(inv.number)}`);
  for (const [who, vat] of [
    ['Your details', 'DE123456789'],
    ['Customer details', ''],
  ] as const) {
    const form = page.getByRole('form', { name: who });
    await form.getByLabel('Name on the invoice').fill('Someone');
    await form.getByLabel('Street and number').fill('Main Street 1');
    await form.getByLabel('Postcode').fill('10115');
    await form.getByLabel('Town').fill('Berlin');
    await form.getByLabel('Country, two letters like DE').fill('DE');
    await form.getByLabel('VAT number, with its country (if any)').fill(vat);
    await button(`Save ${who.toLowerCase()}`).click();
    await page.getByText(`${who} (needed)`).waitFor({ state: 'detached' });
  }
  await page.getByLabel('Why some lines have no VAT').selectOption('E');
  const saved = page.waitForEvent('download');
  await button(`Download INV-${String(inv.number)} e-invoice`).click();
  expect((await saved).suggestedFilename()).toBe(`INV-${String(inv.number)}.xml`);
  await page.getByText('Where this file is not enough').click();
  await shot('e-invoice');
  await page.setViewportSize({ width: 390, height: 800 });
  await shot('e-invoice-phone');
  await page.setViewportSize({ width: 1400, height: 900 });
});

it('works without a mistake in the browser', () => {
  expect(h.errors).toEqual([]);
});
