import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './harness.js';

/**
 * Every feature screen beyond the basics, in a real browser: each test uses the screens the
 * way a person would, then checks the result on screen.
 */
let h: Harness;

beforeAll(async () => {
  h = await startHarness();
}, 120_000);

afterAll(async () => {
  await h.close();
});

describe('contacts area', () => {
  it('companies: add, open, edit, see the people there', async () => {
    const { page, go, see } = h;
    await go('companies', 'Companies');
    await page.getByRole('button', { name: 'New company' }).click();
    await page.getByLabel('Company name').fill('Bloom Ltd');
    await page.getByLabel('Website domain').fill('bloom.example');
    await page.getByLabel('Industry').fill('Florist');
    await page.getByRole('button', { name: 'Add company' }).click();
    await page.locator('h1').filter({ hasText: 'Bloom Ltd' }).waitFor();
    await see('Florist');
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.getByLabel('Industry').fill('Flowers and gifts');
    await page.getByRole('button', { name: 'Save company' }).click();
    await see('Flowers and gifts');
    await h.shot('company');
  });

  it('import: a CSV is checked, imported, and links work emails to the company', async () => {
    const { page, go, see } = h;
    await go('import', 'Import contacts');
    const csv = [
      'Email,First Name,Last Name,Stage,Notes',
      'ann@bloom.example,Ann,Lee,lead,hi',
      'bob@bloom.example,Bob,Ray,customer,',
      'carl@other.example,Carl,Diaz,lead,',
      'not-an-email,Dee,Fox,lead,',
    ].join('\n');
    await page.getByLabel('CSV file').setInputFiles({
      name: 'people.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(csv),
    });
    await see('2. Check the columns (4 rows)');
    expect(await page.getByLabel('Column Email').inputValue()).toBe('email');
    expect(await page.getByLabel('Column First Name').inputValue()).toBe('firstName');
    await page.getByRole('button', { name: 'Check first' }).click();
    await see('Check result (nothing saved yet)');
    await see(/3 new, 0 updated, 0 skipped, 1 with problems/);
    await see(/Line 5:/);
    await page.getByRole('button', { name: 'Import 4 rows' }).click();
    await see('Imported');
    await h.shot('import');
    await go('companies', 'Companies');
    await page.getByRole('link', { name: 'Bloom Ltd' }).click();
    await see('People (2)');
    await see('Ann Lee');
  });

  it('fields: add own fields, then fill them in on a contact', async () => {
    const { page, go, see } = h;
    await go('fields', 'Fields');
    await page.getByLabel('Field name').fill('Favourite flower');
    await page.getByLabel('Kind').selectOption('select');
    await page.getByLabel(/Choices/).fill('Roses, Tulips, Lilies');
    await page.getByRole('button', { name: 'Add field' }).click();
    await see('favourite_flower');
    await page.getByLabel('Field name').fill('Wedding date');
    await page.getByLabel('Kind').selectOption('date');
    await page.getByRole('button', { name: 'Add field' }).click();
    await see('wedding_date');

    await go('contacts', 'Contacts');
    await page.getByRole('link', { name: 'Ann Lee' }).click();
    await page.locator('h1').filter({ hasText: 'Ann Lee' }).waitFor();
    await see('Bloom Ltd'); // the company, linked from her work email
    await page.getByRole('button', { name: 'Edit details' }).click();
    await page.getByLabel('Phone').fill('+447700900123');
    await page.getByLabel('Favourite flower').selectOption('Tulips');
    await page.getByLabel('Wedding date').fill('2027-06-12');
    await page.getByRole('button', { name: 'Save details' }).click();
    await see('+447700900123');
    await see('Tulips');
    await see('2027-06-12');
  });

  it('consent: subscribe and unsubscribe per channel', async () => {
    const { page, see } = h;
    await see('Marketing permission');
    await page.getByRole('button', { name: 'Mark email subscribed' }).click();
    await see(/Subscribed \(consent\)/);
    await page.getByRole('button', { name: 'Unsubscribe email' }).click();
    await see(/Blocked: unsubscribed/);
    await page.getByRole('button', { name: 'Unblock' }).click();
    await page.getByRole('button', { name: 'Mark email subscribed' }).waitFor();
    await page.getByLabel('Reason we may send marketing').selectOption('contract');
    await page.getByRole('button', { name: 'Mark texts subscribed' }).click();
    await see(/Subscribed \(contract\)/);
    await h.shot('contact-consent');
  });

  it('notes and tasks can be deleted', async () => {
    const { page, see } = h;
    await page.getByLabel('New note').fill('Temporary note');
    await page.getByRole('button', { name: 'Add', exact: true }).first().click();
    await see('Temporary note');
    await page.getByRole('button', { name: /Delete note Temporary/ }).click();
    await page.getByText('Temporary note').waitFor({ state: 'hidden' });
    await page.getByLabel('New task').fill('Throwaway task');
    await page.getByRole('button', { name: 'Add', exact: true }).nth(1).click();
    await see('Throwaway task');
    await page.getByRole('button', { name: 'Delete task Throwaway task' }).click();
    await page.getByText('Throwaway task').waitFor({ state: 'hidden' });
  });

  it('lists: rules, preview, save, edit and delete', async () => {
    const { page, go, see } = h;
    await go('lists', 'Lists');
    await page.getByRole('button', { name: 'New list' }).click();
    await page.getByLabel('List name').fill('Tulip leads');
    await h.shot('list-new');
    await page.getByLabel('Value 1').selectOption('lead');
    await page.getByRole('button', { name: 'Add a rule' }).click();
    await page.getByLabel('Field 2').selectOption('custom.favourite_flower');
    await page.getByLabel('Value 2').selectOption('Tulips');
    await page.getByRole('button', { name: 'Preview' }).click();
    await see('1 person matches: Ann Lee');
    await page.getByRole('button', { name: 'Save list' }).click();
    await page.locator('h1').filter({ hasText: 'Tulip leads' }).waitFor();
    await see('People in this list (1)');
    await page.getByRole('button', { name: 'Edit rules' }).click();
    await page.getByRole('button', { name: 'Remove rule 2' }).click();
    await page.getByRole('button', { name: 'Save list' }).click();
    await see('People in this list (2)'); // every lead now: Ann and Carl
    await go('lists', 'Lists');
    await see('Tulip leads');
    await page.getByRole('link', { name: 'Tulip leads' }).click();
    await page.getByRole('button', { name: 'Delete list' }).click();
    await page
      .locator('h1')
      .filter({ hasText: /^Lists$/ })
      .waitFor();
    await see('No lists yet.');
  });

  it('duplicates: found and merged', async () => {
    const { page, go, see } = h;
    await go('contacts', 'Contacts');
    await page.getByRole('button', { name: 'New contact' }).click();
    await page.getByLabel('First name').fill('Annie');
    await page.getByLabel('Last name').fill('Lee');
    // Another email, but the same phone number as Ann.
    await page.getByLabel('Email').fill('annie.lee@home.example');
    await page.getByLabel('Phone').fill('+447700900123');
    await page.getByRole('button', { name: 'Add contact' }).click();
    await page.locator('h1').filter({ hasText: 'Annie Lee' }).waitFor();
    await go('duplicates', 'Duplicates');
    await see(/Merge into/);
    await page
      .getByRole('button', { name: /Merge into/ })
      .first()
      .click();
    await see('No duplicates found.');
    await h.shot('duplicates');
  });

  it('had no errors in the page', () => {
    expect(h.errors).toEqual([]);
  });
});
