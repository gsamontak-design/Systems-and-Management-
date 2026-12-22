import { afterAll, beforeAll, expect, it } from 'vitest';
import { createContact, createDeal, ensureDefaultPipeline, moveDeal, updateDeal } from '@sam/core';
import { startHarness, type Harness } from './harness.js';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
}, 120_000);
afterAll(() => h.close());

const month = () => new Date().toISOString().slice(0, 7);

it('sets a sales goal and shows how far along it is', async () => {
  const { page, go, see, app } = h;
  const won = ensureDefaultPipeline(app.ctx).stages.find((s) => s.outcome === 'won');
  const deal = createDeal(app.ctx, { name: 'Gala', amount: 250, closeDate: `${month()}-15` });
  moveDeal(app.ctx, deal.id, won?.id ?? '');
  await go('reports', 'Reports');
  await page.getByRole('button', { name: 'Set goal for Whole team' }).click();
  await page.getByLabel(/^Goal for Whole team/).fill('1000');
  await page.getByRole('button', { name: 'Save goal' }).click();
  await see(/250\.00 of .*1,000\.00 \(25%\)/);
  const bar = page.getByRole('progressbar', { name: 'Goal progress for Whole team' });
  expect(await bar.getAttribute('aria-valuenow')).toBe('25');
  await see(/750\.00 to go/);
  await h.shot('sales-goals');

  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  await page.getByLabel('Goal month').selectOption(next.toISOString().slice(0, 7));
  await see(/0\.00 won, no goal set/);
  await page.getByRole('button', { name: "Copy last month's goals" }).click();
  await see(/0\.00 of .*1,000\.00 \(0%\)/);
  await page.getByRole('button', { name: 'Change goal for Whole team' }).click();
  await page.getByRole('button', { name: 'Remove goal' }).click();
  await bar.waitFor({ state: 'hidden' });
  expect(h.errors).toEqual([]);
});

it('works a field out from others and keeps it read-only', async () => {
  const { page, go, see, app } = h;
  await go('fields', 'Fields');
  for (const name of ['Seats', 'Price']) {
    await page.getByLabel('Field name').fill(name);
    await page.getByLabel('Kind').selectOption('number');
    await page.getByRole('button', { name: 'Add field' }).click();
    await page.getByRole('row', { name: new RegExp(`^${name}`) }).waitFor();
  }
  await page.getByLabel('Field name').fill('Total');
  await page.getByLabel('Kind').selectOption('calculated');
  const group = page.getByRole('group', { name: 'Add a field to the formula' });
  await group.getByRole('button', { name: 'Seats' }).click();
  await page.getByLabel('Formula', { exact: true }).press('End');
  await page.getByLabel('Formula', { exact: true }).press('*');
  await group.getByRole('button', { name: 'Price' }).click();
  expect(await page.getByLabel('Formula', { exact: true }).inputValue()).toBe('{seats}*{price}');
  await h.shot('calculated-field');
  await page.getByRole('button', { name: 'Add field' }).click();
  await see('calculated: {seats}*{price}');

  const c = createContact(app.ctx, { email: 'calc@x.example', custom: { seats: 3, price: 7 } });
  await go(`contacts/${c.id}`, /calc@x.example/);
  await see('21');
  await page.getByRole('button', { name: 'Edit details' }).click();
  const total = page.getByLabel('Total (worked out when you save)');
  expect(await total.getAttribute('readonly')).not.toBeNull();
  await page.getByLabel('Seats').fill('10');
  await page.getByRole('button', { name: 'Save details' }).click();
  await see('70');
  expect(h.errors).toEqual([]);
});

it('filters deals and keeps the filters as a view', async () => {
  const { page, go, see, app } = h;
  createDeal(app.ctx, { name: 'Tiny party', amount: 5, closeDate: `${month()}-20` });
  createDeal(app.ctx, { name: 'Someday', amount: 800 });
  await go('deals', 'Deals');
  await see('Someday');
  await page.getByText('Filter and sort').click();
  await page.getByLabel('Closing in').selectOption('this_month');
  await page.getByRole('link', { name: 'Someday' }).waitFor({ state: 'hidden' });
  await see('Tiny party');
  await page.getByLabel('Order').selectOption('amount');
  await page.getByLabel('Call this view').fill('This month');
  await page.getByLabel('Share with the team').check();
  await page.getByRole('button', { name: 'Save view' }).click();
  await page.getByRole('button', { name: 'Delete view' }).waitFor();
  await h.shot('deal-views');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await see('Someday');
  await page.getByLabel('Saved view').selectOption({ label: 'This month (team)' });
  await page.getByRole('link', { name: 'Someday' }).waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Delete view' }).click();
  await page.getByRole('button', { name: 'Delete view' }).waitFor({ state: 'hidden' });
  await page.getByLabel('Amount at least').fill('500');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await see('Someday');
  expect(h.errors).toEqual([]);
});

it('shows what changed with links to the deals', async () => {
  const { page, go, see, app } = h;
  const d = createDeal(app.ctx, { name: 'Slipping', amount: 40, closeDate: '2030-01-01' });
  updateDeal(app.ctx, d.id, { closeDate: '2030-02-01', amount: 60 });
  await go('reports', 'Reports');
  await see(/Close date pushed later: 1 deal, .*60\.00/);
  await page.getByText(/Amount changed: 1 deal, \+.*20\.00/).click();
  await h.shot('what-changed');
  await page.getByRole('link', { name: 'Slipping' }).first().waitFor({ state: 'attached' });
  await page.getByLabel('Changes in').selectOption('30');
  await see(/Won: 1 deal/);
  expect(h.errors).toEqual([]);
});
