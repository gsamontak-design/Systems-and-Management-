import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  checkWatchedCompanies,
  createCompany,
  createContact,
  linkVisitor,
  receiveVisit,
  saveSettings,
} from '@sam/core';
import { fakeAi } from '../../core/test/batch6FrontDesk.fakes.js';
import {
  fakeNet,
  GLEIF,
  HOUSE,
  HOUSE_KEY,
  houseCompany,
  LEI,
  leiRecord,
} from '../../core/test/batch7Companies.fakes.js';
import { startHarness, type Harness } from './harness.js';

// Nothing is looked up on the internet: every name is at one made-up public address.
vi.mock('node:dns/promises', () => {
  const lookup = () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
  return { lookup, default: { lookup } };
});

let h: Harness;
let companyId = '';
const net = fakeNet({
  [GLEIF]: {
    data: [
      leiRecord('Rose Bakery Leeds Limited'),
      leiRecord('Rose Bakery Holdings', {}, 'B'.repeat(20)),
    ],
  },
  [`${GLEIF}/${LEI}`]: { data: leiRecord('Rose Bakery Leeds Limited') },
  [`${HOUSE}/advanced-search/companies`]: {
    items: [
      houseCompany({ company_name: 'NEW BAKERY LTD', company_number: '00000002' }),
      houseCompany({ company_name: 'ROSE BAKERY OF LEEDS', company_number: '00000003' }),
    ],
  },
  'https://nominatim.openstreetmap.org/search': [
    { display_name: 'Boise, Idaho, United States', boundingbox: [43.5, 43.7, -116.4, -116.1] },
  ],
  'https://overpass-api.de/api/interpreter': {
    elements: [
      { type: 'node', id: 1, tags: { name: 'Ace Plumbing', website: 'ace.test' } },
      { type: 'node', id: 2, tags: { name: 'Bee Plumbing', 'addr:city': 'Boise' } },
    ],
  },
  'https://rose.test/':
    '<title>Rose</title><p>We bake bread for cafés in Leeds.</p><a href="tel:+441134960000">Ring</a><p>info@rose.test</p>',
  'https://new.test/': '<title>New</title><p>We bake cakes for weddings.</p><p>info@new.test</p>',
});
const near: typeof fetch = (input, init) =>
  new URL(input instanceof Request ? input.url : input).hostname === '127.0.0.1'
    ? fetch(input, init)
    : net.deps.fetch(input, init);
const { model } = fakeAi((s) =>
  s.includes('You describe')
    ? { claims: [{ says: 'They bake wedding cakes.', page: 1, words: 'bake cakes for weddings' }] }
    : {
        fits: 'A bakery that needs good flour.',
        subject: 'Flour for your cakes',
        message: 'Hello, we mill flour close to you. May we send you a bag to try?',
      },
);
const button = (name: string | RegExp) => h.page.getByRole('button', { name });

/** Nothing on a phone may be wider than the phone. */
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
  h = await startHarness({ model, deps: { fetch: near } });
  const { ctx } = h.app;
  saveSettings(ctx, {
    businessName: 'Mill',
    fromName: 'Mill',
    fromEmail: 'hello@flour.example',
    postalAddress: '1 Mill Lane, Leeds',
  });
  companyId = createCompany(ctx, { name: 'Rose Bakery', domain: 'rose.test' }).id;
  const ann = createContact(ctx, { firstName: 'Ann', lastName: 'Lee', companyId });
  linkVisitor(ctx, 'visitor-0123456789', ann.id);
  receiveVisit(
    ctx,
    { visitor: 'visitor-0123456789', url: 'https://mine.test/prices', title: 'Prices' },
    { key: 'v1', at: new Date() },
  );
}, 120_000);
afterAll(async () => {
  await h.close();
}, 60_000);

describe('a company from open sources', () => {
  it('says what goes out, shows what it finds, and takes over what is ticked', async () => {
    await h.go(`companies/${companyId}`, 'Rose Bakery');
    await button('Look it up').click();
    await h.see('gets the name “Rose Bakery”');
    await h.see('gets a visit to rose.test');
    await button('Send this and look').click();
    await h.see('Which one is it?');
    await button('Rose Bakery Leeds Limited is the one').click();
    await h.see('Found, and not the same as in SAM');
    await h.page.getByLabel('Take over postcode from GLEIF').check();
    await h.page.getByLabel('Take over general phone from Their own website').check();
    await h.shot('f-35-found');
    await button('Take over what I ticked').click();
    await button('Forget general phone').waitFor();
    await h.see('LS1 4AB');
  }, 60_000);

  it('is watched, and says what changed and who came by', async () => {
    await button('Watch this company').click();
    await h.page.getByLabel(/^Its entry in the company register/).check();
    await h.page.getByLabel(/^A page to watch/).fill('rose.test');
    await button('Save what to watch').click();
    await h.see('Nothing has changed yet.');
    const { ctx } = h.app;
    await checkWatchedCompanies(ctx, net.deps);
    net.pages['https://rose.test/'] = '<p>We are looking for a second shop.</p>';
    net.pages[`${GLEIF}/${LEI}`] = { data: leiRecord('Rose & Son Limited') };
    ctx.db.prepare("UPDATE company_watches SET next_at = ''").run();
    await checkWatchedCompanies(ctx, net.deps);
    await h.go('website', 'Website visits');
    await h.see('Companies on your website');
    await h.see('SAM cannot tell which company');
    await h.see('1 page view, last');
    await h.shot('f-297-website');
    await h.page.getByRole('link', { name: 'Rose Bakery' }).click();
    await h.page.getByRole('heading', { name: 'On your website', exact: true }).waitFor();
    await h.see(/Its name is now “Rose & Son Limited”/);
    await h.see('We are looking for a second shop.');
    await h.shot('f-36-watch');
    await fitsPhone(`companies/${companyId}`, 'Rose Bakery', 'f-35-phone');
  }, 60_000);
});

describe('finding new business', () => {
  it('goes from a search to a draft that a person sends', async () => {
    await h.go('new-business', 'Find new business');
    await h.page.getByLabel(/^In your own words/).fill('Bakeries near our mill');
    await button('Save the description').click();
    await h.see('Saved.');
    // Without any key: a town in another country.
    await h.page.getByLabel(/^Country/).selectOption('US');
    await h.page.getByLabel('Town').fill('Boise');
    await h.page.getByLabel('Kind of business').selectOption('43220');
    await button('Search the map').click();
    await h.see('Looked in Boise, Idaho');
    await h.page.getByLabel('Pick Ace Plumbing').check();
    await h.shot('usp-74-map');
    await button('Add what I picked to my list').click();
    await h.see('1 company added to your list.');

    await h.page.getByLabel(/^Companies House key/).fill(HOUSE_KEY);
    await button('Save the key').click();
    await h.page.getByLabel('Town').fill('Leeds');
    await h.page.getByLabel('Kind of business').selectOption({ label: 'Bakeries' });
    await button('Search the register').click();
    await h.page.getByLabel('Pick NEW BAKERY LTD').check();
    await h.shot('f-129-search');
    await button('Add what I picked to my list').click();
    await h.see('NEW BAKERY LTD');
    await h.page.getByLabel(/^One on each line/).fill('Rose Bakery\nOther Bakery, other.test');
    await button('Add these to my list').click();
    await h.see('Left out: Rose Bakery: already in SAM');

    const row = h.page.locator('details.prospect').filter({ hasText: 'NEW BAKERY LTD' });
    await row.locator('summary').click();
    await row.getByLabel('Website of NEW BAKERY LTD').fill('new.test');
    await row.getByRole('button', { name: 'Read their website' }).click();
    await row.getByText('They bake wedding cakes.').waitFor();
    await row.getByText('A bakery that needs good flour.').waitFor();
    expect(await row.getByLabel(/^To/).inputValue()).toBe('info@new.test');
    await row.getByLabel(/^Which country/).selectOption('IN');
    await row.getByText('I checked the rules, and may send this').waitFor();
    await row.getByLabel(/^Which country/).selectOption('DE');
    await row.getByText(/has to agree before it gets advertising/).waitFor();
    await h.shot('f-129-draft');
    await row.getByRole('button', { name: 'Send this message' }).click();
    // The test app has no mailbox, so nothing can go out here.
    await row.getByRole('alert').waitFor();
    await row.getByRole('button', { name: 'Add to SAM' }).click();
    await row.getByRole('link', { name: 'Open in SAM' }).waitFor();
    await fitsPhone('new-business', 'Find new business', 'f-129-phone');
    expect(h.errors).toEqual([]);
  }, 60_000);
});
