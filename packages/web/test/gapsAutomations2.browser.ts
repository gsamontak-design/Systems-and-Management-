import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addToList,
  createContact,
  createHandPickedList,
  enrollmentSteps,
  listEnrollments,
  listWorkflows,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

const item = (n: number) =>
  `<item><guid>${String(n)}</guid><title>News ${String(n)}</title></item>`;
let feed = `<rss><channel>${item(1)}</channel></rss>`;
let h: Harness;
beforeAll(async () => {
  h = await startHarness({
    deps: {
      fetch: () => Promise.resolve(new Response(feed)),
    },
  });
  const ivy = createContact(h.app.ctx, { email: 'ivy@mail.example', firstName: 'Ivy' });
  const list = createHandPickedList(h.app.ctx, { name: 'Readers' });
  addToList(h.app.ctx, { id: list.id, contactIds: [ivy.id] });
}, 120_000);
afterAll(async () => {
  await h.close();
});

const newAutomation = async (name: string) => {
  await h.nav('Automations');
  await h.page.getByRole('button', { name: 'New automation' }).click();
  await h.page.getByLabel('Name').fill(name);
};
const csv = (name: string, text: string) => ({
  name,
  mimeType: 'text/csv',
  buffer: Buffer.from(text),
});

describe('automation extras', () => {
  it('keeps a table and looks things up in it', async () => {
    const { page, see } = h;
    await h.nav('Automations');
    await page.getByRole('link', { name: 'Tables' }).click();
    await see('No tables yet.');
    await page.getByRole('button', { name: 'New table' }).click();
    await page.getByLabel('Table name').fill('Areas');
    await page.getByLabel('Columns, one per line').fill('Area\nWho covers it');
    await page.getByRole('button', { name: 'Save table' }).click();
    await see('No rows yet.');
    await page.getByRole('button', { name: 'Add a row' }).click();
    await page.getByLabel('Area', { exact: true }).fill('Ivy');
    await page.getByLabel('Who covers it').fill('Mia');
    await page.getByRole('button', { name: 'Save row' }).click();
    await page.getByRole('cell', { name: 'Mia' }).waitFor();
    await page.getByLabel('CSV file with rows').setInputFiles(csv('a.csv', 'Area\nSouth\n'));
    await see('1 row added.');
    await page.getByRole('button', { name: 'Name and columns' }).click();
    await page.getByLabel('New columns, one per line').fill('Phone');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.getByRole('columnheader', { name: 'Phone' }).waitFor();
    await h.shot('lookup-table');

    await newAutomation('Find the colleague');
    await page.getByRole('button', { name: 'Look up in a table' }).click();
    await page.getByLabel('Which table *').selectOption({ label: 'Areas' });
    await page.getByLabel('Find the row where *').selectOption({ label: 'Area' });
    await page.getByLabel('is *', { exact: true }).fill('{{firstName}}');
    await h.shot('lookup-step');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Create draft' }).click();
    await see('Version 1');
    await page.getByLabel('Find a contact').fill('ivy');
    await page.getByRole('button', { name: 'Ivy', exact: true }).click();
    await page.getByRole('button', { name: 'Switch on and run' }).click();
    await see('Finished: every step ran.');
    const [run] = listEnrollments(h.app.ctx, {});
    expect(
      enrollmentSteps(h.app.ctx, run?.id ?? '').find((s) => s.detail.found !== undefined)?.detail,
    ).toMatchObject({ found: 'yes', who_covers_it: 'Mia' });
    expect(h.errors).toEqual([]);
  });

  it('changes a shared value in one place', async () => {
    const { page, see } = h;
    await h.nav('Automations');
    await page.getByRole('link', { name: 'Shared values' }).click();
    await page.getByRole('button', { name: 'New shared value' }).click();
    await page.getByLabel(/^Short name/).fill('shop phone');
    await page.getByLabel(/^Value/).fill('555 0100');
    await page.getByRole('button', { name: 'Save value' }).click();
    await see('{{shared.shop_phone}}');
    await page.getByRole('button', { name: 'Change shop_phone' }).click();
    await page.getByLabel(/^Value/).fill('555 0199');
    await page.getByRole('button', { name: 'Save value' }).click();
    await see('555 0199');
    await h.shot('shared-values');
    await page.getByRole('button', { name: 'Delete shop_phone' }).click();
    await see('No shared values yet.');
    expect(h.errors).toEqual([]);
  });

  it('starts an automation from a feed', async () => {
    const { page, see } = h;
    await newAutomation('Tell readers');
    await page.getByRole('button', { name: 'Create a task' }).click();
    await page.getByLabel('title *').fill('Send {{trigger.title}}');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByLabel('Starts').selectOption('feed');
    await see('Fill in the address of the feed.');
    await page.getByLabel('Address of the feed (RSS or Atom)').fill('http://93.184.216.34/feed');
    await page.getByLabel('Each new item starts everyone in').selectOption({ label: 'Readers' });
    await h.shot('feed-trigger');
    await page.getByRole('button', { name: 'Create draft' }).click();
    await see('Version 1');
    await page.getByRole('button', { name: 'Switch on', exact: true }).click();
    await page.getByRole('button', { name: 'Pause' }).waitFor();
    await h.app.background.runJob('feeds');
    await h.nav('Automations');
    await page.getByRole('link', { name: 'Tell readers' }).click();
    await see(/^Feed checked/);
    feed = `<rss><channel>${item(2)}${item(1)}</channel></rss>`;
    h.app.ctx.db.prepare("UPDATE feed_checks SET checked_at = '2020-01-01T00:00:00.000Z'").run();
    await h.app.background.runJob('feeds');
    await h.app.background.runJob('automations');
    expect(
      h.app.ctx.db.prepare("SELECT title FROM tasks WHERE title LIKE 'Send%'").pluck().all(),
    ).toEqual(['Send News 2']);
    expect(h.errors).toEqual([]);
  });

  it('sets the reply to a webhook', async () => {
    const { page, see } = h;
    await newAutomation('Answer the shop');
    await page.getByLabel('Starts').selectOption('contact.created');
    await page.getByRole('button', { name: 'Reply to a webhook' }).click();
    await see(/through the website relay always get the usual reply/);
    await page.getByLabel('body *').fill('{"ok": true}');
    await h.shot('webhook-reply');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Create draft' }).click();
    await see('Version 1');
    expect(listWorkflows(h.app.ctx).map((w) => w.name)).toContain('Answer the shop');
    await h.go('hooks', 'Webhooks');
    await see(/the website relay answers by itself/);
    expect(h.errors).toEqual([]);
  });

  it('adds files the AI can answer from', async () => {
    const { page, see } = h;
    await h.go('help', 'Help centre');
    await see('No files yet.');
    await page.getByLabel('Add a file').setInputFiles({
      name: 'costs.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from('Roses cost us 40 pence'),
    });
    const who = page.getByLabel('Who costs.md is for');
    await who.waitFor();
    expect(await who.inputValue()).toBe('team');
    await who.selectOption('customers');
    await h.shot('knowledge-files');
    await expect
      .poll(() => h.app.ctx.db.prepare('SELECT audience FROM knowledge_files').pluck().get())
      .toBe('customers');
    await page.getByRole('button', { name: 'Delete costs.md' }).click();
    await see('No files yet.');
    expect(h.errors).toEqual([]);
  });
});
