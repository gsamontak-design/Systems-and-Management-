import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startHarness, type Harness, type Page } from './harness.js';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
}, 120_000);
afterAll(async () => {
  await h.close();
});
const button = (name: string | RegExp) => h.page.getByRole('button', { name });
const phone = async (name: string) => {
  await h.page.setViewportSize({ width: 390, height: 800 });
  expect(await h.page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThan(400);
  await h.shot(name);
  await h.page.setViewportSize({ width: 1400, height: 900 });
};
const addon = new URL('../public/browser-add-on/', import.meta.url);

it('finds every connection in one place', async () => {
  const { page, see } = h;
  await h.go('connect', 'All connections');
  await see('Shopify');
  await h.shot('connect');
  await phone('connect-phone');
  await page.getByLabel('Find an app').fill('slack');
  await see('Ask SAM in Slack');
  expect(await page.getByText('WooCommerce').count()).toBe(0);
  await page.getByLabel('Find an app').fill('nothing like this');
  await see(/If a program can send or take a webhook/);
  await page.getByLabel('Find an app').fill('shopify');
  await page.getByRole('link', { name: 'Set up Shopify' }).click();
  await page.getByRole('heading', { name: 'Online shops' }).waitFor();
  expect(h.errors).toEqual([]);
});

it('adds a starter pack after a look, and takes it out', async () => {
  const { page, see } = h;
  await h.go('packs', 'Starter packs');
  await see('Trades and repairs');
  await page.getByText('What is in it').first().click();
  await see('Trades: answer a new enquiry');
  await h.shot('packs');
  await phone('packs-phone');
  await button('Add this pack').first().click();
  await see('Added 9 things.');
  await button('Take it out').click();
  await see('Took out 8 things.');
  await see(/“Jobs” stays: it is your only pipeline/);
  expect(h.errors).toEqual([]);
});

/** Stands in for the browser's add-on functions, which a page doesn't have. */
const asAddon = () => {
  const kept: Record<string, unknown> = {};
  (window as unknown as { chrome: unknown }).chrome = {
    storage: {
      local: {
        get: () => Promise.resolve({ ...kept }),
        set: (v: object) => Promise.resolve(Object.assign(kept, v)),
        remove: (k: string) => Promise.resolve(Reflect.deleteProperty(kept, k)),
      },
    },
    tabs: { query: () => Promise.resolve([{ id: 1, url: 'https://shop.example/team?token=1' }]) },
    scripting: {
      executeScript: () =>
        Promise.resolve([
          {
            result: {
              people: [
                { name: 'Ann Lee', email: 'ann@shop.example' },
                { name: '', email: 'info@shop.example' },
              ],
              phone: '+1 555 0100',
              company: 'Shop Ltd',
            },
          },
        ]),
    },
  };
};

it('connects the browser add-on, which saves a person', async () => {
  const { page, see } = h;
  await h.go('browser-add-on', 'Browser add-on');
  await button('Make a code').click();
  const code = await page.getByLabel('Code for the add-on').inputValue();
  await h.shot('add-on');
  await phone('add-on-phone');

  // The add-on's own window, with SAM really answering it.
  const popup = page as unknown as Page & {
    addInitScript: (fn: () => void) => Promise<void>;
    unroute: (url: string) => Promise<void>;
  };
  await popup.addInitScript(asAddon);
  const sent: { url: string; body: string }[] = [];
  await page.route('**/add-on/person', (async (r: {
    request: () => {
      postData: () => string;
      headers: () => Record<string, string>;
      url: () => string;
    };
    fulfill: (o: { status: number; contentType: string; body: Buffer }) => Promise<void>;
  }) => {
    const { request } = await import('node:http');
    const asked = r.request();
    sent.push({ url: asked.url(), body: asked.postData() });
    const answer = await new Promise<{ status: number; body: Buffer }>((done) => {
      const req = request(
        asked.url(),
        {
          method: 'POST',
          headers: {
            authorization: asked.headers().authorization ?? '',
            origin: `chrome-extension://${'a'.repeat(32)}`,
          },
        },
        (res) => {
          const parts: Buffer[] = [];
          res.on('data', (d: Buffer) => parts.push(d));
          res.on('end', () => {
            done({ status: res.statusCode ?? 0, body: Buffer.concat(parts) });
          });
        },
      );
      req.end(asked.postData());
    });
    await r.fulfill({ ...answer, contentType: 'application/json' });
  }) as never);
  await page.goto(`${h.app.url}/browser-add-on/popup.html`);
  await page.getByLabel('Code from SAM').fill('nonsense');
  await button('Connect').click();
  await see(/not a code from SAM/);
  await page.getByLabel('Code from SAM').fill(code);
  await button('Connect').click();
  await page.getByLabel('First name').waitFor();
  expect(await page.getByLabel('Email').inputValue()).toBe('ann@shop.example');
  expect(await page.getByLabel('Last name').inputValue()).toBe('Lee');
  expect(await page.getByLabel('Note').inputValue()).toBe('Found on https://shop.example/team');
  await h.shot('add-on-popup');
  await button('Save').click();
  await see('Saved to SAM.');
  expect(sent).toHaveLength(1);
  expect(sent[0]?.url).toBe(`${h.app.url}/add-on/person`);
  await h.go('contacts', 'Contacts');
  await see('Ann Lee');
  await h.go('browser-add-on', 'Browser add-on');
  await see(/Last used/);
  await button('Stop Chrome').click();
  await see('None yet.');
  expect(h.errors).toEqual([]);
});

it('reads the people on a page, and nothing else', async () => {
  const { page } = h;
  const read = readFileSync(new URL('read.js', addon), 'utf8');
  const on = async (html: string) => {
    await page.route('**/local-page.html', (r) =>
      r.fulfill({ contentType: 'text/html', body: Buffer.from(html) }),
    );
    await page.goto(`${h.app.url}/local-page.html`);
    return page.evaluate(read as never);
  };
  expect(
    await on(`<meta property="og:site_name" content=" Shop  Ltd ">
      <a href="mailto:ann%40shop.example?subject=Hi">Ann Lee</a> <a href="tel:+15550100">Call</a>
      <a href="mailto:%E0%A4%A">bad</a><p>Write to Info@Shop.example or a@b</p>
      <input value="secret@form.example">`),
  ).toEqual({
    people: [
      { email: 'ann@shop.example', name: 'Ann Lee' },
      { email: 'info@shop.example', name: '' },
    ],
    phone: '+15550100',
    company: 'Shop Ltd',
  });
  // An open message in Gmail, and one written out.
  expect(
    await on(`<span class="gD" email="bo@mail.example" name="Bo Ray">Bo Ray</span>
      <pre>From: "Cy Dee" &lt;cy@mail.example&gt;</pre><a href="tel:1">x</a>`),
  ).toEqual({
    people: [
      { email: 'bo@mail.example', name: 'Bo Ray' },
      { email: 'cy@mail.example', name: 'Cy Dee' },
    ],
    phone: '',
    company: '',
  });
});
