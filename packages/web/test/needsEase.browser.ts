import { afterAll, beforeAll, expect, it } from 'vitest';
import { getForm, saveReview, saveSettings, simpleView, listUsers, writeMeta } from '@sam/core';
import { startHarness, type Harness } from './harness.js';

/** Making SAM easier: a short menu, getting help, always running, instant prices, shown reviews. */
let h: Harness;
beforeAll(async () => {
  h = await startHarness();
  saveSettings(h.app.ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High St',
    timezone: 'UTC',
  });
}, 120_000);
afterAll(async () => {
  expect(h.errors).toEqual([]);
  await h.close();
});
const button = (name: string | RegExp) => h.page.getByRole('button', { name, exact: true });

it('shortens the menu, keeps a page in it, and brings everything back', async () => {
  const { app, go, page, shot } = h;
  const menu = page.getByRole('navigation', { name: 'Main' });
  await go('settings', 'Settings');
  await menu.getByRole('link', { name: 'Automations' }).waitFor();
  await button('We go to our customers').click();
  await menu.getByRole('link', { name: 'Visits' }).waitFor();
  expect(await menu.getByRole('link', { name: 'Automations' }).count()).toBe(0);
  expect(await menu.locator('li').count()).toBeLessThanOrEqual(8);
  await go('money', 'Money');
  const tabs = page.getByRole('navigation', { name: 'Sections' });
  expect(await tabs.getByRole('link').count()).toBe(2);
  await shot('needs-simple');
  await tabs.getByRole('button', { name: 'Show more' }).click();
  await tabs.getByRole('link', { name: 'Expenses' }).click();
  await page.getByRole('button', { name: 'Keep this page in my menu' }).click();
  await menu.getByRole('link', { name: 'Expenses' }).waitFor();
  const me = listUsers(app.ctx)[0]?.id ?? '';
  expect(simpleView(app.ctx, me)?.kept).toEqual(['expenses']);
  await menu.getByRole('button', { name: 'Show more' }).click();
  await menu.getByRole('link', { name: 'Automations' }).waitFor();
  await go('settings', 'Settings');
  await button('Show the full menu').click();
  await button('Show the full menu').waitFor({ state: 'detached' });
});

it('writes a report for help without customer details', async () => {
  const { go, page, see, shot } = h;
  await go('guide/money', 'Guide');
  await page.getByRole('link', { name: 'Get help', exact: true }).click();
  await page.getByLabel(/^What did you do/).fill('The button does nothing.');
  await see('Screen: money');
  await see(/Computer: /);
  await shot('needs-help');
});

it('says when SAM did not run', async () => {
  const { app, go, page, see, shot } = h;
  writeMeta(app.ctx, 'awake_gaps', [{ from: '2026-01-01T01:00:00Z', to: '2026-01-01T07:00:00Z' }]);
  writeMeta(app.ctx, 'morning_check', { at: '2026-01-01T07:01:00Z', problems: ['SAM did not run for 6 hours in the last day'] }); // prettier-ignore
  await go('settings', 'Settings');
  await see('SAM did not run for 6 hours in the last day');
  await page.getByText('When SAM did not run').click();
  await shot('needs-running');
});

it('sets an instant price on a form', async () => {
  const { app, go, page, shot } = h;
  await go('forms', 'Forms');
  await button('New form').click();
  await page.getByLabel('Form name').fill('Cleaning');
  await button('Add a question').click();
  await page.getByLabel('Question 3', { exact: true }).fill('Rooms');
  await page.getByLabel('Answer type 3').selectOption({ label: 'Number' });
  await page.getByLabel('Show an instant price after sending').check();
  await page.getByLabel('Price to start with').fill('40');
  await page.getByLabel('Adds for Rooms: for each one').fill('20');
  await shot('needs-price');
  await button('Save form').click();
  await expect
    .poll(() => getForm(app.ctx, 'cleaning').price)
    .toMatchObject({ start: 40, spreadPercent: 10, parts: [{ is: null, amount: 20 }] });
});

it('puts a review on the website', async () => {
  const { app, go, see, shot } = h;
  saveReview(app.ctx, {
    site: 'google',
    author: 'Ann',
    stars: 5,
    body: 'Lovely work.',
    reviewedOn: '2026-01-02',
    url: 'https://g.page/r/1',
  });
  await go('reviews', 'Reviews');
  await button('Show on my website').click();
  await button('Take off my website').waitFor();
  await see('Connect the website relay in Settings first.');
  await shot('needs-reviews');
});
