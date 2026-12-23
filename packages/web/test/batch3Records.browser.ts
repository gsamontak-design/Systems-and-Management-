import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createCompany,
  createContact,
  createRecord,
  defineObject,
  getContact,
  getPlace,
  updateContact,
} from '@sam/core';
import { startHarness, type Harness, type Locator } from './harness.js';

let h: Harness;
/** Every address the app asked while the tests ran. */
const asked: string[] = [];
beforeAll(async () => {
  h = await startHarness({
    deps: {
      fetch: ((url: URL) => {
        asked.push(String(url));
        return Promise.resolve(Response.json([{ lat: '51.501', lon: '-0.141' }]));
      }) as unknown as typeof fetch,
    },
  });
}, 120_000);
afterAll(() => h.close());

const button = (name: string | RegExp) => h.page.getByRole('button', { name });
const list = (name: string) => h.page.getByRole('list', { name });
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** On a phone no page may be wider than the screen. */
const fitsPhone = async (name: string) => {
  await h.page.setViewportSize({ width: 390, height: 844 });
  await pause(200);
  await h.shot(`${name}-phone`);
  const wide = await h.page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  await h.page.setViewportSize({ width: 1400, height: 900 });
  expect(wide, `${name} is wider than a phone`).toBeLessThanOrEqual(0);
};
const choose = async (box: Locator, id: string) => {
  await box.locator(`option[value="${id}"]`).waitFor({ state: 'attached' });
  await box.selectOption(id);
};

it('brings chosen records back to a past moment, and undoes that', async () => {
  const { app, go, page, see, shot } = h;
  // Added three days ago: the screen starts at this time yesterday.
  const ann = createContact(
    { ...app.ctx, now: () => new Date(Date.now() - 3 * 86_400_000) },
    { firstName: 'Ann', lastName: 'Lee' },
  );
  updateContact({ ...app.ctx, importing: true }, ann.id, { firstName: 'Oops', lastName: 'Wrong' });

  await go('restore', 'Bring records back');
  await button('Show what would change').click();
  await see(/^What would change$/);
  await page.getByLabel('Oops Wrong: Last name').uncheck();
  await shot('restore-preview');
  await fitsPhone('restore');
  await button('Bring back 1 detail').click();
  await see('Brought back: 1 detail.');
  expect(getContact(app.ctx, ann.id)).toMatchObject({ firstName: 'Ann', lastName: 'Wrong' });
  await button('Undo this restore').click();
  await see('The restore was undone.');
  expect(getContact(app.ctx, ann.id).firstName).toBe('Oops');

  // From the person's own page the record is chosen already.
  await go(`contacts/${ann.id}`, 'Oops Wrong');
  await page.getByRole('link', { name: 'Bring this back to a past date' }).click();
  await see('Chosen: 1 record');
  await button('Show what would change').click();
  await button('Bring back 2 details').waitFor();

  // And from ticked people in the list.
  await go('contacts', 'Contacts');
  await page.getByLabel('Pick Oops Wrong').check();
  await page.getByRole('link', { name: 'Bring them back to a past date' }).click();
  await see('Chosen: 1 record');
  await page.getByLabel('Which ones').selectOption('ai');
  await button('Show what would change').click();
  await see('Nothing to bring back');
});

it('links people as family or business, with own kinds, and finds them in lists', async () => {
  const { app, go, page, see, shot } = h;
  const mum = createContact(app.ctx, { firstName: 'Mary', lastName: 'Hill' });
  const son = createContact(app.ctx, { firstName: 'Tom', lastName: 'Hill' });
  await go(`contacts/${son.id}`, 'Tom Hill');
  await button('Link someone').click();
  await page.getByLabel('Who', { exact: true }).waitFor();
  await choose(page.getByLabel('Who', { exact: true }), mum.id);
  await page.getByLabel('What they are to Tom').selectOption({ label: 'Parent' });
  await button('Add link').click();
  await list('Linked people').getByText('Parent').waitFor();
  await page.getByText('Your own kinds of link').first().click();
  await page.getByLabel('One is the…').fill('Landlord');
  await page.getByLabel('And the other is the…').fill('Tenant');
  await button('Add this kind').click();
  await button('Remove “Landlord”').waitFor();
  await shot('people-links');
  await fitsPhone('people-links');

  await go(`contacts/${mum.id}`, 'Mary Hill');
  await list('Linked people').getByText('Child').waitFor();
  await list('Linked people').getByRole('link', { name: 'Tom Hill' }).waitFor();

  await go('lists', 'Lists');
  const field = page.getByLabel(/^Field/).first();
  if ((await field.count()) === 0)
    await button(/New list|Make a list/)
      .first()
      .click();
  await field.selectOption('links');
  await page
    .locator('option[value="is_empty"]')
    .filter({ hasText: 'nobody at all' })
    .first()
    .waitFor({ state: 'attached' });
  await shot('list-links');

  await go(`contacts/${son.id}`, 'Tom Hill');
  await button('Remove link to Mary Hill').click();
  await see('Nobody yet. Link a husband or wife');
});

it('links own records to each other, from both sides', async () => {
  const { app, go, page, see, shot } = h;
  defineObject(app.ctx, { key: 'pet', label: 'Pet' });
  defineObject(app.ctx, { key: 'visit', label: 'Visit' });
  createRecord(app.ctx, 'pet', { name: 'Rex' });
  createRecord(app.ctx, 'visit', { name: 'Monday' });
  createRecord(app.ctx, 'visit', { name: 'Tuesday' });
  await go('records/visit', 'Records');
  await button('Add a link field').click();
  await page.getByLabel('Links to').selectOption('pet');
  await page.getByLabel('Name on a visit').fill('Pet seen');
  await page.getByLabel('Name on the pet at the other end').fill('Visits');
  await button('Add link field').click();
  await button('Remove “Pet seen”').waitFor();
  await button('Links of Monday').click();
  const pick = page.getByLabel('Choose for Pet seen', { exact: true });
  await pick.locator('option').filter({ hasText: 'Rex' }).waitFor({ state: 'attached' });
  await pick.selectOption({ label: 'Rex' });
  await button('Unlink Rex').waitFor();
  await shot('record-links');
  await fitsPhone('record-links');
  await button('Close').click();
  await page.getByLabel('Only ones linked by').selectOption({ label: 'Pet seen' });
  const which = page.getByLabel('Linked to which pet', { exact: true });
  await which.locator('option').filter({ hasText: 'Rex' }).waitFor({ state: 'attached' });
  await which.selectOption({ label: 'Rex' });
  await button('Links of Tuesday').waitFor({ state: 'detached' });
  await button('Links of Monday').waitFor();

  await go('records/pet', 'Records');
  await button('Links of Rex').click();
  await button('Unlink Monday').waitFor();
  await button('Remove “Visits”').click();
  await see('This removes 1 link for good. The records stay.');
  await button('Remove link field').click();
  await see('None yet. A link field connects two kinds');
});

it('shows who is near, and sends nothing out until the owner turns that on', async () => {
  const { app, go, page, see, shot } = h;
  const ada = createContact(app.ctx, { firstName: 'Ada', lastName: 'Near' });
  const bea = createContact(app.ctx, { firstName: 'Bea', lastName: 'Close' });
  const far = createCompany(app.ctx, { name: 'Far Ltd' });
  for (const [path, name, place] of [
    [`contacts/${ada.id}`, 'Ada Near', '51.5074, -0.1278'],
    [`contacts/${bea.id}`, 'Bea Close', '51.5200, -0.1000'],
    [`companies/${far.id}`, 'Far Ltd', '53.4808, -2.2426'],
  ] as const) {
    await go(path, name);
    await button('Add a place').click();
    await page.getByLabel('Latitude and longitude').fill(place);
    await button('Save place').click();
    await see(/^At 5\d\./);
  }
  await go(`contacts/${ada.id}`, 'Ada Near');
  await list('Near this customer').getByText('Bea Close').waitFor();
  await see(/2\.\d km \(1\.\d miles\)/);
  await shot('near-this-customer');

  await go('map', 'Map of customers');
  await list('On the map').getByText('Far Ltd').waitFor();
  await shot('map');
  await page.getByRole('combobox', { name: 'Near', exact: true }).selectOption('spot');
  await page.getByLabel('Latitude and longitude').fill('51.5, -0.12');
  await button('Look around here').click();
  await list('On the map').getByText('Far Ltd').waitFor({ state: 'detached' });
  await list('On the map').getByText('Ada Near').waitFor();
  await shot('map-near');
  await fitsPhone('map');

  createContact(app.ctx, { firstName: 'Cara', postcode: 'SW1A 1AA', country: 'GB' });
  await see('This is off, and nothing about your customers’ places leaves this computer.');
  await pause(600);
  expect(asked.filter((u) => u.includes('search'))).toEqual([]);
  await page.getByText('Use another service').click();
  await page.getByLabel(/^Its web address/).fill('https://93.184.216.34/search');
  await button('Use this one').click();
  await button('Turn on and send postcodes to 93.184.216.34').click();
  await see('This is on.');
  await shot('address-lookup');
  await button('Turn off').click();
  await see('This is off');
  expect(asked.join()).not.toContain('Cara');

  await go(`contacts/${bea.id}`, 'Bea Close');
  await button('Take off the map').click();
  await see('No place on the map yet.');
  expect(getPlace(app.ctx, 'contact', bea.id)).toBeNull();
});

it('reports how a detail changed over time, and keeps the report', async () => {
  const { go, page, see, shot } = h;
  await go('reports', 'Reports');
  await page.getByRole('combobox', { name: 'Detail', exact: true }).selectOption('lifecycleStage');
  await button('Show changes over time').click();
  await see(/\d{4}-\d\d · /);
  await shot('history-report');
  await page.getByLabel('What to show').selectOption('who');
  await button('Show changes over time').click();
  await page.getByLabel('What to show').selectOption('time_in');
  await button('Show changes over time').click();
  await page.locator('[placeholder="Name to save it as"]').fill('Time in each stage');
  await button('Save report').click();
  await see('Time in each stage');
  expect(h.errors).toEqual([]);
});
