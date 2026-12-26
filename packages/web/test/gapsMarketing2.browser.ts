import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addToList,
  createContact,
  createHandPickedList,
  createTemplate,
  findContactByEmail,
  getForm,
  getTemplate,
  listLandingPages,
  publishPopups,
  pullRelay,
  relayPublicBaseUrl,
  relaySetupRequest,
  saveRelayConnection,
  saveSettings,
  subscribe,
  updateForm,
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

let h: Harness;
let ann = '';
beforeAll(async () => {
  h = await startHarness();
  const { ctx } = h.app;
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hello@bloom.example',
    postalAddress: '1 Market Street',
  });
  for (const [firstName, source] of [
    ['Ann', 'fair'],
    ['Bo', 'fair'],
    ['Cy', 'ads'],
  ] as const) {
    const c = createContact(ctx, {
      firstName,
      email: `${firstName.toLowerCase()}@mail.example`,
      source,
    });
    subscribe(ctx, c.id, { channel: 'email', basis: 'consent', source: 'form' });
    if (firstName === 'Ann') ann = c.id;
  }
  const vip = createHandPickedList(ctx, { name: 'VIP' });
  addToList(ctx, { id: vip.id, contactIds: [ann] });
}, 120_000);

const servers: Server[] = [];
afterAll(async () => {
  for (const s of servers) s.close();
  await h.close();
});

const listen = (server: Server): Promise<string> =>
  new Promise((resolve) => {
    servers.push(server);
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
    });
  });

/** The relay on its own address (as in relay/test/widget.browser.ts), connected to this SAM. */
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

describe('marketing extras', () => {
  it('a block only some people get', async () => {
    const { page, go, see } = h;
    const t = createTemplate(h.app.ctx, { name: 'Gift', subject: 'Hi', body: 'Hi all\n\nA gift' });
    await go(`emails/${t.id}`, 'Gift');
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.getByLabel('Block 2 text').click();
    await page.getByLabel('Who sees block 2').selectOption({ label: 'On “VIP”' });
    await see('only VIP');
    await h.shot('email-condition');
    await page.getByRole('button', { name: 'Save email' }).click();
    await expect.poll(() => getTemplate(h.app.ctx, t.id).body).toMatch(/%\? on=\w+\nA gift/);
    expect(h.errors).toEqual([]);
  });

  let base = '';
  it('a question that depends on an answer, in a pop-up on a website', async () => {
    const { page, go, see } = h;
    base = await connectRelay();
    await go('forms', 'Forms');
    await page.getByRole('button', { name: 'New form' }).click();
    await page.getByLabel('Form name').fill('Party');
    await page.getByRole('button', { name: 'Add a question' }).click();
    await page.getByLabel('Answer type 3').selectOption('select');
    await page.getByLabel('Choices 3').fill('Vase, Bouquet');
    await page.getByRole('button', { name: 'Add a question' }).click();
    await page.getByLabel('Question 4', { exact: true }).fill('Which size?');
    await page.getByLabel('Ask when 4').selectOption({ label: 'Only if “” is Vase' });
    // The question it waits for gets its name later.
    await page.getByLabel('Question 3', { exact: true }).fill('What do you like?');
    await page.getByRole('button', { name: 'Save form' }).click();
    await see('only if “What do you like?” is Vase');
    await page.getByLabel('Seconds to wait').fill('0');
    await page.getByRole('button', { name: 'Turn on the pop-up' }).click();
    await page.getByRole('button', { name: 'Turn off the pop-up' }).waitFor();
    await h.shot('form-popup');
    expect(getForm(h.app.ctx, 'party').popup).toMatchObject({ title: 'Party', amount: 0 });

    const site = await listen(
      createServer((req, res) => {
        // Browsers keep the script for 5 minutes; a new address each time gets the latest.
        const fresh = encodeURIComponent(req.url ?? '');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          `<!doctype html><link rel="icon" href="data:,"><h1>Shop</h1><style>body{height:4000px}</style><button autofocus>Mine</button>` +
            `<script src="${base}/popup/party.js?${fresh}" async></script>`,
        );
      }),
    );
    const dialog = page.getByRole('dialog', { name: 'Party' });
    await page.goto(site);
    await dialog.waitFor();
    await h.shot('popup');
    const size = dialog.getByLabel('Which size?');
    expect(await size.isVisible()).toBe(false);
    await dialog.getByLabel('What do you like?').selectOption('Vase');
    expect(await size.isVisible()).toBe(true);
    await size.fill('Big');
    await dialog.getByLabel('What do you like?').selectOption('Bouquet');
    expect(await size.isVisible()).toBe(false);
    await dialog.getByLabel('Email *').fill('dee@mail.example');
    await page.waitForTimeout(2000); // Quicker than a person can type is held as spam.
    await dialog.getByRole('button', { name: 'Send' }).click();
    await see('Thank you! We will be in touch.');
    // Escape closes it, and it stays away.
    await page.locator('[data-sam-popup] dialog').press('Escape');
    await page.locator('[data-sam-popup]').waitFor({ state: 'hidden' });
    await page.goto(`${site}/?again`);
    await page.waitForTimeout(500);
    expect(await page.locator('[data-sam-popup]').count()).toBe(0);

    // The other two moments: scrolled far enough, and the mouse leaving at the top.
    for (const when of ['scroll', 'leaving'] as const) {
      const popup = { title: 'Party', when, amount: 50, againAfterDays: 1 };
      updateForm(h.app.ctx, 'party', { popup });
      await publishPopups(h.app.ctx);
      await page.evaluate(() => {
        localStorage.clear();
      });
      await page.goto(`${site}/?${when}`);
      await page.waitForTimeout(300);
      expect(await dialog.count()).toBe(0);
      await page.evaluate(() => {
        window.scrollTo(0, 100);
      });
      await page.waitForTimeout(200);
      expect(await dialog.count()).toBe(0);
      await page.evaluate(() => {
        window.scrollTo(0, 2500);
        document.documentElement.dispatchEvent(new MouseEvent('mouseleave', { clientY: -1 }));
      });
      await dialog.waitFor();
      await dialog.getByRole('button', { name: 'Close' }).click();
      // Gone altogether: only then has it noted not to come back, which the next round clears.
      await page.locator('[data-sam-popup]').waitFor({ state: 'detached' });
    }

    await pullRelay(h.app.ctx);
    expect(findContactByEmail(h.app.ctx, 'dee@mail.example')).not.toBeNull();
    expect(h.errors).toEqual([]);
  });

  it('tests a second version of a page', async () => {
    const { page, go, see } = h;
    await go('pages', 'Landing pages');
    await page.getByRole('button', { name: 'New page' }).click();
    await page.getByLabel('Page title').fill('Sale');
    await page.getByLabel('Heading 1').fill('Sale now');
    await page.getByLabel('Text 2').fill('Come in');
    await page.getByLabel('Block to add').selectOption('form');
    await page.getByRole('button', { name: 'Add block' }).click();
    await page.getByLabel('Form 3').selectOption({ label: 'Party' });
    await page.getByRole('button', { name: 'Save page' }).click();
    await page.getByRole('button', { name: 'Publish' }).click();
    await see('Updated on the internet.');
    await page.getByRole('button', { name: 'Make a second version' }).click();
    await page.getByLabel('Page title').fill('Last days');
    await page.getByLabel('Heading 1').fill('Last days of the sale');
    await page.getByRole('button', { name: 'Start the test' }).click();
    await see('Too little data to choose yet');
    await h.shot('page-test');

    // The page itself: one of the two, the same one again, with its form's conditions working.
    await page.goto(`${base}/p/sale`);
    const first = await page.locator('h1').textContent();
    expect(['Sale now', 'Last days of the sale']).toContain(first);
    expect(await page.getByLabel('Which size?').isVisible()).toBe(false);
    await page.getByLabel('What do you like?').selectOption('Vase');
    expect(await page.getByLabel('Which size?').isVisible()).toBe(true);
    await page.goto(`${base}/p/sale?x=1`);
    expect(await page.locator('h1').textContent()).toBe(first);

    const sale = listLandingPages(h.app.ctx)[0]?.id ?? '';
    await go(`pages/${sale}`, 'Sale');
    await page.getByRole('button', { name: 'Use the second version' }).click();
    await page.locator('h1').filter({ hasText: 'Last days' }).waitFor();
    await see('kept the second version');
    expect(h.errors).toEqual([]);
  });

  it('approve before publishing', async () => {
    const { page, go, see } = h;
    const t = createTemplate(h.app.ctx, { name: 'News', subject: 'News', body: 'Hi' });
    await go('approvals', 'Approvals');
    await page.getByLabel(/need an admin's yes/).click();
    await see('No email, page or post is waiting.');
    await h.shot('marketing-approvals');
    await go(`emails/${t.id}`, 'News');
    await see('An admin has to say yes before this email is sent.');
    await page.getByLabel('Note for the team').fill('Shorter please');
    await page.getByRole('button', { name: 'Say no' }).click();
    await see('“Shorter please”');
    await page.getByRole('button', { name: 'Say yes' }).click();
    await see('Sam said yes.');
    await go('approvals', 'Approvals');
    await page.getByLabel(/need an admin's yes/).click();
    await page
      .getByText('No email, page or post is waiting.')
      .waitFor({ state: 'hidden', timeout: 5000 });
    expect(h.errors).toEqual([]);
  });

  it('an event with places and a waiting list', async () => {
    const { page, go, see } = h;
    await go('gatherings', 'Events');
    await page.getByRole('button', { name: 'New event' }).click();
    await page.getByLabel('Event name').fill('Open day');
    const starts = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 16);
    await page.getByLabel('Starts', { exact: true }).fill(starts);
    await page.getByLabel('Number of places').fill('1');
    await page.getByRole('button', { name: 'Save event' }).click();
    await page.locator('h1').filter({ hasText: 'Open day' }).waitFor();
    for (const name of ['Ann', 'Bo']) {
      await page
        .getByLabel('Guest', { exact: true })
        .selectOption({ label: `${name} <${name.toLowerCase()}@mail.example>` });
      await page.getByRole('button', { name: 'Sign up' }).click();
      await page.getByRole('link', { name, exact: true }).waitFor();
    }
    await see('Guests: 1 of 1 places, 1 waiting');
    await h.shot('event');
    await page.getByRole('button', { name: 'Remove' }).first().click();
    await page.getByText('Guests: 1 of 1 places', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Came', exact: true }).click();
    await page.getByRole('button', { name: 'Came', exact: true }).waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    expect(await page.getByLabel('Number of places').inputValue()).toBe('1');
    await page.getByLabel('Number of places').fill('');
    await page.getByRole('button', { name: 'Save event' }).click();
    await page.getByText('Guests: 1', { exact: true }).waitFor();
    expect(h.errors).toEqual([]);
  });

  it('finds similar people and saves them as a list', async () => {
    const { page, go, see } = h;
    await go('lists', 'Lists');
    await page.getByRole('button', { name: 'Find people' }).click();
    await see('You have no won deals to compare with yet');
    await page.getByLabel('People like').selectOption({ label: 'Those on “VIP”' });
    await page.getByRole('button', { name: 'Find people' }).click();
    await see(/Source: fair \(100% of them/);
    await h.shot('similar-people');
    await page.getByLabel('Save them as a list called').fill('Like VIP');
    await page.getByRole('button', { name: 'Save as a list' }).click();
    await page.locator('h1').filter({ hasText: 'Like VIP' }).waitFor();
    await see('People in this list');
    expect(h.errors).toEqual([]);
  });
});
