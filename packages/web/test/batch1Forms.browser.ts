import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  availableSlots,
  bookingCancelLink,
  contactTimeline,
  findContactByEmail,
  getForm,
  getReviewSettings,
  listBlockedSenders,
  listBookingPages,
  listBookings,
  listDeals,
  listHeldEntries,
  publishBookingPages,
  publishFormStates,
  pullRelay,
  receiveFormEntry,
  relayPublicBaseUrl,
  relaySetupRequest,
  saveRelayConnection,
  saveSettings,
  updateForm,
  websiteTracking,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

type SqlValue = string | number | null;
interface Fetcher {
  fetch: (r: Request, env?: unknown) => Promise<Response>;
}
// Loaded by address: the relay is written for Cloudflare, so its types don't fit the browser's.
const relayModule = new URL('../../relay/src/worker.ts', import.meta.url).href;
const { default: worker, RelaySite } = (await import(relayModule)) as {
  default: Fetcher;
  RelaySite: new (state: unknown) => Fetcher;
};

const business = {
  businessName: 'Bloom',
  fromName: 'Bloom',
  fromEmail: 'hello@bloom.example',
  postalAddress: '1 Market Street',
  timezone: 'UTC',
};
let h: Harness;
let base = '';
const servers: Server[] = [];
const listen = (server: Server): Promise<string> =>
  new Promise((resolve) => {
    servers.push(server);
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
    });
  });

/** The relay on its own address (as in gapsMarketing2.browser.ts), connected to this SAM. */
async function connectRelay(): Promise<string> {
  const db = new Database(':memory:');
  const sql = {
    exec: (query: string, ...bindings: SqlValue[]) => {
      const st = db.prepare(query);
      if (!st.reader) st.run(...bindings);
      const rows = st.reader ? (st.all(...bindings) as Record<string, SqlValue>[]) : [];
      return { toArray: () => rows };
    },
  };
  const site = new RelaySite({ storage: { sql } });
  const env = {
    ADMIN_TOKEN: 'admin-token-that-is-long-enough-1234567890',
    SITES: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => site.fetch(r) }) },
  };
  let url = '';
  url = await listen(
    createServer((req, res) => {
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
    }),
  );
  const res = await fetch(`${url}/v1/sites`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}` },
    body: JSON.stringify(relaySetupRequest(h.app.ctx)),
  });
  const { siteId, pullKey } = (await res.json()) as { siteId: string; pullKey: string };
  return relayPublicBaseUrl(saveRelayConnection(h.app.ctx, { url, siteId, pullKey }));
}

beforeAll(async () => {
  h = await startHarness({ deps: { fetch } });
  saveSettings(h.app.ctx, business);
  base = await connectRelay();
  saveSettings(h.app.ctx, { ...business, publicBaseUrl: base });
}, 120_000);
afterAll(async () => {
  for (const s of servers) s.close();
  await h.close();
});

describe('forms, bookings and the website', () => {
  it('a form with pages, several answers, a deal and a last place', async () => {
    const { page, go, see } = h;
    await go('forms', 'Forms');
    await page.getByRole('button', { name: 'New form' }).click();
    await page.getByLabel('Form name').fill('Party');
    await page.getByRole('button', { name: 'Add a question' }).click();
    await page.getByLabel('Question 3', { exact: true }).fill('What do you like?');
    await page.getByLabel('Answer type 3').selectOption({ label: 'Pick several' });
    await page.getByLabel('Choices 3').fill('Roses, Tulips');
    await page.getByLabel('Start a new page here').nth(1).check();
    await page.getByRole('button', { name: 'Add a question' }).click();
    await page.getByLabel('Question 4', { exact: true }).fill('Your budget');
    await page.getByLabel('Answer type 4').selectOption({ label: 'Number' });
    await page.getByLabel('Save answer 4').selectOption({ label: 'Deal amount' });
    await page.getByLabel('Ask when 4').selectOption({
      label: 'Only if “What do you like?” is Tulips',
    });
    await page.getByLabel('Close after this many entries').fill('1');
    await page.getByLabel('What people see once it is closed').fill('We are full. Sorry!');
    await page
      .getByLabel('Make a deal from each entry')
      .selectOption({ label: 'Yes, in Sales pipeline' });
    await h.shot('b1-form-editor');
    await page.getByRole('button', { name: 'Save form' }).click();
    await see('closes after 1 more');
    await h.shot('b1-form-page');
    expect(getForm(h.app.ctx, 'party')).toMatchObject({ closeAfter: 1 });
    await page.getByLabel('Seconds to wait').fill('0');
    await page.getByRole('button', { name: 'Turn on the pop-up' }).click();
    await page.getByRole('button', { name: 'Turn off the pop-up' }).waitFor();

    const site = await listen(
      createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          `<!doctype html><link rel="icon" href="data:,"><title>Shop</title><h1>Shop</h1><script src="${base}/popup/party.js" async></script>`,
        );
      }),
    );
    await page.goto(site);
    const dialog = page.getByRole('dialog', { name: 'Party' });
    await see('Step 1 of 2');
    // An empty required answer keeps you on the page.
    await dialog.getByRole('button', { name: 'Next' }).click();
    await see('Step 1 of 2');
    await dialog.getByLabel('Email *').fill('dee@mail.example');
    await dialog.getByLabel('Email *').press('Enter');
    await see('Step 2 of 2');
    expect(await dialog.getByLabel('Your budget').isVisible()).toBe(false);
    await dialog.getByLabel('Roses').check();
    await dialog.getByLabel('Tulips').check();
    await dialog.getByLabel('Your budget').fill('250');
    await h.shot('b1-popup-step2');
    await dialog.getByRole('button', { name: 'Back' }).click();
    expect(await dialog.getByLabel('Email *').inputValue()).toBe('dee@mail.example');
    await dialog.getByRole('button', { name: 'Next' }).click();
    await page.waitForTimeout(2000); // Quicker than a person can type is held as spam.
    await dialog.getByRole('button', { name: 'Send' }).click();
    await see('Thank you! We will be in touch.');
    await expect
      .poll(async () => {
        await pullRelay(h.app.ctx).catch(() => null);
        return listDeals(h.app.ctx).items.map((d) => d.amountCents);
      })
      .toEqual([25_000]);
    await publishFormStates(h.app.ctx);
    expect(await (await fetch(`${base}/popup/party.js`)).text()).not.toContain('Roses');
    const late = await fetch(`${base}/f/party`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: '{"email":"late@mail.example"}',
    });
    expect([late.status, await late.text()]).toEqual([410, expect.stringContaining('We are full')]);
    expect(h.errors).toEqual([]);
  });

  it('entries that wait, and blocked senders', async () => {
    const { page, go, see } = h;
    const { ctx } = h.app;
    await go('forms', 'Forms');
    await page.getByLabel(/part after the @/).fill('spam.example');
    await page.getByRole('button', { name: 'Block', exact: true }).click();
    await see('Everyone at spam.example');
    expect(listBlockedSenders(ctx)).toHaveLength(1);
    for (const [i, email] of ['x@spam.example', 'eve@mail.example'].entries()) {
      receiveFormEntry(ctx, {
        formId: 'party',
        fields: { email, first_name: 'Eve' },
        at: ctx.now(),
        key: `held${String(i)}`,
      });
    }
    await go('emails', 'Marketing');
    await go('forms', 'Forms');
    await see('Waiting for you to check (2)');
    await h.shot('b1-held');
    const row = (text: string) => page.locator('li').filter({ hasText: text });
    await row('x@spam.example').getByRole('button', { name: 'Throw away' }).click();
    await see('Waiting for you to check (1)');
    await row('eve@mail.example').getByRole('button', { name: 'Add it' }).click();
    await expect.poll(() => listHeldEntries(ctx).length).toBe(0);
    expect(findContactByEmail(ctx, 'eve@mail.example')?.firstName).toBe('Eve');
    await page.getByRole('button', { name: 'Unblock spam.example' }).click();
    await see('Nobody is blocked.');
    expect(h.errors).toEqual([]);
  });

  it('a class with a daily limit and reminders, booked and moved online', async () => {
    const { page, go, see } = h;
    const { ctx } = h.app;
    await go('bookings', 'Bookings');
    await page.getByRole('button', { name: 'New booking page' }).click();
    await page.getByLabel('Name of the meeting').fill('Yoga');
    await page.getByLabel(/People who can book the same time/).fill('2');
    await page.getByLabel(/Most bookings in one day/).fill('5');
    await page.getByLabel('Remind people').selectOption({ label: '2 hours before' });
    await page.getByLabel('Send the reminder by').selectOption({
      label: 'Text, or email if a text can’t go',
    });
    await h.shot('b1-booking-form');
    await page.getByRole('button', { name: 'Save booking page' }).click();
    await see('· 2 left');
    await h.shot('b1-booking-page');
    const [yoga] = listBookingPages(ctx);
    expect(yoga).toMatchObject({
      capacity: 2,
      dailyLimit: 5,
      remindMinutes: 120,
      remindBy: 'text',
    });
    await publishBookingPages(ctx);
    await page.goto(`${base}/book/yoga`);
    await see('(2 left)');
    await h.shot('b1-book-online');
    await page.locator('input[name=start]').first().check();
    await page.getByLabel('Your name').fill('Ann');
    await page.getByLabel('Your email').fill('ann@mail.example');
    await page.waitForTimeout(2000);
    await page.getByRole('button', { name: 'Book' }).click();
    await see('You’re booked');
    await expect
      .poll(async () => {
        await pullRelay(ctx).catch(() => null);
        return listBookings(ctx).length;
      })
      .toBe(1);
    await publishBookingPages(ctx);
    const [b] = listBookings(ctx);
    if (b === undefined) throw new Error('no booking');
    await page.goto(bookingCancelLink(ctx, b) ?? '');
    await see('Move it to another time');
    await h.shot('b1-move');
    const to = availableSlots(ctx, 'yoga')[3]?.start ?? '';
    await page.locator(`input[value="${to}"]`).check();
    await page.getByRole('button', { name: 'Move my booking' }).click();
    await see('We got your new time');
    await expect
      .poll(async () => {
        await pullRelay(ctx).catch(() => null);
        return listBookings(ctx)[0]?.startsAt;
      })
      .toBe(to);
    expect(h.errors).toEqual([]);
  });

  it('website visits, only after a yes', async () => {
    const { page, go, see } = h;
    const { ctx } = h.app;
    await go('website', 'Website visits');
    await see('not seen yet');
    await h.shot('b1-website');
    await page.getByLabel('How visitors say yes').selectOption({
      label: 'My website already has a cookie banner',
    });
    await see(/samTracking\(true\)/);
    const code = websiteTracking(ctx).code ?? '';
    const site = await listen(
      createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          `<!doctype html><link rel="icon" href="data:,"><title>Roses</title><h1>Roses</h1>${code}`,
        );
      }),
    );
    await page.goto(`${site}/roses?secret=1`);
    await see('May we remember which of our pages you visit?');
    await h.shot('b1-consent');
    expect(await page.evaluate(() => localStorage.length)).toBe(0);
    await page.getByRole('button', { name: 'Yes' }).click();
    await expect
      .poll(async () => {
        await pullRelay(ctx).catch(() => null);
        return websiteTracking(ctx).lastVisit?.url;
      })
      .toBe(`${site}/roses`);
    // The answer is remembered, and the visits join the person once a form says who it is.
    await page.goto(`${site}/tulips`);
    const visitor = await page.evaluate(() => localStorage.getItem(localStorage.key(0) ?? ''));
    expect(visitor).toMatch(/^[0-9a-f]{32}$/);
    updateForm(ctx, 'party', { closeAfter: null });
    receiveFormEntry(ctx, {
      formId: 'party',
      fields: { email: 'flo@mail.example', _visitor: visitor ?? '' },
      at: ctx.now(),
      key: 'flo',
    });
    const flo = findContactByEmail(ctx, 'flo@mail.example')?.id ?? '';
    expect(contactTimeline(ctx, flo).items.map((e) => e.type)).toContain('page.viewed');
    await go('website', 'Website visits');
    await see('working');
    await h.shot('b1-website-working');

    // Someone who says no leaves nothing but that answer.
    await page.goto(site);
    await page.evaluate(() => {
      localStorage.clear();
    });
    await page.goto(`${site}/?no`);
    await page.getByRole('button', { name: 'No', exact: true }).click();
    expect(await page.evaluate(() => localStorage.getItem(localStorage.key(0) ?? ''))).toBe('no');
    expect(h.errors).toEqual([]);
  });

  it('asks everyone for a review, and says why', async () => {
    const { page, go, see } = h;
    await go('reviews', 'Reviews');
    await see(/Google does not allow asking only happy customers/);
    await page.getByLabel('Address of your review page').fill('https://g.example/bloom');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await see('Saved. Only what is finished from now on counts.');
    await h.shot('b1-reviews');
    expect(getReviewSettings(h.app.ctx)).toMatchObject({ on: true, after: 'job', waitDays: 1 });
    expect(h.errors).toEqual([]);
  });
});
