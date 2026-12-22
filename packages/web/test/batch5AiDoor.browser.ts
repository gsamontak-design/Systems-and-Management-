import type { Server } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createBookingPage, createProduct, listBookings, listDeals, saveSettings } from '@sam/core';
import { startHarness, type Harness } from './harness.js';
import { connectRelay } from './batch5Relay.kit.js';

let h: Harness;
let relay: Server;
let base = '';

beforeAll(async () => {
  h = await startHarness({ deps: { fetch } });
  const { ctx } = h.app;
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hello@bloom.example',
    postalAddress: '1 Market Street',
    timezone: 'Europe/London',
    defaultCurrency: 'GBP',
    businessHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:30' },
  });
  ({ base, relay } = await connectRelay(ctx));
  createProduct(ctx, { name: 'Bridal bouquet', unitPrice: 120, currency: 'GBP' });
  createProduct(ctx, { name: 'Staff discount', unitPrice: 1, currency: 'GBP' });
  createBookingPage(ctx, {
    title: 'Wedding talk',
    durationMinutes: 30,
    availability: { days: [0, 1, 2, 3, 4, 5, 6], start: '09:00', end: '17:00' },
  });
}, 120_000);
afterAll(async () => {
  relay.close();
  await h.close();
});

/** An assistant of the version before the newest one, which needs the fewest headers. */
async function use(name: string, args: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'TestHelper/1.0' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const body = (await res.json()) as { result: { content: { text: string }[] } };
  return body.result.content[0]?.text ?? '';
}

it('opens the door for AI assistants, answers one, and closes it again', async () => {
  const { app, page, go, see, shot } = h;
  const { ctx } = app;
  await go('ai-visitors', 'AI visitors');
  await see('No AI assistant can see or ask for anything here.');
  expect((await fetch(`${base}/facts`)).status).toBe(404);

  const tick = (label: string) => page.getByLabel(label, { exact: true }).check();
  await tick('Let customers’ AI assistants in');
  await page.getByRole('button', { name: 'Save rules' }).click();
  await see('Pick at least one thing AI assistants may do');
  await tick('Read facts about us');
  await tick('See free times and ask for a booking');
  await tick('Ask for a quote');
  await tick('Opening hours and closed days');
  await tick('Prices of the products ticked below');
  await page.getByLabel('What you do, in a few sentences').fill('Wedding flowers in London');
  await page.getByText('Products and services to share (0 ticked)').click();
  await tick('Bridal bouquet');
  // Without a mailbox no code can be sent, so this one is refused in plain words.
  await tick('Look up an invoice or order');
  await page.getByRole('button', { name: 'Save rules' }).click();
  await see('Connect your email first');
  await page.getByLabel('Look up an invoice or order', { exact: true }).uncheck();
  await page.getByRole('button', { name: 'Save rules' }).click();
  await see('Saved.');
  await see('- Bridal bouquet: £120.00');

  const facts = await (await fetch(`${base}/llms.txt`)).text();
  expect(facts).toContain('Wedding flowers in London');
  expect(facts).not.toContain('Staff discount');

  await app.background.runJob('publish');
  const start = /- (\S+) =/.exec(await use('find_free_times', {}))?.[1];
  const who = { name: 'Mia Moss', email: 'mia@m.example' };
  await use('ask_for_booking', { ...who, page: 'wedding-talk', start, note: 'For two' });
  await use('ask_for_quote', { ...who, what: '12 table pieces' });
  await app.background.runJob('relay');
  await go('found', 'Being found online');
  await go('ai-visitors', 'AI visitors');
  await see('Waiting for your yes or no (2)');
  await see('12 table pieces');
  await shot('ai-visitors');
  expect(listBookings(ctx)).toHaveLength(0);
  await page.getByRole('button', { name: 'Yes, book it' }).click();
  await see('Waiting for your yes or no (1)');
  expect(listBookings(ctx)).toHaveLength(1);
  await page.getByLabel(/a word of explanation/).fill('Not in May');
  await page.getByRole('button', { name: 'Say no' }).click();
  await see('Nothing is waiting.');
  expect(listDeals(ctx).items.some((d) => d.name.includes('Mia'))).toBe(false);
  await see('Quote,');

  await page.setViewportSize({ width: 390, height: 800 });
  await shot('ai-visitors-phone');
  const wide = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(wide).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 1280, height: 900 });

  await page.getByRole('button', { name: 'Close it now' }).click();
  await see('No AI assistant can see or ask for anything here.');
  expect((await fetch(`${base}/facts`)).status).toBe(404);
  expect(h.errors).toEqual([]);
});
