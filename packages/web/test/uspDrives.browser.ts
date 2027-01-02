import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createContact, createFieldJob, setPlace } from '@sam/core';
import { startHarness, type Harness } from './harness.js';

// Nothing is looked up on the internet: every name is at one made-up public address.
vi.mock('node:dns/promises', () => {
  const lookup = () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
  return { lookup, default: { lookup } };
});

// Next Wednesday: a day the business works.
const DAY = new Date(Date.now() + ((3 - new Date().getUTCDay() + 7) % 7 || 7) * 86_400_000)
  .toISOString()
  .slice(0, 10);
let h: Harness;
let second = '';

beforeAll(async () => {
  // A map service where every drive takes 40 minutes.
  const maps: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== 'api.geoapify.com') return fetch(input, init);
    const { sources } = JSON.parse(init?.body as string) as { sources: unknown[] };
    return Promise.resolve(
      Response.json({
        sources_to_targets: sources.map((_, i) =>
          sources.map((__, j) => ({ time: i === j ? 0 : 2400, distance: 21_000 })),
        ),
      }),
    );
  };
  h = await startHarness({ deps: { fetch: maps } });
  const { ctx } = h.app;
  const me = ctx.db.prepare("SELECT id FROM users WHERE role = 'owner'").pluck().get() as string;
  const visit = (title: string, lng: number, atTime: string) => {
    const contactId = createContact(ctx, { firstName: title, email: `${title}@x.test` }).id;
    setPlace(ctx, { type: 'contact', id: contactId, text: `51, ${String(lng)}` });
    return createFieldJob(ctx, { title, day: DAY, atTime, contactId, userId: me }).id;
  };
  visit('Boiler', 0, '09:00');
  second = visit('Tap', 0.3, '10:15');
}, 60_000);
afterAll(() => h.close());

it('shows the drive between visits, who is late, and a time that works', async () => {
  const button = (name: string | RegExp) => h.page.getByRole('button', { name });
  await h.go('visits', 'Visits');
  await h.page.getByLabel('Day', { exact: true }).fill(DAY);
  await h.see('asks no map service');
  await h.page.getByText('Use a map service with a free key of your own').click();
  await h.shot('usp-66-key');
  await h.page.getByLabel(/^Geoapify key/).fill('a-made-up-key-for-geoapify');
  await button('Save the key').click();
  await h.see('40 min drive from the visit before, there at 10:40');
  await h.see('25 min late for 10:15');
  await h.see('40 min of driving');
  await h.shot('usp-66-day');

  await h.go(`visits/${second}`, 'Tap');
  await button(/can be there/).click();
  await h.see('With the drive from the visit before');
  await h.shot('usp-66-times');
  await button('10:45').click();
  await h.see('at 10:45, 60 minutes');
  await h.go('visits', 'Visits');
  await h.page.getByLabel('Day', { exact: true }).fill(DAY);
  await h.see('there at 10:40');
  expect(await h.page.getByText('late for').count()).toBe(0);
  expect(h.errors).toEqual([]);
}, 60_000);
