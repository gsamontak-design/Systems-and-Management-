import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createContact,
  createInvoice,
  createTicket,
  findContactByEmail,
  type Listener,
} from '@sam/core';
import { fakeListener, fakeModel, VISIT } from '../../core/test/batch3Calls.fakes.js';
import { startHarness, type Harness } from './harness.js';

/** Zapier, Make and n8n, named connections, and sound and video files (batch 7, part H). */
let h: Harness;
let hold = true;
const listener: Listener = {
  ...fakeListener(VISIT),
  write: (_path, _language, signal) =>
    hold
      ? new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            reject(new Error('stopped'));
          });
        })
      : Promise.resolve(VISIT),
  media: {
    look: () =>
      Promise.resolve({
        seconds: 75,
        sound: true,
        stills: [{ at: 6, words: ['PRICE LIST'], things: ['document'] }],
      }),
    soundOf: () => Promise.resolve(),
  },
};
beforeAll(async () => {
  h = await startHarness({
    model: fakeModel(),
    deps: { listener, fetch: () => Promise.resolve(new Response('ok')) },
  });
}, 120_000);
afterAll(async () => {
  await h.close();
}, 60_000);
const button = (name: string | RegExp) => h.page.getByRole('button', { name });
const phone = async (name: string) => {
  await h.page.setViewportSize({ width: 390, height: 800 });
  expect(await h.page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThan(400);
  await h.shot(name);
  await h.page.setViewportSize({ width: 1400, height: 900 });
};

it('joins n8n: news out, people in, and a ready-made file without the key', async () => {
  const { page, see } = h;
  await h.go('other-programs', 'Zapier, Make and n8n');
  await see(/n8n can’t reach SAM yet/);
  await page.getByLabel('A deal was won').check();
  await page.getByLabel('Address from n8n').fill('https://n8n.example/webhook/1');
  await button('Save').click();
  await see('goes to n8n.example');

  await button('Make the address and key').click();
  const key = await page.getByLabel('Value of the header (the key)').inputValue();
  const address = await page.getByLabel('Address of SAM').inputValue();
  expect(key).toMatch(/^key /);
  const wait = page.waitForEvent('download');
  await button('Download the n8n file').click();
  const file = await readFile((await (await wait).path()) ?? '', 'utf8');
  expect(file).toContain(address);
  expect(file).not.toContain(key.slice(4));

  // What the screen gives really works.
  const res = await fetch(address, {
    method: 'POST',
    headers: { 'X-SAM-Signature': key },
    body: JSON.stringify({ email: 'zoe@x.example', first_name: 'Zoe' }),
  });
  expect(res.ok).toBe(true);
  expect(findContactByEmail(h.app.ctx, 'zoe@x.example')?.firstName).toBe('Zoe');
  await h.shot('programs');
  await phone('programs-phone');

  await page.getByLabel('Program').selectOption('Zapier');
  await see(/You need a paid Zapier plan/);
  await button('Make the address and key').waitFor();
  await page.getByLabel('Program').selectOption('n8n');
  await button('Turn off this address').click();
  await button('Make the address and key').waitFor();
  expect(h.errors).toEqual([]);
});

it('finds an app by name, with steps and how sure SAM is', async () => {
  const { page, see } = h;
  await h.go('connect', 'All connections');
  await page.getByLabel('Find an app').fill('airbnb');
  await see('By the maker’s documentation');
  await page.getByText('How to do it: Airbnb calendar').click();
  await see(/paste it on a line of its own/);
  await h.shot('named');
  await phone('named-phone');
  await page.getByRole('link', { name: 'Set up Airbnb calendar' }).click();
  await page.getByRole('heading', { name: 'Your calendars' }).waitFor();
  await h.go('ai-reach', 'Ask from anywhere');
  await see(/only once a day/);
  expect(h.errors).toEqual([]);
});

it('listens to a video on a contact, stops when asked, and proposes a task', async () => {
  const { page, see } = h;
  const ann = createContact(h.app.ctx, { email: 'ann@x.example', firstName: 'Ann' });
  await h.go(`contacts/${ann.id}`, /Ann/);
  await page
    .getByLabel('Add a file')
    .setInputFiles({ name: 'visit.mp4', mimeType: 'video/mp4', buffer: Buffer.from('film') });
  await button('Listen to visit.mp4').click();
  await see(/The people in a recording should know/);
  await h.shot('listen-ask');
  await button('Start listening').click();
  await see(/SAM is listening/);
  await button('Stop').click();
  await see('Stopped.');
  hold = false;
  await button('Start listening').click();
  await see('Priya wants a quote for twenty boxes.');
  await see(/Tasks SAM proposes: 1/);
  await page.getByText(/Everything that was said/).click();
  await see(VISIT);
  await page.getByText('What was on the picture').click();
  await see('0:06: document, PRICE LIST');
  await h.shot('listen');
  await phone('listen-phone');
  await button('Delete the text').click();
  await button('Start listening').waitFor();
  expect(h.errors).toEqual([]);
});

it('shows money, support, bookings and emails in German and Hindi', async () => {
  const { page } = h;
  const ctx = h.app.ctx;
  const { id: contactId } = createContact(ctx, { firstName: 'Ingrid', lastName: 'Berg' });
  createTicket(ctx, { subject: 'Die Tür klemmt', contactId, priority: 'high' });
  createInvoice(ctx, {
    contactId,
    lines: [{ name: 'Rosen', quantity: 1, unitPrice: 1234.56 }],
  });
  const speak = async (code: string, settings: string) => {
    await h.go('settings', /./);
    await page.locator('.card').filter({ hasText: 'বাংলা' }).locator('select').selectOption(code);
    await page.getByRole('heading', { name: settings, exact: true }).waitFor();
  };
  const screens = {
    de: [
      ['money', 'Geld', 'Entwurf', 'rechnungen'],
      ['tickets', 'Support', 'hoch', 'tickets'],
      ['bookings', 'Buchungen', 'KI-Antworten', 'buchungen'],
      ['emails', 'Marketing', 'Neue E-Mail', 'emails'],
    ],
    hi: [['money', 'पैसा', 'नया चालान', 'hindi']],
  } as const;
  const settings = { de: 'Einstellungen', hi: 'सेटिंग' };
  for (const code of ['de', 'hi'] as const) {
    const list = screens[code];
    await speak(code, settings[code]);
    for (const [path, title, word, shot] of list) {
      await h.go(path, title);
      await page.getByText(word).first().waitFor();
      expect(await page.getByText(/noch auf Englisch|अभी अंग्रेज़ी/).count()).toBe(0);
      if (path === 'money')
        expect(await page.getByText(/1[.,]234[.,]56/).count()).toBeGreaterThan(0);
      await h.shot(`language-${shot}`);
    }
  }
  await speak('de', settings.de);
  await h.go('money', 'Geld');
  await phone('language-phone');
  await speak('en', 'Settings');
  await h.go('money', 'Money');
});
