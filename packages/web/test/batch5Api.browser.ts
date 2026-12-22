import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  builtInActions,
  createContact,
  createDeal,
  createWorkflow,
  getWorkflow,
  listLogTargets,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

let h: Harness;
let accepts = true;
beforeAll(async () => {
  h = await startHarness({
    deps: { fetch: () => Promise.resolve(new Response('ok', { status: accepts ? 200 : 401 })) },
  });
}, 120_000);
afterAll(async () => {
  await h.close();
});

/** How far the page is wider than the window. */
const tooWide = () =>
  h.page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
const phone = () => h.page.setViewportSize({ width: 390, height: 844 });
const desk = () => h.page.setViewportSize({ width: 1400, height: 900 });

describe('using SAM from other programs', () => {
  it('makes a key that may only do some things', async () => {
    const { page, see } = h;
    await h.go('keys', 'API keys');
    await page.getByLabel('Key name').fill('Bookkeeping');
    await page.getByLabel('What it may do').selectOption('read');
    await page.getByLabel('Only some parts').check();
    await page
      .getByLabel(/invoices/i)
      .first()
      .check();
    await h.shot('api-keys');
    await page.getByRole('button', { name: 'Make key' }).click();
    await see(/copy it now/i);
    await page.getByText('Bookkeeping').first().waitFor();
  });

  it('explains how to use it', async () => {
    const { page, see } = h;
    await page.getByRole('link', { name: 'How to use a key' }).click();
    await see('Before you start');
    await see(/curl /);
    await h.shot('api-guide');
    await phone();
    expect(await tooWide()).toBe(0);
    await h.shot('api-guide-phone');
    await desk();
  });
});

describe('sending logs', () => {
  it('adds a tool, tests it, and says when it stopped', async () => {
    const { page, see } = h;
    await h.go('logs', 'Send logs');
    await see('Logs stay on this computer.');
    await page.getByRole('button', { name: 'Add a tool' }).click();
    await page.getByLabel('Name of the tool').fill('Watch');
    await page.getByLabel('Address for logs').fill('https://93.184.216.34/v1/logs');
    await see(/No customer or team member is named/);
    await h.shot('logs-form');
    await page.getByRole('button', { name: 'Start sending' }).click();
    await page.getByRole('button', { name: 'Test Watch' }).click();
    await see('The tool accepted a test entry.');
    accepts = false;
    await page.getByRole('button', { name: 'Test Watch' }).click();
    await see(/The test did not arrive: 93\.184\.216\.34 answered 401/);
    const [t] = listLogTargets(h.app.ctx);
    h.app.ctx.db
      .prepare(
        "UPDATE log_targets SET stopped_at = '2026-12-01T00:00:00.000Z', stopped_reason = 'Stopped after 16 failed tries in a row', last_error = 'It answered 401' WHERE id = ?",
      )
      .run(t?.id);
    await h.go('home', 'Home');
    await h.go('logs', 'Send logs');
    await see(/Stopped after 16 failed tries/);
    await phone();
    expect(await tooWide()).toBe(0);
    await h.shot('logs-phone');
    await desk();
    await page.getByRole('button', { name: 'Start Watch again' }).click();
    await page.getByRole('button', { name: 'Start Watch again' }).waitFor({ state: 'detached' });
  });
});

describe('an automation on a phone', () => {
  it('shows the steps as a list to open, move, add to and save', async () => {
    const { page, see } = h;
    const { ctx } = h.app;
    const note = (id: string, body: string, next: string | null) => ({
      ...{ id, type: 'action', action: 'add_note', params: { text: body }, label: body, next },
    });
    const wf = createWorkflow(ctx, builtInActions(), {
      name: 'Welcome',
      definition: {
        ...{ trigger: { type: 'manual' }, entry: 'one' },
        nodes: [note('one', 'First note', 'two'), note('two', 'Second note', null)],
      },
    });
    await phone();
    await h.go(`automations/${wf.id}`, 'Welcome');
    const list = page.getByLabel('Steps in order');
    await list.getByRole('button', { name: 'Move down: First note' }).click();
    await h.shot('automation-list-phone');
    expect(await tooWide()).toBe(0);
    await list.getByRole('button', { name: 'First note', exact: true }).click();
    await page.getByLabel('Label on the canvas (optional)').fill('Thank them');
    await list.getByRole('button', { name: 'Thank them', exact: true }).waitFor();
    await h.shot('automation-step-phone');
    await page.getByLabel('Add a step').selectOption({ label: 'Wait' });
    await page.getByRole('button', { name: 'Save changes' }).click();
    await see('Saved.');
    const { definition: d, status } = getWorkflow(ctx, wf.id);
    expect(d.entry).toBe('two');
    expect(d.nodes.find((n) => n.id === 'two')).toMatchObject({ next: 'one' });
    expect(d.nodes.find((n) => n.id === 'one')).toMatchObject({ label: 'Thank them' });
    expect(d.nodes).toHaveLength(3);
    expect(status).toBe('draft');
    await page.getByRole('button', { name: 'Switch on' }).click();
    await page.getByRole('button', { name: 'Pause' }).waitFor();
    await page.getByRole('button', { name: 'Drawing' }).click();
    await page.locator('.canvas').waitFor();
    await desk();
  });
});

describe('tables on a phone', () => {
  it('keeps Reports and Fields inside the window', async () => {
    await phone();
    for (const [hash, heading] of [
      ['reports', 'Reports'],
      ['fields', 'Fields'],
    ] as const) {
      await h.go(hash, heading);
      await h.page.waitForTimeout(600);
      expect([hash, await tooWide()]).toEqual([hash, 0]);
      await h.shot(`${heading.toLowerCase()}-phone`);
    }
    await desk();
  });
});

describe('another language', () => {
  it('shows SAM in it, and leaves what people wrote alone', async () => {
    const { page, see } = h;
    const { ctx } = h.app;
    const c = createContact(ctx, { firstName: 'Home', lastName: 'Tasks' });
    createDeal(ctx, { name: 'Contacts', contactId: c.id, amount: 50 });
    await h.go('settings', 'Settings');
    await page.getByLabel('Language of your screens').selectOption('de');
    await page.getByRole('heading', { name: 'Einstellungen' }).waitFor();
    await page.getByRole('link', { name: 'Kontakte', exact: true }).first().waitFor();
    await h.shot('language-settings');
    await h.go('contacts', 'Kontakte');
    await see('Home Tasks');
    await h.go('deals', 'Geschäfte');
    await page.getByText('Contacts', { exact: true }).first().waitFor();
    await h.shot('language-deals');
    await h.go('products', 'Produkte');
    await see('Diese Seite ist noch auf Englisch.');
    await h.go('home', 'Start');
    await h.shot('language-home');
    await phone();
    expect(await tooWide()).toBe(0);
    await h.shot('language-home-phone');
    await desk();
  });

  it('works from right to left too', async () => {
    const { page } = h;
    await h.go('settings', 'Einstellungen');
    await page.evaluate(() => {
      document.documentElement.dir = 'rtl';
    });
    expect(await tooWide()).toBe(0);
    await h.shot('language-rtl');
  });

  it.each([
    ['bn', 'সেটিংস'],
    ['hi', 'सेटिंग'],
    ['fr', 'Réglages'],
    ['es', 'Ajustes'],
    ['en', 'Settings'],
  ])('changes to %s', async (code, heading) => {
    const { page } = h;
    await page.locator('.card').filter({ hasText: 'বাংলা' }).locator('select').selectOption(code);
    await page.getByRole('heading', { name: heading, exact: true }).waitFor();
    if (code !== 'en') {
      await h.go('home', /./);
      await h.shot(`language-home-${code}`);
      await h.go('settings', heading);
    }
  });

  it('never wrote an error to the console', () => {
    expect(h.errors).toEqual([]);
  });
});
