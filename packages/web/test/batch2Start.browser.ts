import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  builtInActions,
  createContact,
  createInvoice,
  getSettings,
  issueInvoice,
  listContacts,
  listKnowledgeFiles,
  queueChange,
  saveSettings,
} from '@sam/core';
import { zip } from '../../core/test/batch2Start.zip.js';
import { tempDir } from '../../core/test/helpers.js';
import { startHarness, type Harness } from './harness.js';

/** First steps, sample data, what to do next, the guide, files, proof, safe copies, practice. */
let h: Harness;

beforeAll(async () => {
  h = await startHarness();
}, 120_000);

afterAll(async () => {
  await h.close();
}, 60_000);

const button = (name: string | RegExp) => h.page.getByRole('button', { name, exact: true });
const field = (name: string) => h.page.getByLabel(name, { exact: true });
const combo = (name: string) => h.page.getByRole('combobox', { name, exact: true });
const gone = (text: string | RegExp) =>
  h.page.getByText(text).first().waitFor({ state: 'hidden', timeout: 10_000 });
const card = (title: string) => h.page.locator('.card').filter({ hasText: title }).first();

describe('starting with SAM', () => {
  it('first steps: does one, skips one, and remembers', async () => {
    await h.see('First steps');
    await h.see('4 left.');
    await button('Add sample data').waitFor();
    await h.shot('first-steps');
    await h.page.getByRole('link', { name: 'Add details', exact: true }).click();
    // Home says "your business" too, so wait for the page itself.
    await h.page.locator('h1').filter({ hasText: 'Settings' }).waitFor();
    saveSettings(h.app.ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
    });
    await h.go('home', 'Home');
    await h.see('3 left.');
    await button('Skip').first().click();
    await h.see('2 left.');
    await button('Skip all').click();
    await gone('First steps');
  });

  it('sample data: fills SAM, gives something to do, and goes in one click', async () => {
    const real = createContact(h.app.ctx, { firstName: 'Real', email: 'real@person.example' });
    const lastMonth = { ...h.app.ctx, now: () => new Date(Date.now() - 30 * 86_400_000) };
    const invoice = createInvoice(lastMonth, {
      contactId: real.id,
      dueDays: 1,
      lines: [{ name: 'Roses', unitPrice: 40, quantity: 1 }],
    });
    issueInvoice(lastMonth, invoice.id);
    await h.go('copies', 'Copies and old data');
    await button('Add sample data').click();
    await h.see(/You are looking at sample data/);
    await h.see('What to do next');
    await h.see('Ask Tom Reyes (sample) for $250.00');
    await h.shot('home-sample');
    const next = card('What to do next');
    const before = await next.locator('li').count();
    expect(before).toBe(3); // The rest is one click away.
    await next.getByRole('button', { name: /^Show all/ }).click();
    const all = await next.locator('li').count();
    expect(all).toBeGreaterThan(3);
    const pick = h.page.getByLabel(/^Set aside: Ask Tom Reyes/);
    await pick.selectOption({ label: 'Tomorrow' });
    await gone('Ask Tom Reyes (sample) for $250.00');
    await h.page
      .getByLabel(/^Set aside:/)
      .first()
      .selectOption({ label: 'Dismiss' });
    await h.page.waitForTimeout(400);
    expect(await next.locator('li').count()).toBe(all - 2);
    await next.locator('a.button').first().click();
    await h.page
      .locator('h1')
      .filter({ hasText: /sample|Ticket|./ })
      .first()
      .waitFor();
    await h.go('home', 'Home');
    await button('Remove sample data').click();
    await gone(/You are looking at sample data/);
    expect(listContacts(h.app.ctx).items.map((c) => c.firstName)).toEqual(['Real']);
  });

  it('the guide: explains every main screen, and can be searched', async () => {
    const links = h.page.getByRole('navigation', { name: 'Main' }).locator('.side-scroll a');
    for (let i = 0; i < (await links.count()); i++) {
      await links.nth(i).click();
      const name = (await links.nth(i).getAttribute('href'))?.replace('#/', '') ?? '';
      await h.page.getByLabel('How this screen works').click();
      await h.page
        .locator('h1')
        .filter({ hasText: /^Guide$/ })
        .waitFor();
      await h.page.locator(`.card a[href="#/${name}"]`).first().waitFor({ timeout: 5000 });
      expect(await h.page.locator('.card').count(), name).toBe(1);
    }
    await h.go('guide', 'Guide');
    await field('Search the guide').fill('practice copy');
    await h.see('Copies and old data');
    await h.shot('guide');
    await field('Search the guide').fill('zzz');
    await h.see('Nothing about that. Try one simple word.');
  });
});

describe('files and proof', () => {
  it('the AI can read a Word file, and says so when it can’t', async () => {
    await h.go('help', /Help cent/);
    const word = zip({
      'word/document.xml':
        '<w:document><w:body><w:p><w:r><w:t>Parking is free behind the shop.</w:t></w:r></w:p></w:body></w:document>',
    });
    const add = field('Add a file');
    await add.setInputFiles({ name: 'Visit.docx', mimeType: 'application/msword', buffer: word });
    await h.page.getByLabel('Who Visit.docx is for').waitFor();
    expect(listKnowledgeFiles(h.app.ctx).map((f) => f.name)).toEqual(['Visit.docx']);
    await add.setInputFiles({
      name: 'Broken.docx',
      mimeType: 'application/msword',
      buffer: Buffer.from('not a file'),
    });
    await h.page.getByRole('alert').first().waitFor();
    await h.shot('files');
  });

  it('shows the approver where each claim comes from', async () => {
    queueChange(h.app.ctx, builtInActions(), {
      tool: 'draft_email',
      args: {
        subject: 'Your visit',
        body: 'Parking is free. We refund any order within 30 days.',
      },
      requestedBy: 'Claude',
    });
    await h.go('approvals', 'Approvals');
    await h.see('1 claim has no source: check before you approve');
    await h.see('no source found');
    await h.page.getByRole('link', { name: 'File “Visit.docx”' }).waitFor();
    await h.shot('proof');
  });
});

describe('copies and old data', () => {
  it('keeps a locked copy in another folder, and brings it back', async () => {
    const drive = tempDir('drive');
    await h.go('copies', 'Copies and old data');
    const away = card('Safe copy in another place');
    await h.shot('copies-empty');
    await away.getByLabel('Where the copies are').selectOption({ label: 'Another folder' });
    await away.getByLabel('Folder address').fill(drive);
    await field('Lock the copies with a passphrase').check();
    await field('Passphrase').fill('open sesame 1');
    await field('Passphrase again').fill('something else');
    await button('Save and copy now').click();
    await h.see('The two passphrases are not the same');
    await field('Passphrase again').fill('open sesame 1');
    await button('Save and copy now').click();
    await h.see('up to date and checked');
    await h.see(/locked with your passphrase/);

    const back = card('Bring back a safe copy');
    await back.getByLabel('Where the copies are').selectOption({ label: 'Another folder' });
    await back.getByLabel('Folder address').fill(drive);
    await button('Look for copies').click();
    await field('Passphrase of the copy').fill('wrong words');
    await back.getByRole('button', { name: /^Bring back the copy from/ }).click();
    await h.page.getByRole('alert').first().waitFor();
    await field('Passphrase of the copy').fill('open sesame 1');
    await back.getByRole('button', { name: /^Bring back the copy from/ }).click();
    await h.see(/Restart SAM to finish/);
    await h.shot('copies');
  });

  it('warns on Home when the last good copy is old', async () => {
    const row = h.app.ctx.db
      .prepare("SELECT value FROM workspace_meta WHERE key = 'away_backup'")
      .get() as { value: string };
    h.app.ctx.db
      .prepare("UPDATE workspace_meta SET value = ? WHERE key = 'away_backup'")
      .run(JSON.stringify({ ...JSON.parse(row.value), lastGoodAt: '2020-01-01T00:00:00.000Z' }));
    await h.go('home', 'Home');
    await h.see(/Your safe copy is out of date/);
    await h.shot('home-warning');
    await h.page.getByRole('link', { name: 'See safe copies' }).click();
    await button('Copy now').click();
    await h.see('up to date and checked');
  });

  it('old data: shows what would go before anything is turned on', async () => {
    await h.go('copies', 'Copies and old data');
    await combo('Website visits').selectOption({ label: 'Keep for 1 year' });
    await button('See what would be deleted').click();
    await h.see('0 visits');
    await button('Turn these rules on').click();
    await h.see(/SAM tidies up once a day/);
    await combo('Website visits').selectOption({ label: 'Keep for ever' });
    await button('Save').click();
    await h.see('Saved. Nothing is deleted by age.');
  });

  it('practice copy: marked everywhere, changes nothing real, easy to throw away', async () => {
    await button('Make a practice copy').click();
    await h.see('Practice copy.');
    await h.see(/your real SAM/);
    await h.shot('practice');
    await h.page.goto(`${h.app.url}/practice/#/settings`);
    await h.page.locator('.practice-banner').waitFor();
    await expect.poll(() => field('Business name').inputValue()).toBe('Bloom');
    await field('Business name').fill('Pretend Ltd');
    await button('Save settings').click();
    await h.see('Saved.');
    expect(h.app.practice.open()).not.toBeNull();
    expect(getSettings(h.app.practice.open()?.ctx ?? h.app.ctx)?.businessName).toBe('Pretend Ltd');
    expect(getSettings(h.app.ctx)?.businessName).toBe('Bloom');
    await h.page.getByRole('link', { name: 'Back to the real SAM' }).click();
    await button('Throw it away').click();
    await button('Make a practice copy').waitFor();
    expect(existsSync(join(h.app.ctx.db.name, '..', 'practice'))).toBe(false);
  });

  it('shows no errors', () => {
    expect(h.errors).toEqual([]);
  });
});
