import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContact, createContract, recordEvent, writeZip } from '@sam/core';
import { fakeAi } from '../../core/test/batch6FrontDesk.fakes.js';
import { startHarness, type Harness } from './harness.js';

let h: Harness;
const button = (name: string | RegExp) => h.page.getByRole('button', { name });
const label = (name: string | RegExp) => h.page.getByLabel(name);
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const { model } = fakeAi(() => ({
  headlines: ['Warm all winter'],
  texts: ['Book your boiler service today.'],
}));

async function saved(press: () => Promise<void>): Promise<{ name: string; text: string }> {
  const [d] = await Promise.all([h.page.waitForEvent('download'), press()]);
  const path = await d.path();
  return { name: d.suggestedFilename(), text: path === null ? '' : readFileSync(path, 'utf8') };
}

/** On a phone nothing is wider than the screen. */
async function fitsPhone(hash: string, heading: string, shot: string) {
  await h.page.setViewportSize({ width: 390, height: 800 });
  await h.go(hash, heading);
  await h.page.waitForTimeout(300);
  await h.shot(shot);
  const wide = await h.page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(wide).toBeLessThanOrEqual(1);
  await h.page.setViewportSize({ width: 1400, height: 900 });
}

beforeAll(async () => {
  h = await startHarness({ model });
}, 60_000);
afterAll(async () => {
  await h.close();
});

describe('ads', () => {
  it('are planned, taken to Google and counted from a report', async () => {
    await h.go('ads', 'Ads');
    await button('Plan an ad campaign').click();
    await label('Name of the campaign').fill('Spring');
    await label('Page it leads to').fill('https://shop.example/boilers');
    await label('Most to spend a day').fill('5');
    await label('Currency of your ad account').fill('USD');
    await label('First day').fill('2026-11-01');
    await label(/^Where the ads show/).fill('Leeds');
    await label(/^What people search for/).fill('boiler service');
    await label('Headlines, one on a line').fill('A headline that is much too long for Google');
    await h.see('Headline 1: 43 of 30 characters, too long');
    await label('Headlines, one on a line').fill('Boilers serviced');
    await label(/^Ask the AI for ideas/).fill('Boiler service in Leeds');
    await button('Suggest words').click();
    await h.see('AI suggestions');
    await button('Use as headline: Warm all winter').click();
    await button(/^Use as text/).click();
    expect(await label('Headlines, one on a line').inputValue()).toBe(
      'Boilers serviced\nWarm all winter',
    );
    await h.shot('g-ads-form');
    await button('Save the plan').click();
    await h.see('Open Google Ads Editor');
    const file = await saved(() => button('Save the file').first().click());
    expect(file.name).toBe('google-spring.csv');
    expect(file.text).toContain('Paused');
    expect(file.text).toContain('utm_campaign=spring');

    // One lead came through the link, and a report without a currency and with unclear days.
    const { ctx } = h.app;
    const lead = createContact(ctx, { email: 'lead@mail.example' });
    recordEvent(ctx, {
      type: 'form.submitted',
      contactId: lead.id,
      occurredAt: '2026-11-03T10:00:00.000Z',
      properties: { utm: { source: 'google', campaign: 'spring' } },
    });
    const csv =
      'Day,Campaign,Cost,Clicks\n03/11/2026,Spring,12.50,4\n04/11/2026,Spring,2.50,1\n04/11/2026,Old one,9.00,3\n';
    const upload = () =>
      label('Report file').setInputFiles({
        name: 'report.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csv),
      });
    await upload();
    await label('How are the days written in this file?').selectOption('dmy');
    await label('The file does not say the currency. Which one is it?').fill('USD');
    await button('Use this currency').click();
    await h.see('Which plan is each campaign in the file?');
    await h.shot('g-ads-report');
    await button('Count this report').click();
    await h.see(/^Counted 1 campaign/);
    await h.page.locator('.ad-facts').getByText('$15.00').first().waitFor();
    await h.shot('g-ads-results');
    await button('Count the customers').click();
    await h.see(/^Customers for the file/);
  }, 60_000);

  it('for Facebook come as steps to copy, and fit a phone', async () => {
    await h.go('ads', 'Ads');
    await button('Plan an ad campaign').click();
    await label('Where you advertise').selectOption('meta');
    await label('Name of the campaign').fill('Summer');
    await label('Page it leads to').fill('https://shop.example/');
    await label('Most to spend a day').fill('4');
    await label('First day').fill('2026-12-01');
    await label('Headlines, one on a line').fill('Cool');
    await label('Texts, one on a line').fill('A cool summer');
    await label('Picture for the ad').setInputFiles({
      name: 'ad.png',
      mimeType: 'image/png',
      buffer: PNG,
    });
    await h.page.getByRole('img', { name: 'The picture for this ad' }).waitFor();
    await button('Save the plan').click();
    await h.see(/^Open Meta Ads Manager/);
    expect(await label('Link').inputValue()).toContain('utm_campaign=summer');
    const [d] = await Promise.all([
      h.page.waitForEvent('download'),
      h.page.getByRole('link', { name: 'Save the picture' }).click(),
    ]);
    expect(d.suggestedFilename()).toBe('ad-picture.png');
    await h.shot('g-ads-steps');
    await fitsPhone('ads', 'Ads', 'g-ads-phone');
  }, 60_000);
});

describe('income over time', () => {
  it('shows each month and who is behind a number', async () => {
    const { ctx } = h.app;
    const rose = createContact(ctx, { email: 'rose@mail.example', firstName: 'Rose' });
    createContract(ctx, {
      ...{ name: 'Yearly care', contactId: rose.id, startsOn: '2026-01-10', endsOn: '2030-01-09' },
      ...{ unit: 'hours', included: 5, period: 'month', monthly: 50, monthlyCurrency: 'USD' },
    });
    await h.go('income', 'Income over time');
    await h.page.getByRole('img', { name: /^Income a month in USD/ }).waitFor();
    await button(/^At the end/)
      .first()
      .click();
    await h.see(/Yearly care/);
    await h.shot('g-income');
    await label('Currencies').selectOption({ label: 'All in USD' });
    await h.see(/^Every month uses the exchange rate/);
    const file = await saved(() => button('Save as a file').click());
    expect(file.text).toContain('At the start');
    await fitsPhone('income', 'Income over time', 'g-income-phone');
  }, 60_000);
});

describe('data as files', () => {
  it('goes into a folder the owner picks, and can be turned off', async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'sam-data-')));
    await h.go('copies', 'Copies and old data');
    await h.see('These files are not encrypted.');
    await h.page.getByRole('checkbox', { name: 'Contacts' }).check();
    await label('Where the files go').selectOption('other');
    await label('Folder address').fill(folder);
    await button('Turn the export on').click();
    await button('Write the files now').click();
    await h.see(/Last written/);
    expect(readFileSync(join(folder, 'SAM data', 'contacts.csv'), 'utf8')).toContain('rose@mail');
    await h.shot('g-data');
    await button('Turn the export off').click();
    await button('Turn the export on').waitFor();
    await fitsPhone('copies', 'Copies and old data', 'g-data-phone');
  }, 60_000);
});

describe('a design from Canva', () => {
  it('becomes blocks in the email designer, with a picture that is a link', async () => {
    await h.go('emails', 'Marketing');
    await button('New email').click();
    await button('Bring in a design').click();
    const zip = writeZip({
      'index.html': Buffer.from(
        '<h1>Spring sale</h1><p>Come and see.</p><a href="https://shop.example/a"><img src="images/1.png"></a>',
      ),
      'images/1.png': PNG,
    });
    const give = (name: string, mimeType: string, buffer: Buffer) =>
      label('Design file').setInputFiles({ name, mimeType, buffer });
    // A new email starts with a greeting, so SAM asks before it takes that away.
    await give('design.zip', 'application/zip', zip);
    await button('Use this design').click();
    await h.see(/^SAM took over the words/);
    expect(await label('Block 3 click leads to').inputValue()).toBe('https://shop.example/a');
    await h.see(/^Say above what the picture shows/);
    await label('Block 3 picture description').fill('Our spring flowers');
    await h.shot('g-design');
    // A second one asks first.
    await give('flyer.png', 'image/png', PNG);
    await h.see(/Replace your message with this design/);
    await button('Use this design').click();
    await h.see(/^The whole design is one picture now/);
    await label('Block 1 click leads to').fill('https://shop.example/b');
    await label('Block 1 picture description').fill('Sale until Friday');
    await label('Name (only you see this)').fill('Flyer');
    await h.page.getByLabel('Subject', { exact: true }).fill('Sale');
    await button('Save email').click();
    await h.page.getByRole('heading', { name: 'Flyer' }).first().waitFor();
    const body = h.app.ctx.db
      .prepare("SELECT body FROM email_templates WHERE name = 'Flyer'")
      .pluck()
      .get();
    expect(body).toMatch(/\[!\[Sale until Friday\]\(sam:[\w-]+\)\]\(https:\/\/shop\.example\/b\)/);
  }, 60_000);

  it('left nothing in the console', () => {
    expect(h.errors).toEqual([]);
  });
});
