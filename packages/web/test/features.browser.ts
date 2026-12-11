import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  actorFor,
  builtInActions,
  createWorkflow,
  enrollContact,
  getEnrollment,
  getErrorAutomation,
  listWorkflows,
  setWorkflowStatus,
  answerVisitor,
  createCompany,
  createContact,
  createDeal,
  createQuote,
  createTask,
  createTicket,
  ensureDefaultPipeline,
  getContact,
  getTicket,
  createUser,
  currencySetup,
  findUserByEmail,
  listPipelines,
  receiveChatMessage,
  recordEvent,
  saveApprovalRule,
  totpCode,
  totpStep,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

/**
 * Every feature screen beyond the basics, in a real browser: each test uses the screens the
 * way a person would, then checks the result on screen.
 */
let h: Harness;

const DRAWN_FLOW = {
  name: 'Chat triage',
  startWhen: 'chat.received',
  steps: [
    {
      do: 'ai_sort',
      with: { text: '{{trigger.text}}', categories: ['Wedding', 'Other'] },
    },
    {
      choose: '{{steps.s1.category}}',
      paths: [
        {
          when: 'equals',
          is: 'Wedding',
          steps: [{ do: 'slack_message', with: { message: 'Wedding enquiry from {{firstName}}' } }],
        },
      ],
      otherwise: [{ do: 'create_task', with: { title: 'Answer {{firstName}}' } }],
    },
  ],
};

beforeAll(async () => {
  // A pretend local AI for the AI steps in automations.
  h = await startHarness({
    model: {
      name: 'fake',
      chat: (messages) => {
        const last = messages.at(-1);
        // "Draw it for me": a whole flow with an AI step, a choice of paths and an app.
        if (last?.role === 'user' && last.content.startsWith('Make an automation:')) {
          return Promise.resolve({
            content: '',
            toolCalls: [{ id: 'd1', name: 'draft_workflow', arguments: DRAWN_FLOW }],
          });
        }
        return Promise.resolve({
          content: (messages[0]?.content ?? '').includes('sort messages')
            ? '{"category": "Wedding"}'
            : 'Thanks!',
          toolCalls: [],
        });
      },
    },
  });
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

  it('import: companies, then deals that name them; unknown stages are listed as problems', async () => {
    const { page, go, see } = h;
    await go('import', 'Import contacts');
    await page.getByLabel('What are you importing?').selectOption('companies');
    await see('Import companies');
    await page.getByLabel('CSV file').setInputFiles({
      name: 'companies.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('Company,Website,Sector\nRiver Florists,river.example,Flowers\n'),
    });
    await see('2. Check the columns (1 rows)');
    expect(await page.getByLabel('Column Website').inputValue()).toBe('domain');
    await page.getByRole('button', { name: 'Import 1 rows' }).click();
    await see(/1 new, 0 updated/);
    await page.getByLabel('What are you importing?').selectOption('deals');
    await see('Import deals');
    await page.getByLabel('CSV file').setInputFiles({
      name: 'deals.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(
        'Deal,Value,Stage,Company\nRiver weddings,"1,500",Proposal,river.example\nOdd one,5,Nope,\n',
      ),
    });
    await see('2. Check the columns (2 rows)');
    expect(await page.getByLabel('Column Value').inputValue()).toBe('amount');
    await page.getByRole('button', { name: 'Check first' }).click();
    await see(/1 new, 0 updated, 0 skipped, 1 with problems/);
    await see('Line 3: no stage called "Nope"');
    await page.getByRole('button', { name: 'Import 2 rows' }).click();
    await see('Imported');
    await page.getByRole('link', { name: 'See your deals →' }).click();
    await see('River weddings');
  });

  it('search: the top box finds records under the pages and opens them', async () => {
    const { page, go, see } = h;
    await go('home', /.+/);
    const box = page.getByRole('combobox', { name: 'Jump to a page' });
    await box.fill('river');
    const company = page.getByRole('option', { name: /River Florists/ });
    await company.waitFor();
    await see('River weddings');
    expect(await company.getAttribute('aria-selected')).toBe('true');
    await box.press('Enter');
    await see('Flowers');
    expect(await page.evaluate(() => window.location.hash)).toMatch(/^#\/companies\/.+/);
    await box.fill('deal');
    await page.getByRole('option', { name: 'Deals' }).waitFor();
    expect(await page.getByRole('option').first().textContent()).toBe('Deals');
    await box.press('Escape');
    await page.getByRole('listbox').waitFor({ state: 'hidden' });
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
});

describe('marketing area', () => {
  it('needs business details and a mailbox first', async () => {
    const { page, go, see } = h;
    await go('settings', 'Settings');
    await page.getByLabel('Business name').fill('Bloom Florist');
    await page.getByLabel('Emails come from (name)').fill('Bloom');
    await page.getByLabel('Emails come from (address)').fill('hi@bloom.example');
    await page.getByLabel(/Postal address/).fill('1 Market St, Town');
    await page.getByLabel('Tracking link address (optional)').fill('https://bloom.example');
    await page.getByRole('button', { name: 'Save settings' }).click();
    await see('Saved.');
    await page.getByRole('button', { name: 'Connect mailbox' }).click();
    await page.getByLabel('Email address').fill('hi@bloom.example');
    await page.getByLabel('App password').fill('app-password');
    await page.getByRole('button', { name: 'Connect mailbox' }).click();
    await see(/Sending as hi@bloom.example/);
  });

  it('emails: write one, preview it for a person, send it, see it on their page', async () => {
    const { page, nav, see } = h;
    await nav('Marketing');
    await page.getByRole('button', { name: 'New email' }).click();
    await page.getByLabel('Name (only you see this)').fill('Spring offer');
    await page
      .getByLabel('Subject', { exact: true })
      .fill('Spring flowers for {{firstName | you}}');
    await page.locator('textarea').first().fill('Hi {{firstName | there}},\n\nTulips are in!');
    await see('{{company.name}}');
    await page.getByRole('button', { name: 'Save email' }).click();
    await page.locator('h1').filter({ hasText: 'Spring offer' }).waitFor();
    await page.getByLabel('Find person').fill('Ann');
    await page
      .getByLabel('Person', { exact: true })
      .selectOption({ label: 'Ann Lee <ann@bloom.example>' });
    await page.getByRole('button', { name: 'Preview' }).click();
    await see('Spring flowers for Ann');
    await page.getByRole('button', { name: 'Send now' }).click();
    await see(/Sent\.|Not sent/);
    await h.shot('email');
  });

  it('emails: design with blocks, reorder, preview a button, save', async () => {
    const { page, nav, see } = h;
    await nav('Marketing');
    await page.getByRole('button', { name: 'New email' }).click();
    await page.getByLabel('Name (only you see this)').fill('Designed');
    await page.getByLabel('Subject', { exact: true }).fill('Our spring range');
    await page.getByLabel('Block 1 text').fill('Hi {{firstName | there}}, tulips are in.');
    await page.getByRole('button', { name: '+ Button' }).click();
    await page.getByLabel('Block 2 button label').fill('Book a bouquet');
    await page.getByLabel('Block 2 button link').fill('https://bloom.example/book');
    await page.getByRole('button', { name: '+ Heading' }).click();
    await page.getByLabel('Block 3 heading').fill('Spring is here');
    await page.getByRole('button', { name: 'Move block 3 up' }).click();
    await page.getByRole('button', { name: 'Move block 2 up' }).click();
    expect(await page.getByLabel('Block 1 heading').inputValue()).toBe('Spring is here');
    await page.getByLabel('Insert a personal field').selectOption('lastName');
    expect(await page.getByLabel('Block 1 heading').inputValue()).toBe(
      'Spring is here{{lastName}}',
    );
    await page.getByLabel('Block 1 heading').fill('Spring is here');
    await page.getByRole('button', { name: '+ Divider' }).click();
    await page.getByLabel('Edit as plain text').check();
    expect(await page.getByLabel('Message text').inputValue()).toBe(
      '## Spring is here\n\nHi {{firstName | there}}, tulips are in.\n\n>> [Book a bouquet](https://bloom.example/book)\n\n---',
    );
    await page.getByLabel('Edit as plain text').uncheck();
    await page.getByRole('button', { name: 'Remove block 4' }).click();
    const preview = page.locator('iframe[title="Email preview"]');
    await expect.poll(async () => preview.getAttribute('srcdoc')).toContain('Book a bouquet</a>');
    await page.getByRole('button', { name: 'Save email' }).click();
    await page.locator('h1').filter({ hasText: 'Designed' }).waitFor();
    await see('Subject: Our spring range');
    await h.shot('email-designer');
  });

  it('emails: drag blocks in, pick colours and a ready design, add a picture', async () => {
    const { page, nav } = h;
    await nav('Marketing');
    await page.getByRole('button', { name: 'New email' }).click();
    await page.getByLabel('Name (only you see this)').fill('Canva style');
    await page.getByLabel('Subject', { exact: true }).fill('Fresh tulips');
    await page.getByLabel('Block 1 text').fill('Hello');
    // Drag a heading from the tiles onto the first block: it goes in above it.
    await page
      .getByRole('button', { name: '+ Heading' })
      .dragTo(page.locator('ol.blocks .block').first());
    await page.getByLabel('Block 1 heading').fill('Tulip week');
    await page.getByRole('button', { name: 'Line up center' }).click();
    await page.getByRole('button', { name: 'Text colour: #ff375f' }).click();
    // A 1x1 picture, so the test needs no network.
    await page.route('https://bloom.example/**', (r) =>
      r.fulfill({
        contentType: 'image/gif',
        body: Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAA=', 'base64'),
      }),
    );
    await page.getByRole('button', { name: '+ Picture' }).click();
    await page.getByLabel('Block 3 picture link').fill('https://bloom.example/tulips.png');
    await page.getByLabel('Block 3 picture description').fill('Red tulips');
    await page.getByRole('button', { name: 'Page colour: #f5f5f7' }).click();
    await page.getByLabel('Font').selectOption('serif');
    await page.getByLabel('Edit as plain text').check();
    expect(await page.getByLabel('Message text').inputValue()).toBe(
      '%% bg=#f5f5f7 font=serif\n\n% align=center color=#ff375f\n## Tulip week\n\nHello\n\n![Red tulips](https://bloom.example/tulips.png)',
    );
    await page.getByLabel('Edit as plain text').uncheck();
    const preview = page.locator('iframe[title="Email preview"]');
    await expect
      .poll(async () => preview.getAttribute('srcdoc'))
      .toContain('<img src="https://bloom.example/tulips.png" alt="Red tulips"');
    expect(await preview.getAttribute('srcdoc')).toContain('color:#ff375f');
    await h.shot('email-designer-editing');
    // A ready design asks before it replaces what is there.
    await page.getByLabel('Start from a design').selectOption('Special offer');
    await page.getByRole('button', { name: 'Keep mine' }).click();
    expect(await page.getByLabel('Block 1 heading').inputValue()).toBe('Tulip week');
    await page.getByLabel('Start from a design').selectOption('Special offer');
    await page.getByRole('button', { name: 'Replace' }).click();
    expect(await page.getByLabel('Block 1 heading').inputValue()).toBe('20% off this week');
    await page.getByRole('button', { name: 'Save email' }).click();
    await page.locator('h1').filter({ hasText: 'Canva style' }).waitFor();
    await h.shot('email-designer-canva');
  });

  it('emails: upload a picture, product, columns, social, countdown, undo, brand, previews', async () => {
    const { page, nav } = h;
    await nav('Marketing');
    await page.getByRole('button', { name: 'New email' }).click();
    await page.getByLabel('Name (only you see this)').fill('Best designer');
    await page.getByLabel('Subject', { exact: true }).fill('Tulip box');
    // Bold and a link from buttons, a field with a fallback: no typing of code.
    await page.getByLabel('Block 1 text').fill('Hi tulips');
    await page.getByLabel('Block 1 text').selectText();
    await page.getByRole('button', { name: 'Bold' }).click();
    expect(await page.getByLabel('Block 1 text').inputValue()).toBe('**Hi tulips**');
    await page.getByRole('button', { name: 'Link', exact: true }).click();
    await page.getByLabel('Link goes to').fill('https://bloom.example/shop');
    await page.getByRole('button', { name: 'Add link' }).click();
    expect(await page.getByLabel('Block 1 text').inputValue()).toBe(
      '**Hi tulips** [link words](https://bloom.example/shop)',
    );
    await page.getByLabel('If the field is empty, show').fill('friend');
    await page.getByLabel('Insert a personal field').selectOption('firstName');
    expect(await page.getByLabel('Block 1 text').inputValue()).toContain('{{firstName | friend}}');
    // A picture from this computer goes into SAM and shows straight away.
    await page.getByRole('button', { name: '+ Product' }).click();
    await page.getByLabel('Block 2 product picture upload').setInputFiles({
      name: 'tulip.gif',
      mimeType: 'image/gif',
      buffer: Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAA=', 'base64'),
    });
    await page.locator('ol.blocks img.block-image').first().waitFor();
    await page.getByLabel('Block 2 product title').fill('Tulip box');
    await page.getByLabel('Block 2 product price').fill('£20');
    await page.getByLabel('Block 2 product button link').fill('https://bloom.example/box');
    await page.getByRole('button', { name: '+ Columns' }).click();
    await page.getByRole('button', { name: '3 columns' }).click();
    await page.getByLabel('Block 3 column 3 title').fill('Roses');
    await page.getByRole('button', { name: '+ Social links' }).click();
    await page.getByLabel('Block 4 social 1 link').fill('https://ig.example/bloom');
    await page.getByRole('button', { name: 'Remove social 2' }).click();
    await page.getByRole('button', { name: '+ Countdown' }).click();
    await page.getByLabel('Block 5 countdown date').fill('2099-01-01');
    // The video still comes from YouTube; answered here so the test needs no network.
    await page.route('https://img.youtube.com/**', (r) =>
      r.fulfill({
        contentType: 'image/gif',
        body: Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAA=', 'base64'),
      }),
    );
    await page.getByRole('button', { name: '+ Video' }).click();
    await page.getByLabel('Block 6 video link').fill('https://youtu.be/abcdefghijk');
    await page.getByRole('button', { name: '+ Space' }).click();
    await page.getByRole('button', { name: 'Copy block 4' }).click();
    expect(await page.getByLabel('Block 5 social 1 link').inputValue()).toBe(
      'https://ig.example/bloom',
    );
    // Undo takes the copy away again; redo brings it back.
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect.poll(async () => page.getByLabel('Block 5 social 1 link').count()).toBe(0);
    await page.getByRole('button', { name: 'Redo' }).click();
    await expect.poll(async () => page.getByLabel('Block 5 social 1 link').count()).toBe(1);
    await page.getByRole('button', { name: 'Remove block 5' }).click();
    const preview = page.locator('iframe[title="Email preview"]');
    await expect.poll(async () => preview.getAttribute('srcdoc')).toContain('days to go');
    const doc = (await preview.getAttribute('srcdoc')) ?? '';
    expect(doc).toContain('src="data:image/gif;base64,');
    expect(doc).toContain('<strong>£20</strong>');
    expect(doc).toContain('<h3>Roses</h3>');
    expect(doc).toContain('img.youtube.com/vi/abcdefghijk');
    await page.getByRole('button', { name: 'Phone' }).click();
    expect(await preview.getAttribute('class')).toContain('phone');
    await page.getByRole('checkbox', { name: 'Dark mode' }).check();
    await expect.poll(async () => preview.getAttribute('srcdoc')).toContain('invert(1)');
    await h.shot('email-designer-blocks');
    // The brand: save these colours, then a new email starts with them.
    await page.getByRole('button', { name: 'Page colour: #f5f5f7' }).click();
    await page.getByLabel('Font').selectOption('elegant');
    await page.getByRole('button', { name: 'Save as my brand' }).click();
    await page.getByText('Saved as your brand').waitFor();
    await page.getByRole('button', { name: 'Send a test' }).click();
    await page
      .getByRole('status')
      .filter({ hasText: /Test sent|mailbox|business details/ })
      .waitFor();
    await page.getByRole('button', { name: 'Save email' }).click();
    await page.locator('h1').filter({ hasText: 'Best designer' }).waitFor();
    await nav('Marketing');
    await page.getByRole('button', { name: 'New email' }).click();
    await expect.poll(async () => page.getByLabel('Font').inputValue()).toBe('elegant');
    // Saved emails are designs to start from too.
    await page.getByLabel('Start from a design').selectOption('Saved: Best designer');
    await page.getByRole('button', { name: 'Replace' }).click();
    expect(await page.getByLabel('Block 2 product title').inputValue()).toBe('Tulip box');
  });

  it('emails: send to a list through an automation', async () => {
    const { page, go, see } = h;
    await go('lists', 'Lists');
    await page.getByRole('button', { name: 'New list' }).click();
    await page.getByLabel('List name').fill('Customers');
    await page.getByLabel('Value 1').selectOption('customer');
    await page.getByRole('button', { name: 'Save list' }).click();
    await page.locator('h1').filter({ hasText: 'Customers' }).waitFor();
    await go('emails', 'Marketing');
    await page.getByRole('link', { name: 'Spring offer' }).click();
    await page.getByLabel('Email results').waitFor();
    await see('Who it went to');
    await page.getByRole('cell', { name: 'Ann Lee' }).waitFor();
    await page.getByLabel('List', { exact: true }).selectOption({ label: 'Customers (1)' });
    await page.getByRole('button', { name: 'Send to list' }).click();
    await see(/Sending to 1 person/);
    await go('automations', 'Automations');
    await see(/Email "Spring offer" to Customers/);
  });

  it('forms: build one with questions, get the code', async () => {
    const { page, go, see } = h;
    await go('forms', 'Forms');
    await page.getByRole('button', { name: 'New form' }).click();
    await page.getByLabel('Form name').fill('Wedding enquiry');
    await page.getByRole('button', { name: 'Add a question' }).click();
    await page.getByLabel('Question 3', { exact: true }).fill('Wedding date');
    await page.getByLabel('Answer type 3', { exact: true }).selectOption('date');
    await page.getByRole('button', { name: 'Add a question' }).click();
    await page.getByLabel('Question 4', { exact: true }).fill('Style');
    await page.getByLabel('Answer type 4', { exact: true }).selectOption('select');
    await page.getByLabel('Choices 4', { exact: true }).fill('Classic, Wild');
    await page.getByRole('button', { name: 'Save form' }).click();
    await page.locator('h1').filter({ hasText: 'Wedding enquiry' }).waitFor();
    await see('https://bloom.example/f/wedding-enquiry');
    await see('Wedding date');
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.getByLabel('Thank-you message').fill('Thanks, we will call you!');
    await page.getByRole('button', { name: 'Save form' }).click();
    await see('Thanks, we will call you!');
    await h.shot('form');
  });

  it('landing pages: build with blocks, preview, publish', async () => {
    const { page, go, see } = h;
    await go('pages', 'Landing pages');
    await page.getByRole('button', { name: 'New page' }).click();
    await page.getByLabel('Page title').fill('Wedding flowers');
    await page.getByLabel('Heading 1', { exact: true }).fill('Flowers for your big day');
    await page.getByLabel('Text 2', { exact: true }).fill('Tell us about your wedding.');
    await page.getByLabel('Block to add').selectOption('form');
    await page.getByRole('button', { name: 'Add block' }).click();
    await page.getByLabel('Form 3', { exact: true }).selectOption({ label: 'Wedding enquiry' });
    await page.getByRole('button', { name: 'Move up 3' }).click();
    await page.getByRole('button', { name: 'Save page' }).click();
    await page.locator('h1').filter({ hasText: 'Wedding flowers' }).waitFor();
    await see('0 visits');
    await page.getByRole('button', { name: 'Publish' }).click();
    await see(/goes on the internet once the website relay is connected/);
    await page.getByRole('button', { name: 'Unpublish' }).waitFor();
    await go('pages', 'Landing pages');
    await see('live');
    await h.shot('pages');
  });

  it('marketing: a campaign with its cost, an email send in it, and its results', async () => {
    const { page, go, see } = h;
    await go('campaigns', 'Campaigns');
    await page.getByRole('button', { name: 'New campaign' }).click();
    await page.getByLabel('Campaign name').fill('June weddings');
    await page.getByLabel('What it cost').fill('150');
    await page.getByLabel('Starts').fill('2027-06-01');
    await page.getByRole('button', { name: 'Create campaign' }).click();
    await page.locator('h1').filter({ hasText: 'June weddings' }).waitFor();
    await see('june-weddings');
    await see('-100%');
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.getByLabel('Notes').fill('Posters in the bridal shop');
    await page.getByRole('button', { name: 'Save campaign' }).click();
    await see('Posters in the bridal shop');
    const flow = page.getByLabel('Automation to add');
    const name = await flow.locator('option').nth(1).textContent();
    await flow.selectOption({ label: name ?? '' });
    await page.getByRole('button', { name: 'Add to campaign' }).click();
    await page.getByRole('button', { name: `Take out: ${name ?? ''}` }).waitFor();
    await h.shot('campaign');
    await page.getByRole('button', { name: `Take out: ${name ?? ''}` }).click();
    await see('None yet.');
    await go('campaigns', 'Campaigns');
    await see('2027-06-01');
  });

  it('marketing: SEO check on a page, and a tracking link for it', async () => {
    const { page, go, see } = h;
    await go('pages', 'Landing pages');
    await page.getByRole('link', { name: 'Wedding flowers' }).click();
    await see(/SEO check: \d+ out of 100/);
    await see('Add a description (50 to 160 characters)');
    await page.getByRole('link', { name: 'Tracking links' }).first().click();
    await page.getByLabel('Page address').fill('https://bloom.example/p/wedding-flowers');
    await page.getByLabel('Source (where it goes, e.g. facebook)').fill('Instagram');
    await page.getByLabel('Campaign (e.g. spring-sale)').fill('June weddings');
    await page.getByRole('button', { name: 'Make link' }).click();
    expect(await page.getByLabel('Link to share').inputValue()).toBe(
      'https://bloom.example/p/wedding-flowers?utm_source=instagram&utm_medium=social&utm_campaign=june-weddings',
    );
    await see('june-weddings · instagram');
    await h.shot('tracking-links');
    await page.getByRole('button', { name: 'Remove link: june-weddings · instagram' }).click();
    await see('No tracking links yet.');
  });

  it('surveys: results and asking someone', async () => {
    const { page, go, see } = h;
    await go('surveys', 'Surveys');
    await see('Customer satisfaction (CSAT)');
    await page.getByLabel('Find person').fill('Bob');
    await page
      .getByLabel('Person', { exact: true })
      .selectOption({ label: 'Bob Ray <bob@bloom.example>' });
    await page.getByLabel('Question').selectOption('nps');
    await page.getByRole('button', { name: 'Send survey' }).click();
    await see(/Survey sent\.|Not sent/);
  });

  it('a contact page lists the emails sent', async () => {
    const { page, go, see } = h;
    await go('contacts', 'Contacts');
    await page.getByRole('link', { name: 'Ann Lee' }).click();
    await see('Emails and texts');
    // Ann withdrew email permission earlier, so SAM did not send.
    await see("the contact hasn't agreed to email marketing");
    await page.getByRole('button', { name: 'Mark email subscribed' }).click();
    await see(/Subscribed \(consent\)/);
    await page.getByLabel('Email to send').selectOption({ label: 'Spring offer' });
    await page.getByRole('button', { name: 'Send email' }).click();
    await page.getByText('sent', { exact: true }).first().waitFor();
    await h.shot('contact-emails');
  });
});

describe('service area', () => {
  it('website chat: answer a visitor and make a ticket', async () => {
    const { page, go, see } = h;
    receiveChatMessage(h.app.ctx, {
      chat: 'chat_visitor_000001',
      text: 'Do you deliver on Sundays?',
      email: 'vic@visitor.example',
      name: 'Vic',
      page: '/shop',
      key: 'k1',
    });
    await go('chats', 'Website chat');
    await see('1 new');
    await page.getByRole('link', { name: 'Vic' }).click();
    await see('Do you deliver on Sundays?');
    await page.getByLabel('Reply').fill('Yes, until noon!');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await see('Yes, until noon!');
    await h.shot('chat');
    await page.getByRole('button', { name: 'Make a ticket' }).click();
    await page
      .locator('h1')
      .filter({ hasText: /Sundays/ })
      .waitFor();
  });

  it('snippets: save one, then drop it into a chat reply and a ticket answer', async () => {
    const { page, go, see } = h;
    await go('snippets', 'Snippets');
    await page.getByRole('button', { name: 'New snippet' }).click();
    await page.getByLabel('Short name (e.g. opening-hours)').fill('hours');
    await page
      .getByLabel('Text ({{firstName}} works here)')
      .fill('Hi {{firstName|there}}, we open 9 to 5.');
    await page.getByRole('button', { name: 'Save snippet' }).click();
    await page.getByRole('cell', { name: 'hours', exact: true }).waitFor();
    await go('chats', 'Website chat');
    await page.getByRole('link', { name: 'Vic' }).click();
    await page.getByLabel('Add a snippet').selectOption({ label: 'hours' });
    await expect
      .poll(() => page.getByLabel('Reply').inputValue())
      .toMatch(/^Hi (Vic|there), we open 9 to 5\.$/);
    await go('tickets', 'Support');
    await page
      .getByRole('link', { name: /Sundays/ })
      .first()
      .click();
    await page.getByLabel('Answer', { exact: true }).fill('Thanks for asking.');
    await page.getByLabel('Add a snippet').selectOption({ label: 'hours' });
    await expect
      .poll(() => page.getByLabel('Answer', { exact: true }).inputValue())
      .toMatch(/^Thanks for asking\.\n\nHi (Vic|there), we open 9 to 5\.$/);
    await h.shot('snippets');
    await see('Send answer');
  });

  it('help centre: write, search, publish', async () => {
    const { page, go, see } = h;
    await go('help', 'Help centre');
    await page.getByRole('button', { name: 'New article' }).click();
    await page.getByLabel('Question or title').fill('Do you deliver on Sundays?');
    await page.getByLabel('Category').fill('Delivery');
    await page.locator('textarea').first().fill('Yes, Sunday deliveries run until noon.');
    await page.getByRole('button', { name: 'Save article' }).click();
    await page.locator('h1').filter({ hasText: 'Do you deliver on Sundays?' }).waitFor();
    await page.getByRole('button', { name: 'Publish' }).click();
    await see(/goes online once the website relay is connected/);
    await go('help', 'Help centre');
    await page.getByLabel('Search articles').fill('noon');
    await see('published');
  });

  it('website chat: turn on instant answers, and a visitor gets the matching article', async () => {
    const { page, go, see } = h;
    await go('chats', 'Website chat');
    await page.getByLabel('Answer visitors straight away').check();
    await page
      .getByLabel('When nothing matches, say (first message only)')
      .fill('We reply within the hour.');
    await page.getByRole('button', { name: 'Save instant answers' }).click();
    await see('Saved.');
    await h.shot('instant-answers');
    answerVisitor(
      h.app.ctx,
      receiveChatMessage(h.app.ctx, {
        chat: 'chat_visitor_000002',
        text: 'Hello, is Sunday delivery possible before noon?',
        name: 'Wes',
        key: 'k2',
      }),
    );
    await go('help', 'Help centre');
    await go('chats', 'Website chat');
    await page.getByRole('link', { name: 'Wes' }).click();
    await see(/These might help/);
    await see(/Do you deliver on Sundays\?/);
  });

  it('bookings: a page with hours, book a free time, cancel it', async () => {
    const { page, go, see } = h;
    await go('bookings', 'Bookings');
    await page.getByRole('button', { name: 'New booking page' }).click();
    await page.getByLabel('Name of the meeting').fill('Wedding consultation');
    await page.getByLabel('Length (minutes)').fill('45');
    await page.getByLabel('Earliest booking, minutes from now').fill('0');
    for (const d of ['Sat', 'Sun']) await page.getByLabel(d, { exact: true }).click();
    await page.getByRole('button', { name: 'Save booking page' }).click();
    await page.locator('h1').filter({ hasText: 'Wedding consultation' }).waitFor();
    await page.locator('.slots button').first().click();
    await page.getByLabel('Customer name').fill('Ann Lee');
    await page.getByLabel('Customer email').fill('ann@bloom.example');
    await page.getByRole('button', { name: /^Book / }).click();
    await see(/The invitation email goes out shortly/);
    await h.shot('booking');
    await go('bookings', 'Bookings');
    await see(/Wedding consultation with/);
    await page.getByRole('button', { name: 'Cancel' }).first().click();
    await see('No bookings coming up.');
    await page.getByLabel('Calendar links').fill('https://calendar.example/basic.ics');
    await page.getByRole('button', { name: 'Save calendars' }).click();
    await see('Your calendars');
  });

  it('response targets: change and save', async () => {
    const { page, go, see } = h;
    await go('targets', 'Response targets');
    await see('Nothing is late.');
    await page.getByLabel('low: first reply within (hours)').fill('36');
    await page.getByRole('button', { name: 'Save targets' }).click();
    await see('Saved.');
  });

  it('customer portal link from a contact page', async () => {
    const { page, go, see } = h;
    await go('contacts', 'Contacts');
    await page.getByRole('link', { name: 'Ann Lee' }).click();
    await see('Customer portal');
    await page.getByRole('button', { name: 'Make a link' }).click();
    await see(/it works once the website relay is connected/);
    await page.getByRole('button', { name: 'Stop this link' }).click();
    await page
      .getByText(/it works once the website relay is connected/)
      .waitFor({ state: 'hidden' });
  });
});

describe('money area', () => {
  const pickAnn = async () => {
    await h.page.getByLabel('Find customer').fill('Ann');
    await h.page
      .getByLabel('Customer', { exact: true })
      .selectOption({ label: 'Ann Lee <ann@bloom.example>' });
  };

  it('products: add, change the price, retire and bring back', async () => {
    const { page, go, see } = h;
    await go('products', 'Products');
    await page.getByRole('button', { name: 'New product' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Bouquet');
    await page.getByLabel('Code (SKU)').fill('BQ-1');
    await page.getByLabel('Price', { exact: true }).fill('45');
    await page.getByLabel('Tax %').fill('20');
    await page.getByRole('button', { name: 'Save product' }).click();
    await page.getByRole('cell', { name: 'BQ-1' }).waitFor();
    await page.getByRole('button', { name: 'Edit Bouquet' }).click();
    await page.getByLabel('Price', { exact: true }).fill('50');
    await page.getByRole('button', { name: 'Save product' }).click();
    await see(/50\.00/);
    await page.getByRole('button', { name: 'Retire' }).click();
    await page.getByRole('cell', { name: 'BQ-1' }).waitFor({ state: 'hidden' });
    await page.getByLabel('Show retired').check();
    await page.getByRole('button', { name: 'Bring back' }).click();
    await page.getByRole('button', { name: 'Retire' }).waitFor();
    await h.shot('products');
  });

  it('quotes: write from a product, send, accept, make the invoice', async () => {
    const { page, go, see } = h;
    await go('quotes', 'Quotes');
    await page.getByRole('button', { name: 'New quote' }).click();
    await pickAnn();
    await page.getByLabel('Title').fill('Wedding flowers');
    await page.getByLabel('Line 1 product').selectOption({ label: 'Bouquet' });
    await page.getByLabel('Line 1 quantity').fill('2');
    await page.getByRole('button', { name: 'Add line' }).click();
    await page.getByLabel('Line 2 item').fill('Delivery');
    await page.getByLabel('Line 2 price').fill('10');
    await page.getByRole('button', { name: 'Save quote' }).click();
    await page
      .locator('h1')
      .filter({ hasText: /^Q-\d+ Wedding flowers/ })
      .waitFor();
    await see('Delivery');
    await see(/130\.00/);
    await page.getByRole('button', { name: 'Send by email' }).click();
    await see('Sent to the customer, with a link to accept it.');
    await see("Customer's accept link");
    await page.getByRole('button', { name: 'Mark accepted' }).click();
    await see('Marked accepted.');
    await h.shot('quote');
    await page.getByRole('button', { name: 'Make invoice' }).click();
    await page
      .locator('h1')
      .filter({ hasText: /^INV-\d+$/ })
      .waitFor();
    await see('From quote');
  });

  it('invoices: issue, send, remind, card link needs Stripe, record payment', async () => {
    const { page, see } = h;
    await page.getByRole('button', { name: 'Issue' }).click();
    await see(/^Issued/);
    await page.getByRole('button', { name: 'Send by email' }).click();
    await see('Sent to the customer.');
    await page.getByRole('button', { name: 'Send reminder' }).click();
    await see('Reminder sent.');
    await page.getByRole('button', { name: 'Card payment link' }).click();
    await see(/Connect Stripe/);
    await page.getByRole('button', { name: 'Record payment' }).click();
    await page.getByRole('button', { name: 'Save payment' }).click();
    await see(/by bank transfer on/);
    await page.locator('.badge').filter({ hasText: 'paid' }).first().waitFor();
    await h.shot('invoice');
  });

  it('invoices: a typed-in draft can be changed and deleted', async () => {
    const { page, go, see } = h;
    await go('money', 'Money');
    await page.getByRole('button', { name: 'New invoice' }).click();
    await pickAnn();
    await page.getByLabel('Line 1 item').fill('Vase');
    await page.getByLabel('Line 1 price').fill('12');
    await page.getByRole('button', { name: 'Save invoice' }).click();
    await page
      .locator('h1')
      .filter({ hasText: /^INV-\d+$/ })
      .waitFor();
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.getByLabel('Line 1 quantity').fill('3');
    await page.getByRole('button', { name: 'Save invoice' }).click();
    await see(/36\.00/);
    await page.getByRole('button', { name: 'Delete' }).click();
    await page
      .locator('h1')
      .filter({ hasText: /^Money$/ })
      .waitFor();
    await page.getByLabel('Invoices to show').selectOption('paid');
    await page.getByRole('link', { name: /^INV-/ }).first().waitFor();
  });

  it('repeat invoices: start, pause, resume, stop', async () => {
    const { page, go, see } = h;
    await go('repeat', 'Repeat invoices');
    await page.getByRole('button', { name: 'New repeat invoice' }).click();
    await pickAnn();
    await page.getByLabel('Name', { exact: true }).fill('Office flowers');
    await page.getByLabel('Period').selectOption('week');
    await page.getByLabel('First bill on').fill('2031-01-06');
    await page.getByLabel('Line 1 item').fill('Desk flowers');
    await page.getByLabel('Line 1 price').fill('25');
    await page.getByRole('button', { name: 'Start billing' }).click();
    await see('Office flowers');
    await see(/Repeat income per month/);
    await page.getByRole('button', { name: 'Pause' }).click();
    await page.getByRole('button', { name: 'Resume' }).click();
    await page.getByRole('button', { name: 'Stop' }).click();
    await page.locator('.badge').filter({ hasText: 'cancelled' }).waitFor();
    await h.shot('repeat');
  });
});

describe('texts', () => {
  it('connect Twilio, then text a contact by SMS or WhatsApp from their page', async () => {
    const { page, go, see } = h;
    await go('contacts', 'Contacts');
    await page.getByRole('link', { name: 'Ann Lee' }).click();
    await page.getByLabel('Text message').fill('Hi {{firstName}}, your flowers are ready');
    await page.getByRole('button', { name: 'Send text' }).click();
    await see(/Connect your Twilio account/);
    await go('settings', 'Settings');
    await page.getByRole('button', { name: 'Connect text messages' }).click();
    await page.getByLabel('Twilio Account SID').fill(`AC${'a'.repeat(32)}`);
    await page.getByLabel('Twilio Auth Token').fill('b'.repeat(32));
    await page.getByLabel('Send texts from').fill('+447700900000');
    await page.getByRole('button', { name: 'Connect Twilio' }).click();
    await see(/Texting from \+447700900000/);
    await go('contacts', 'Contacts');
    await page.getByRole('link', { name: 'Ann Lee' }).click();
    await page.getByLabel('Text message').fill('Hi {{firstName}}, your flowers are ready');
    await page.getByLabel('Send by').selectOption('whatsapp');
    await page.getByRole('button', { name: 'Send text' }).click();
    await page
      .locator('li')
      .filter({ hasText: /Text Hi Ann, your flowers are ready\s*sent/ })
      .first()
      .waitFor();
    expect(await page.getByLabel('Text message').inputValue()).toBe('');
    await h.shot('text');
  });
});

describe('admin area', () => {
  it('owners: share out new leads, own a contact, see only mine', async () => {
    const { page, go, see } = h;
    await go('team', 'Team');
    await page.getByLabel('Give leads to Sam').check();
    await page.getByRole('button', { name: 'Save lead sharing' }).click();
    await see('Saved.');
    await go('contacts', 'Contacts');
    await page.getByRole('link', { name: 'Ann Lee' }).click();
    await page.locator('h1').filter({ hasText: 'Ann Lee' }).waitFor();
    await page.getByLabel('Owner', { exact: true }).selectOption({ label: 'Sam (me)' });
    await expect
      .poll(async () => page.getByLabel('Owner', { exact: true }).inputValue())
      .not.toBe('');
    await page.waitForTimeout(300);
    await go('contacts', 'Contacts');
    await page.getByLabel('Owner', { exact: true }).selectOption({ label: 'Mine' });
    await page.getByRole('cell', { name: 'Sam' }).first().waitFor();
    expect(await page.getByRole('link', { name: 'Ann Lee' }).count()).toBe(1);
    await h.shot('owners');
  });

  it('pipelines: make a new one and see it on the deals board', async () => {
    const { page, go, see } = h;
    await go('pipelines', 'Pipelines');
    await page.getByRole('button', { name: 'New pipeline' }).click();
    await page.getByLabel('Pipeline name').fill('Weddings');
    await page.locator('textarea').first().fill('Enquiry\nTasting\nQuote sent');
    await page.getByRole('button', { name: 'Save pipeline' }).click();
    await see('Tasting');
    await go('deals', 'Deals');
    await page.locator('main select').first().selectOption({ label: 'Weddings' });
    await see('Quote sent');
  });

  it('pipelines: say what a deal needs before a stage', async () => {
    const { page, go, see } = h;
    await go('pipelines', 'Pipelines');
    await page.getByRole('button', { name: 'What each stage needs: Weddings' }).click();
    await page.getByLabel('Quote sent needs Amount').check();
    await page.getByLabel('Quote sent needs Close date').check();
    await page.getByRole('button', { name: 'Save what stages need' }).click();
    await see('needs amount, close date');
    await h.shot('stage-needs');
  });

  it('pipelines: a deal left too long in a stage shows as stuck', async () => {
    const { page, go, see } = h;
    await go('pipelines', 'Pipelines');
    await page.getByRole('button', { name: 'What each stage needs: Weddings' }).click();
    await page.getByLabel('Enquiry stuck after days').fill('5');
    await page.getByRole('button', { name: 'Save what stages need' }).click();
    await page.getByLabel('Enquiry stuck after days').waitFor({ state: 'hidden' });
    const ctx = h.app.ctx;
    const pipe = listPipelines(ctx).find((p) => p.name === 'Weddings');
    const deal = createDeal(ctx, { name: 'Old enquiry', pipelineId: pipe?.id ?? '' });
    const old = new Date(Date.now() - 9 * 86_400_000).toISOString();
    ctx.db.prepare('UPDATE deals SET created_at = ? WHERE id = ?').run(old, deal.id);
    ctx.db
      .prepare('UPDATE deal_stage_history SET changed_at = ? WHERE deal_id = ?')
      .run(old, deal.id);
    await go('deals', 'Deals');
    await page.locator('main select').first().selectOption({ label: 'Weddings' });
    await see('stuck 9 days');
  });

  it('lead scoring: starter rules, own rules, recalculate', async () => {
    const { page, go, see } = h;
    await go('scoring', 'Lead scoring');
    const starter = page.getByRole('button', { name: 'Add starter rules' });
    if (await starter.isVisible()) await starter.click();
    await page.getByRole('button', { name: 'Points for what they do' }).click();
    await page.getByLabel('Rule name').fill('Asked for a quote');
    await page.getByLabel('When they').selectOption('form.submitted');
    await page.getByLabel(/^Points/).fill('25');
    await page.getByRole('button', { name: 'Save rule' }).click();
    await page.getByRole('cell', { name: 'Asked for a quote', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Points for who they are' }).click();
    await page.getByLabel('Rule name').fill('Customers');
    await page.getByLabel('Value 1').selectOption('customer');
    await page.getByLabel(/^Points/).fill('15');
    await page.getByRole('button', { name: 'Save rule' }).click();
    await page.getByRole('cell', { name: 'Customers', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Delete Customers' }).click();
    await page.getByRole('cell', { name: 'Customers', exact: true }).waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Recalculate scores' }).click();
    await see('Scores updated.');
    await h.shot('scoring');
  });

  it('API keys: make one, see it once, stop it', async () => {
    const { page, go, see } = h;
    await go('keys', 'API keys');
    await page.getByLabel('Key name').fill('Website');
    await page.getByRole('button', { name: 'Make key' }).click();
    await see("copy it now, it won't be shown again");
    expect(await page.locator('input[readonly]').first().inputValue()).toMatch(/^sam_/);
    await page.getByRole('button', { name: 'Stop Website' }).click();
    await see('stopped');
  });

  it('webhooks: make one with an address and secret, turn it off', async () => {
    const { page, go, see } = h;
    await go('hooks', 'Webhooks');
    await page.getByRole('button', { name: 'New webhook' }).click();
    await page.getByLabel('Webhook name').fill('Shop');
    await page.getByRole('button', { name: 'Make webhook' }).click();
    await see('shop.order_placed');
    expect(await page.getByLabel('Shop address').inputValue()).toMatch(/\/hooks\/\w+$/);
    await page.getByRole('button', { name: 'Turn off Shop' }).click();
    await page.getByRole('button', { name: 'Turn on Shop' }).waitFor();
  });

  it('automations: see who went through and each step', async () => {
    const { page, go, see } = h;
    await go('automations', 'Automations');
    await page.getByRole('link', { name: /Email "Spring offer" to Customers/ }).click();
    await see(/Runs \(1\)/);
    await page.getByRole('button', { name: /^Steps for/ }).click();
    await see(/^send: /);
    await h.shot('runs');
  });

  it('emails: add email topics and put an email in one', async () => {
    const { page, go, see } = h;
    await go('emails', 'Marketing');
    await page.getByLabel('Topic name').fill('Newsletter');
    await page.getByLabel('What it is (optional)').fill('Monthly news');
    await page.getByRole('button', { name: 'Add topic' }).click();
    await see('Monthly news');
    await h.shot('email-topics');
    await page.getByRole('link', { name: 'Spring offer' }).click();
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.getByLabel('Topic (people can turn topics off)').selectOption('newsletter');
    await page.getByRole('button', { name: 'Save email' }).click();
    await page.getByRole('button', { name: 'Edit' }).waitFor();
    await go('emails', 'Marketing');
    await page.getByRole('cell', { name: /marketing\s*Newsletter/ }).waitFor();
  });

  it('calendar: plan a social post with the AI, see it with planned emails, mark it posted', async () => {
    const { page, go, see } = h;
    await go('calendar', 'Marketing');
    await page.getByLabel('Where').selectOption('instagram');
    const at = new Date();
    at.setHours(18, 0, 0, 0);
    const local = new Date(at.getTime() - at.getTimezoneOffset() * 60_000)
      .toISOString()
      .slice(0, 16);
    await page.getByLabel('When').fill(local);
    await page.getByLabel('What the post is about').fill('new tulips');
    await page.getByRole('button', { name: 'Write it for me' }).click();
    await expect.poll(() => page.getByLabel('Post text').inputValue()).toBe('Thanks!');
    await page.getByLabel('Post text').fill('Tulips are in! #flowers');
    await page.getByRole('button', { name: 'Plan post' }).click();
    await see('instagram: Tulips are in! #flowers');
    await h.shot('marketing-calendar');
    await page
      .getByRole('button', { name: 'Mark posted: instagram: Tulips are in! #flowers' })
      .click();
    await page.locator('.calendar-item.post.done').waitFor();
  });

  it('emails: plan a send for later with an A/B test of the subject line', async () => {
    const { page, go, see } = h;
    await go('emails', 'Marketing');
    await page.getByRole('link', { name: 'Spring offer' }).click();
    await page.getByLabel('List', { exact: true }).selectOption({ label: 'Customers (1)' });
    const when = new Date(Date.now() + 2 * 86_400_000);
    const local = new Date(when.getTime() - when.getTimezoneOffset() * 60_000)
      .toISOString()
      .slice(0, 16);
    await page.getByLabel('Send at (leave empty to send now)').fill(local);
    await page.getByLabel('Test another subject line (optional)').fill('Fresh tulips for you');
    await page.getByLabel('Test on % of the list').selectOption('30');
    await see(/the one opened most goes to everyone else/);
    await page.getByLabel('Send the winner after (hours)').fill('6');
    await h.shot('ab-test');
    await page.getByRole('button', { name: 'Send to list' }).click();
    await see(/Planned for .* to 1 person/);
  });

  it('automations: an AI step sorts a new contact, and a later step uses its answer', async () => {
    const { page, nav, see } = h;
    await nav('Automations');
    await page.getByRole('button', { name: 'New automation' }).click();
    await page.getByLabel('Name').fill('Sort new people');
    await page.getByLabel('Starts').selectOption('contact.created');
    await page.getByRole('button', { name: 'AI: sort into a category' }).click();
    await page.getByLabel('text *').fill('{{firstName}} asked about wedding flowers');
    await page.getByLabel('categories * (one per line)').fill('Wedding\nOther');
    const sortId = (await page.locator('aside code').first().textContent()) ?? '';
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Create a task' }).click();
    await page.getByLabel('title *').fill(`Sorted as {{steps.${sortId}.category}}`);
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Create draft' }).click();
    await page.getByRole('button', { name: 'Switch on' }).click();
    await page.getByRole('button', { name: 'Pause' }).waitFor();
    await nav('Contacts');
    await page.getByRole('button', { name: 'New contact' }).click();
    await page.getByLabel('First name').fill('Wren');
    await page.getByRole('button', { name: 'Add contact' }).click();
    await page.getByRole('heading', { name: 'Wren' }).waitFor();
    await page.waitForTimeout(1500);
    await nav('Tasks');
    await see('Sorted as Wedding');
  });

  it('automations: an AI agent step works on a goal and passes its answer on', async () => {
    const { page, nav, see } = h;
    await nav('Automations');
    await page.getByRole('button', { name: 'New automation' }).click();
    await page.getByLabel('Name').fill('Agent follow-up');
    await page.getByLabel('Starts').selectOption('contact.created');
    await page.getByRole('button', { name: 'AI agent: work towards a goal' }).click();
    await page.getByLabel('goal *').fill('Check who {{firstName}} is and suggest a next step.');
    await page.getByRole('checkbox', { name: 'create deal' }).check();
    const agentId = (await page.locator('aside code').first().textContent()) ?? '';
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Create a task' }).click();
    await page.getByLabel('title *').fill(`Agent said: {{steps.${agentId}.answer}}`);
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Create draft' }).click();
    await page.getByRole('button', { name: 'Switch on' }).click();
    await page.getByRole('button', { name: 'Pause' }).waitFor();
    await nav('Contacts');
    await page.getByRole('button', { name: 'New contact' }).click();
    await page.getByLabel('First name').fill('Ivy');
    await page.getByRole('button', { name: 'Add contact' }).click();
    await page.getByRole('heading', { name: 'Ivy' }).waitFor();
    await page.waitForTimeout(1500);
    await nav('Tasks');
    await see('Agent said: Thanks!');
  });

  it('automations: save and run from the canvas, and see each step as it ran', async () => {
    const { page, nav, see } = h;
    await nav('Contacts');
    await page.getByRole('button', { name: 'New contact' }).click();
    await page.getByLabel('First name').fill('Juno');
    await page.getByRole('button', { name: 'Add contact' }).click();
    await page.getByRole('heading', { name: 'Juno' }).waitFor();
    await nav('Automations');
    await page.getByRole('button', { name: 'New automation' }).click();
    await page.getByLabel('Name').fill('Call back');
    await page.getByRole('button', { name: 'Create a task' }).click();
    await page.getByLabel('title *').fill('Ring {{firstName}}');
    await page.getByRole('button', { name: 'Done' }).click();
    await page
      .getByRole('complementary', { name: 'Steps you can add' })
      .getByRole('button', { name: 'Wait', exact: true })
      .click();
    // Run on a new automation saves it first, then asks who to run it for.
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await page.getByRole('button', { name: 'Switch on' }).waitFor();
    await page.getByRole('button', { name: 'Saved' }).waitFor();
    await page.getByLabel('Find a contact').fill('Juno');
    await page.getByRole('button', { name: 'Juno', exact: true }).click();
    await page.getByRole('button', { name: 'Switch on and run' }).click();
    await see('Now waiting at “Wait 1 day”. SAM carries on from there by itself.');
    await page.getByRole('button', { name: 'Pause' }).waitFor();
    expect(await page.locator('.box.ran-ok').count()).toBe(1);
    expect(await page.locator('.box.ran-wait').count()).toBe(1);
    await see(/Runs \(1\)/);
    await h.shot('automation-run');
    // Cmd/Ctrl+S saves a change.
    await page.getByLabel('Name').fill('Call back soon');
    await page.getByRole('button', { name: 'Save changes' }).waitFor();
    expect(await page.locator('.box.ran-ok').count()).toBe(1);
    await page.getByLabel('Name').press('Control+s');
    await page.getByRole('button', { name: 'Saved' }).waitFor();
    await nav('Tasks');
    await see('Ring Juno');
  });

  it('automations: steps fit their panel, panels resize, and the canvas opens in full view', async () => {
    const { page, nav } = h;
    await nav('Automations');
    await page.getByRole('button', { name: 'New automation' }).click();
    const palette = page.getByRole('complementary', { name: 'Steps you can add' });
    const tool = palette.getByRole('button', { name: 'Create a task' });
    // No step button is wider than its panel (the email designer's two-column grid once leaked in).
    const inside = async () => {
      const [p, t] = await Promise.all([palette.boundingBox(), tool.boundingBox()]);
      return p !== null && t !== null && t.x + t.width <= p.x + p.width;
    };
    expect(await inside()).toBe(true);
    const before = (await palette.boundingBox())?.width ?? 0;
    const handle = page.getByRole('separator', { name: 'Resize the steps panel' });
    await handle.press('ArrowRight');
    await handle.press('ArrowRight');
    expect((await palette.boundingBox())?.width ?? 0).toBeGreaterThan(before + 30);
    expect(await inside()).toBe(true);
    await page.getByRole('button', { name: 'Full view' }).click();
    const canvas = await page.locator('.editor .canvas').boundingBox();
    expect(canvas?.height ?? 0).toBeGreaterThan(900 - 40);
    await h.shot('automation-full-view');
    await page.getByRole('button', { name: 'Exit full view' }).press('Escape');
    await page.getByRole('button', { name: 'Full view' }).waitFor();
  });

  it('automations: if/otherwise uses simple boxes, code stays under Edit as code', async () => {
    const { page, nav, see } = h;
    await nav('Automations');
    await page.getByRole('button', { name: 'New automation' }).click();
    await page.getByLabel('Name').fill('Leads only');
    await page.getByRole('button', { name: 'If / otherwise' }).click();
    expect(await page.getByLabel('Field 1').inputValue()).toBe('lifecycleStage');
    expect(await page.getByLabel('Test 1').inputValue()).toBe('eq');
    await page.getByLabel('Value 1').selectOption('customer');
    await page.getByText('Edit as code').click();
    const code = page.getByLabel('Who goes the “yes” way (JSON)');
    expect(JSON.parse(await code.inputValue())).toEqual({
      all: [{ field: 'lifecycleStage', op: 'eq', value: 'customer' }],
    });
    await page.getByRole('button', { name: 'Add a rule' }).click();
    await page.getByLabel('Field 2').selectOption('score');
    await page.getByLabel('Value 2').fill('50');
    await page.getByLabel('Match').selectOption('any');
    expect(JSON.parse(await code.inputValue())).toEqual({
      any: [
        { field: 'lifecycleStage', op: 'eq', value: 'customer' },
        { field: 'score', op: 'gte', value: 50 },
      ],
    });
    await h.shot('if-otherwise-simple');
    // Typing code updates the boxes; code the boxes can't show is kept, not lost.
    await code.fill('{"field":"email","op":"contains","value":"@bloom"}');
    expect(await page.getByLabel('Field 1').inputValue()).toBe('email');
    expect(await page.getByLabel('Value 1').inputValue()).toBe('@bloom');
    await code.fill('{"hasDeal":{"outcome":"won"}}');
    await see('too detailed for the simple boxes');
    await h.shot('if-otherwise-boxes');
  });

  it('automations: choose a path by a value, with an otherwise path', async () => {
    const { page, nav, see } = h;
    await nav('Automations');
    await page.getByRole('button', { name: 'New automation' }).click();
    await page.getByLabel('Name').fill('Route by name');
    await page.getByLabel('Starts').selectOption('contact.created');
    await page.getByRole('button', { name: 'Choose a path' }).click();
    await page.getByLabel('Look at').fill('{{firstName}}');
    await page.getByLabel('Path 1 value').fill('rose');
    // With the step open, a new step joins its first free path.
    await page.getByRole('button', { name: 'Create a task' }).click();
    await page.getByLabel('title *').fill('Flower person {{firstName}}');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByText('Choose a path by {{firstName}}').click();
    await page.getByRole('button', { name: 'Create a task' }).click();
    await page.getByLabel('title *').fill('Someone else {{firstName}}');
    await page.getByRole('button', { name: 'Done' }).click();
    await see('otherwise');
    await h.shot('choose-path');
    // Any action can have an "if it fails" path.
    await page.getByText('Create a task: Someone else {{firstName}}').click();
    await page.getByLabel('If it still fails after 3 tries, go another way').check();
    await see('if it fails');
    await page.getByLabel('If it still fails after 3 tries, go another way').uncheck();
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Create draft' }).click();
    await page.getByRole('button', { name: 'Switch on' }).click();
    await page.getByRole('button', { name: 'Pause' }).waitFor();
    for (const name of ['Rose', 'Tom']) {
      await nav('Contacts');
      await page.getByRole('button', { name: 'New contact' }).click();
      await page.getByLabel('First name').fill(name);
      await page.getByRole('button', { name: 'Add contact' }).click();
      await page.getByRole('heading', { name, exact: true }).waitFor();
    }
    await page.waitForTimeout(1500);
    await nav('Tasks');
    await see('Flower person Rose');
    await see('Someone else Tom');
  });

  it('automations: describe a whole flow, and see what to connect first', async () => {
    const { page, nav, see } = h;
    await nav('Automations');
    await page.getByRole('button', { name: 'New automation' }).click();
    await page
      .getByLabel('Describe the automation')
      .fill('sort website chats; weddings go to Slack, others get a task');
    await page.getByRole('button', { name: 'Draw it for me' }).click();
    await see('Choose a path by {{steps.s1.category}}');
    await see('Slack: post a message');
    await see('Before it can run: Connect Slack in Settings > Connections');
    await h.shot('drawn-flow');
    expect(await page.getByLabel('Name').inputValue()).toBe('Chat triage');
  });

  it('automations: start from a ready-made automation', async () => {
    const { page, nav, see } = h;
    await nav('Automations');
    await page.getByRole('button', { name: 'New automation' }).click();
    await page.getByText(/Or start from a ready-made automation/).click();
    await see('Sort website chats with AI');
    await h.shot('ready-made');
    await page.getByRole('button', { name: 'Use “Chase quotes”' }).click();
    await see('Wait 3 days');
    expect(await page.getByLabel('Name').inputValue()).toBe('Chase quotes');
    await page.getByRole('button', { name: 'Create draft' }).click();
    await page.getByRole('button', { name: 'Switch on' }).waitFor();
  });

  it('contacts: write a call script, then use it on a call with Ann', async () => {
    const { page, go, nav, see } = h;
    await go('scripts', 'Call scripts');
    await page.getByRole('button', { name: 'New script' }).click();
    await page.getByLabel('Script name').fill('Discovery call');
    await page.getByLabel('Question 1', { exact: true }).fill('Best number to call?');
    await page.getByLabel('Save answer 1 to').selectOption({ label: 'Phone' });
    await page.getByRole('button', { name: 'Add question' }).click();
    await page.getByLabel('Question 2', { exact: true }).fill('Style');
    await page.getByLabel('Answer type 2').selectOption({ label: 'Pick one' });
    await page.getByLabel('Choices 2 (with commas)').fill('Classic, Wild');
    await page.getByLabel('Must answer').nth(1).check();
    await page.getByRole('button', { name: 'Save script' }).click();
    await page.getByRole('button', { name: 'Edit Discovery call' }).waitFor();
    await nav('Contacts');
    await page.getByRole('link', { name: 'Ann Lee' }).first().click();
    await page.getByLabel('Script to use').selectOption({ label: 'Discovery call' });
    await page.getByRole('button', { name: 'Save answers' }).click();
    await see('Answer "Style"');
    await page.getByLabel('Best number to call?').fill('07700 900456');
    await page.getByLabel('Style *').selectOption('Wild');
    await page.getByLabel('Follow up in (days, optional)').fill('2');
    await page.getByRole('button', { name: 'Save answers' }).click();
    await see('added the task "Follow up with Ann Lee (Discovery call)"');
    await see('playbook completed');
    await see('07700900456');
    await see('Best number to call?: 07700 900456');
    await h.shot('call-script');
  });

  it('contacts: start someone in a sales sequence, then take them out', async () => {
    const { page, nav, see } = h;
    await nav('Automations');
    await page.getByRole('button', { name: 'New automation' }).click();
    await page.getByText(/Or start from a ready-made automation/).click();
    await page.getByRole('button', { name: 'Use “Sales follow-up sequence”' }).click();
    await page.getByRole('button', { name: 'Create draft' }).click();
    await page.getByRole('button', { name: 'Switch on' }).click();
    await page.getByRole('button', { name: 'Pause' }).waitFor();
    await nav('Contacts');
    await page.getByRole('link', { name: 'Ann Lee' }).first().click();
    await page
      .getByLabel('Automation to start')
      .selectOption({ label: 'Sales follow-up sequence' });
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await see('in it now');
    await h.shot('contact-sequence');
    await page.getByRole('button', { name: 'Take out of Sales follow-up sequence' }).click();
    await see('stopped');
  });

  it('notifications: new ones are counted in the menu, then marked seen', async () => {
    const { page, nav, see } = h;
    recordEvent(h.app.ctx, {
      type: 'team.notified',
      anonymousId: 'note',
      properties: { message: 'The van is booked for Friday' },
    });
    await nav('Tasks');
    await page.locator('nav .count').waitFor();
    await page.getByRole('link', { name: /^Notifications/ }).click();
    await see('The van is booked for Friday');
    await h.shot('notifications');
    await page.locator('nav .count').waitFor({ state: 'hidden' });
  });

  it('automations: run on a schedule for a list, or for the whole list now', async () => {
    const { page, nav, see } = h;
    await nav('Automations');
    await page.getByRole('button', { name: 'New automation' }).click();
    await page.getByLabel('Name').fill('Weekly thank-you');
    await page.getByLabel('Starts').selectOption('schedule');
    await page.getByLabel('How often').selectOption('week');
    await page.getByLabel('Day of the week').selectOption('5');
    await page.getByLabel('Scheduled list').selectOption({ label: 'Customers' });
    await page.getByRole('button', { name: 'Create a task' }).click();
    await page.getByLabel('title *').fill('Thank {{firstName}}');
    await page.getByRole('button', { name: 'Done' }).click();
    await see('Every Friday at 09:00, for a list');
    await page.getByRole('button', { name: 'Create draft' }).click();
    await page.getByRole('button', { name: 'Switch on' }).click();
    await page.getByRole('button', { name: 'Pause' }).waitFor();
    await see(/Next scheduled run:/);
    await page.getByLabel('List to run for').selectOption({ label: 'Customers (1)' });
    await page.getByRole('button', { name: 'Run for everyone in it now' }).click();
    await see('Started 1 person.');
    await h.shot('schedule');
  });

  it("automations: start a few days before each person's date, every year", async () => {
    const { page, nav, see } = h;
    await nav('Automations');
    await page.getByRole('button', { name: 'New automation' }).click();
    await page.getByLabel('Name').fill('Anniversary flowers');
    await page.getByLabel('Starts').selectOption('date');
    await page.getByLabel('Date field').selectOption({ label: 'Wedding date' });
    await page.getByLabel('Day it starts').selectOption('before');
    await page.getByLabel('How many days').fill('3');
    await page.getByLabel(/Every year/).check();
    await page.getByRole('button', { name: 'Create a task' }).click();
    await page.getByLabel('title *').fill('Offer {{firstName}} anniversary flowers');
    await page.getByRole('button', { name: 'Done' }).click();
    await see("3 days before each person's wedding date at 09:00, every year");
    await page.getByRole('button', { name: 'Create draft' }).click();
    await page.getByRole('button', { name: 'Switch on' }).click();
    await page.getByRole('button', { name: 'Pause' }).waitFor();
    await see(/Next scheduled run:/);
  });

  it('apps: connect Slack for automations, and its step is ready to use', async () => {
    const { page, go, nav, see } = h;
    await go('settings', 'Settings');
    await page.getByRole('button', { name: 'Connect Slack' }).click();
    await see('Incoming WebHooks');
    await page.getByLabel('Slack webhook link').fill('https://evil.example/x');
    await page.getByRole('button', { name: 'Save Slack' }).click();
    await see('hooks.slack.com');
    await page.getByLabel('Slack webhook link').fill('https://hooks.slack.com/services/T/B/X');
    await page.getByRole('button', { name: 'Save Slack' }).click();
    await see('Slack is connected.');
    await page.getByRole('button', { name: 'Send a test to Slack' }).click();
    await see('offline in tests');
    await nav('Automations');
    await page.getByRole('button', { name: 'New automation' }).click();
    await page.getByRole('button', { name: 'Slack: post a message' }).click();
    await page.getByLabel('message *').fill('New lead: {{fullName}}');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.locator('.box').filter({ hasText: 'Slack' }).first().waitFor();
    await h.shot('apps');
  });

  it('automations: steps that start another automation and add a note', async () => {
    const { page, nav } = h;
    await nav('Automations');
    await page.getByRole('button', { name: 'New automation' }).click();
    await page.getByRole('button', { name: 'Take out of other automations' }).click();
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Add a note' }).click();
    await page.getByLabel('text *').fill('Bought on {{trigger.page}}');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Start another automation' }).click();
    await page.getByLabel('automation *').fill('Sales follow-up sequence');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.locator('.box').filter({ hasText: 'Start another automation' }).first().waitFor();
    await h.shot('flow-steps');
  });

  it('contacts: log a call with Ann, and see it counted in reports', async () => {
    const { page, nav, see } = h;
    await nav('Contacts');
    await page.getByRole('link', { name: 'Ann Lee' }).first().click();
    await page.getByLabel('Outcome').selectOption('left voicemail');
    await page.getByLabel('What was said').fill('Will ring back Monday');
    await page.getByRole('button', { name: 'Log it' }).click();
    await see('Logged the call.');
    await see('left voicemail by Sam: Will ring back Monday');
    await page.getByLabel('What happened').selectOption('meeting');
    await page.getByLabel('Minutes').fill('30');
    await page.getByRole('button', { name: 'Log it' }).click();
    await see('Logged the meeting.');
    await nav('Reports');
    await page.getByRole('cell', { name: 'Sam', exact: true }).waitFor();
    await h.shot('activity');
  });

  it('contacts: export everyone, and deals, to a spreadsheet file', async () => {
    const { page, nav } = h;
    await nav('Contacts');
    const [file] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Export' }).click(),
    ]);
    expect(file.suggestedFilename()).toMatch(/^contacts-\d{4}-\d{2}-\d{2}\.csv$/);
    const text = await readFile((await file.path()) ?? '', 'utf8');
    expect(text).toContain('Email,First name,Last name');
    expect(text).toContain('ann@bloom.example');
    await nav('Deals');
    const [deals] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Export' }).click(),
    ]);
    expect(deals.suggestedFilename()).toMatch(/^deals-/);
  });

  it('settings: a weekly summary email to the team, and one sent now', async () => {
    const { page, go, see } = h;
    await go('settings', 'Settings');
    await page.getByLabel('Send it every week').check();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await see('Choose who gets the weekly summary');
    await page.getByLabel('Sam', { exact: true }).check();
    await page.getByLabel('Day').selectOption('Friday');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await see('Saved.');
    await see(/^Next one: /);
    await page.getByRole('button', { name: 'Send one now' }).click();
    await see('Sent.');
    await h.shot('digest');
  });

  it('bookings: a page shared out to the team, each booking with its host', async () => {
    const { page, go, see } = h;
    const ctx = h.app.ctx;
    const sam = findUserByEmail(ctx, 'sam@bloom.example');
    if (sam === null) throw new Error('no owner');
    createUser(
      { ...ctx, actor: actorFor(sam) },
      { email: 'kim@bloom.example', name: 'Kim', role: 'staff', password: 'correct horse battery' },
    );
    await go('bookings', 'Bookings');
    await page.getByRole('link', { name: 'Wedding consultation' }).click();
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.getByLabel('Kim', { exact: true }).check();
    await page.getByRole('button', { name: 'Save booking page' }).click();
    await page.locator('.slots button').first().click();
    await page.getByLabel('Customer name').fill('Bo Diaz');
    await page.getByLabel('Customer email').fill('bo@bloom.example');
    await page.getByRole('button', { name: /^Book / }).click();
    await see(/The invitation email goes out shortly/);
    await go('bookings', 'Bookings');
    await see('· Kim');
  });

  it('contacts: pick a few and change them at once', async () => {
    const { page, nav, see } = h;
    await nav('Contacts');
    await page.getByLabel('Pick Ann Lee').check();
    await see('1 picked');
    await page.getByLabel('Change').selectOption('stage');
    await page.getByLabel('New stage').selectOption('evangelist');
    await page.getByRole('button', { name: 'Apply' }).click();
    await page.getByText('1 picked').waitFor({ state: 'hidden' });
    await page.getByLabel('Stage', { exact: true }).selectOption('evangelist');
    await page.getByRole('link', { name: 'Ann Lee' }).waitFor();
    await page.getByLabel('Pick everyone shown').check();
    await page.getByLabel('Change').selectOption('automation');
    await page.getByLabel('Automation').waitFor();
    await h.shot('bulk');
  });

  it('tasks: a weekly task comes back when it is done', async () => {
    const { page, nav, see } = h;
    await nav('Tasks');
    await page.getByLabel('New task').fill('Water the shop plants');
    await page.getByLabel('Due').fill('2030-01-07');
    await page.getByLabel('Repeats').selectOption('week');
    await page.getByRole('button', { name: 'Add task' }).click();
    await page.locator('.tasks').getByText('every week').waitFor();
    await page.getByLabel('Done: Water the shop plants').click();
    await see(/^due (14 Jan|Jan 14,) 2030$/);
  });

  it('companies: a branch belongs to its group', async () => {
    const { page, go, see } = h;
    await go('companies', 'Companies');
    await page.getByRole('button', { name: 'New company' }).click();
    await page.getByLabel('Company name').fill('Bloom Group');
    await page.getByRole('button', { name: 'Add company' }).click();
    await page.locator('h1').filter({ hasText: 'Bloom Group' }).waitFor();
    await go('companies', 'Companies');
    await page.getByRole('link', { name: 'Bloom Ltd' }).click();
    await page.getByLabel('Part of which company').fill('Bloom Gr');
    await page.getByRole('button', { name: 'Bloom Group' }).click();
    await page.getByRole('link', { name: 'Bloom Group' }).click();
    await see('Branches (1)');
    await page.getByRole('link', { name: 'Bloom Ltd' }).waitFor();
  });

  it('website relay: explains a failure, then saves an existing site', async () => {
    const { page, go, see } = h;
    await go('settings', 'Settings');
    await page.getByLabel('Relay address').fill('https://relay.example');
    await page.getByLabel('Relay admin token').fill('t'.repeat(40));
    await page.getByRole('button', { name: 'Connect website' }).click();
    await see("Couldn't reach the relay at https://relay.example");
    await page.getByLabel('I already have a site ID and pull key').check();
    await page.getByLabel('Site ID', { exact: true }).fill('site_abcdefghijklmnop');
    await page.getByLabel('Pull key', { exact: true }).fill('k'.repeat(32));
    await page.getByRole('button', { name: 'Connect website' }).click();
    await see('Your public address');
    expect(await page.getByLabel('Your public address').inputValue()).toBe(
      'https://relay.example/s/site_abcdefghijklmnop',
    );
  });
});

describe('deals: reasons, people and duplicate companies', () => {
  /** A pipeline with a lost stage. */
  const lostPipeline = () =>
    listPipelines(h.app.ctx).find((p) => p.stages.some((s) => s.outcome === 'lost')) ??
    ensureDefaultPipeline(h.app.ctx);
  /** The deals board showing that pipeline. */
  const board = async (name: string) => {
    await h.go('deals', 'Deals');
    if ((await h.page.getByLabel('Pipeline', { exact: true }).count()) > 0) {
      await h.page.getByLabel('Pipeline', { exact: true }).selectOption({ label: name });
    }
  };

  it('a lost deal asks why, and reports show why deals are lost', async () => {
    const { page, go, see } = h;
    const pipe = lostPipeline();
    createDeal(h.app.ctx, { name: 'Lost cause', pipelineId: pipe.id, amount: 250 });
    await board(pipe.name);
    const lost = pipe.stages.find((s) => s.outcome === 'lost')?.name ?? '';
    await page.getByLabel('Move Lost cause').selectOption({ label: lost });
    await see('Why was “Lost cause” lost?');
    await page.getByLabel('Reason').selectOption('Something else…');
    await page.getByLabel('In your own words').fill('Chose a cheaper florist');
    await page.getByRole('button', { name: 'Mark as lost' }).click();
    await see('Why: Chose a cheaper florist');
    await go('reports', 'Reports');
    await page
      .getByRole('table', { name: 'Why deals are lost' })
      .getByText('Chose a cheaper florist')
      .waitFor();
    await h.shot('lost-reasons');
  });

  it('a deal has several people with roles, shown on their page too', async () => {
    const { page, go, see } = h;
    const ctx = h.app.ctx;
    const pipe = lostPipeline();
    const dee = createContact(ctx, {
      email: 'dee@shop.example',
      firstName: 'Dee',
      lastName: 'Main',
    });
    const cal = createContact(ctx, {
      email: 'cal@shop.example',
      firstName: 'Cal',
      lastName: 'Champ',
    });
    createDeal(ctx, { name: 'Shop fit-out', pipelineId: pipe.id, contactId: dee.id });
    await board(pipe.name);
    await page
      .locator('article')
      .filter({ hasText: 'Shop fit-out' })
      .getByRole('button', { name: 'People' })
      .click();
    await see('People on “Shop fit-out”');
    await see('Main contact');
    await page.getByLabel('Find add a person').fill('cal@shop');
    await page.getByLabel('Add a person', { exact: true }).selectOption({
      label: 'Cal Champ <cal@shop.example>',
    });
    await page.getByLabel('Their role').selectOption({ label: 'Champion (on our side)' });
    await page.getByRole('button', { name: 'Add to deal' }).click();
    await page.getByLabel('Role of Cal Champ').waitFor();
    await h.shot('deal-people');
    await go(`contacts/${cal.id}`, 'Cal Champ');
    await see('Champion (on our side)');
  });

  it('duplicate companies: found and merged', async () => {
    const { page, go, see } = h;
    const ctx = h.app.ctx;
    const keep = createCompany(ctx, { name: 'Petal Shop', domain: 'petal.example' });
    const twin = createCompany(ctx, { name: 'Petal Shop Ltd' });
    const pat = createContact(ctx, { email: 'pat@petal.example', companyId: twin.id });
    await go('duplicates', 'Duplicates');
    await see('Companies that look the same');
    await page.getByRole('button', { name: 'Merge into Petal Shop' }).click();
    await page.getByRole('button', { name: 'Merge into Petal Shop' }).waitFor({ state: 'hidden' });
    expect(getContact(ctx, pat.id).companyId).toBe(keep.id);
  });
});

describe('backups and privacy', () => {
  it('backups: back up now, then restore one (finished by restarting SAM)', async () => {
    const { page, go, see } = h;
    await go('settings', 'Settings');
    await see('SAM backs up all your data once a day');
    await page.getByRole('button', { name: 'Back up now' }).click();
    await see('Made by you');
    await page
      .locator('tr')
      .filter({ hasText: 'Made by you' })
      .getByRole('button', { name: 'Restore', exact: true })
      .click();
    await see(/Restart SAM to finish restoring/);
    await h.shot('backups');
  });

  it('privacy: export everything about a person, then erase them', async () => {
    const { page, go, see } = h;
    const c = createContact(h.app.ctx, { email: 'gone@bloom.example', firstName: 'Gwen' });
    await go(`contacts/${c.id}`, 'Gwen');
    await see('Privacy requests');
    const [file] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Export data' }).click(),
    ]);
    expect(file.suggestedFilename()).toBe(`contact-${c.id}.json`);
    const data = JSON.parse(await readFile((await file.path()) ?? '', 'utf8')) as {
      contact: { email: string };
    };
    expect(data.contact.email).toBe('gone@bloom.example');
    await page.getByLabel(/To erase, type their email/).fill('wrong');
    await page.getByRole('button', { name: 'Erase permanently' }).click();
    await see('To erase this contact, type "gone@bloom.example" exactly to confirm');
    await page.getByLabel(/To erase, type their email/).fill('gone@bloom.example');
    await page.getByRole('button', { name: 'Erase permanently' }).click();
    await page
      .locator('h1')
      .filter({ hasText: /^Contacts$/ })
      .waitFor();
    expect(await page.getByText('gone@bloom.example').count()).toBe(0);
  });
});

describe('deal pages, files and company totals', () => {
  it('a deal has its own page, opened from the board and from search', async () => {
    const { page, go, see } = h;
    const ctx = h.app.ctx;
    const co = createCompany(ctx, { name: 'Oak & Co' });
    const deal = createDeal(ctx, { name: 'Oak counter', amount: 800, companyId: co.id });
    await go('deals', 'Deals');
    await page.getByRole('link', { name: 'Oak counter' }).first().click();
    await page.locator('h1').filter({ hasText: 'Oak counter' }).waitFor();
    await see('Expected close');
    await page.getByRole('link', { name: 'Oak & Co' }).first().waitFor();
    await page.getByLabel('New note').fill('Wants it by spring');
    await page.getByLabel('New note').press('Enter');
    await see('Wants it by spring');
    await page.getByLabel('New task').fill('Measure the shop');
    await page.getByLabel('New task').press('Enter');
    await see('Measure the shop');
    await see('deal created');
    await h.shot('deal-page');

    const box = page.getByRole('combobox', { name: 'Jump to a page' });
    await go('home', /.+/);
    await box.fill('oak counter');
    await page.getByRole('option', { name: /Oak counter/ }).click();
    await page.locator('h1').filter({ hasText: 'Oak counter' }).waitFor();
    expect(await page.evaluate(() => window.location.hash)).toBe(`#/deals/${deal.id}`);
  });

  it('search opens a task with it marked on the tasks page', async () => {
    const { page, go } = h;
    const task = createTask(h.app.ctx, { title: 'Water the window boxes' });
    await go('home', /.+/);
    await page.getByRole('combobox', { name: 'Jump to a page' }).fill('window boxes');
    await page.getByRole('option', { name: /Water the window boxes/ }).click();
    const item = page.locator(`#task-${task.id}`);
    await item.waitFor();
    expect(await item.getAttribute('aria-current')).toBe('true');
  });

  it('settings: change the reasons a deal can be lost', async () => {
    const { page, go, see } = h;
    await go('settings', 'Settings');
    await see('Why deals are lost');
    await page.getByLabel('Reasons').fill('Too dear\nWent quiet');
    await page.getByRole('button', { name: 'Save reasons' }).click();
    await see('Saved.');
    const pipe =
      listPipelines(h.app.ctx).find((p) => p.stages.some((s) => s.outcome === 'lost')) ??
      ensureDefaultPipeline(h.app.ctx);
    const deal = createDeal(h.app.ctx, { name: 'Quiet one', pipelineId: pipe.id });
    await go(`deals/${deal.id}`, 'Quiet one');
    const lost = pipe.stages.find((s) => s.outcome === 'lost')?.id ?? '';
    await page.getByLabel('Change stage').selectOption(lost);
    await page.getByLabel('Reason').selectOption('Went quiet');
    await page.getByRole('button', { name: 'Mark as lost' }).click();
    await see('Went quiet');
  });

  it('files: add one to a deal, download it, then delete it', async () => {
    const { page, go, see } = h;
    const deal = createDeal(h.app.ctx, { name: 'Shop sign' });
    await go(`deals/${deal.id}`, 'Shop sign');
    await see('No files yet.');
    await page.getByLabel('Add a file').setInputFiles({
      name: 'sign plan.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Gold letters'),
    });
    const link = page.getByRole('button', { name: 'sign plan.txt', exact: true });
    await link.waitFor();
    const [file] = await Promise.all([page.waitForEvent('download'), link.click()]);
    expect(file.suggestedFilename()).toBe('sign plan.txt');
    expect(await readFile((await file.path()) ?? '', 'utf8')).toBe('Gold letters');
    await h.shot('deal-files');
    await page.getByRole('button', { name: 'Delete file sign plan.txt' }).click();
    await see('No files yet.');
  });

  it('companies: totals on the list and on the page', async () => {
    const { page, go, see } = h;
    const ctx = h.app.ctx;
    const co = createCompany(ctx, { name: 'Totals Ltd' });
    createContact(ctx, { email: 'tia@totals.example', companyId: co.id });
    createDeal(ctx, { name: 'Totals deal', amount: 1234, currency: 'EUR', companyId: co.id });
    await go('companies', 'Companies');
    await page.locator('tr').filter({ hasText: 'Totals Ltd' }).getByText('€1,234.00').waitFor();
    await go(`companies/${co.id}`, 'Totals Ltd');
    await see('Open deals');
    await see('€1,234.00');
  });
});

describe('tickets: merging and who gets them', () => {
  it('merge a duplicate ticket into another one', async () => {
    const { page, go, see } = h;
    const ctx = h.app.ctx;
    const ida = createContact(ctx, { email: 'ida@mail.example', firstName: 'Ida' });
    const keep = createTicket(ctx, { subject: 'Vase arrived broken', contactId: ida.id });
    const dup = createTicket(ctx, {
      subject: 'Broken vase again',
      body: 'Photo attached',
      contactId: ida.id,
    });
    await go(`tickets/${dup.id}`, /Broken vase again/);
    await page.getByRole('button', { name: 'Merge into…' }).click();
    await page
      .getByLabel('Merge into ticket')
      .selectOption({ label: `#${String(keep.number)} Vase arrived broken` });
    await page.getByRole('button', { name: 'Merge', exact: true }).click();
    await page
      .locator('h1')
      .filter({ hasText: /Vase arrived broken/ })
      .waitFor();
    await see('Photo attached');
    await see(`Ticket #${String(dup.number)} was merged into this one.`);
    expect(getTicket(ctx, dup.id)).toMatchObject({ status: 'closed', mergedInto: keep.id });
  });

  it('equipment: add an item, link a ticket to it, see it on the company', async () => {
    const { page, go, see } = h;
    const ctx = h.app.ctx;
    const co = createCompany(ctx, { name: 'Fern Studio' });
    const ivy = createContact(ctx, {
      email: 'ivy@fern.example',
      firstName: 'Ivy',
      companyId: co.id,
    });
    const ticket = createTicket(ctx, { subject: 'Laptop will not start', contactId: ivy.id });
    await go('equipment', 'Equipment');
    await page.getByRole('button', { name: 'Add equipment' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Ivy laptop');
    await page.getByLabel('Kind').selectOption('laptop');
    await page.getByLabel('Serial number or code').fill('FX-42');
    await page.getByLabel('Company').selectOption({ label: 'Fern Studio' });
    await page.getByLabel('Warranty or licence ends').fill('2030-01-31');
    await page.getByRole('button', { name: 'Save equipment' }).click();
    await page.locator('h1').filter({ hasText: 'Ivy laptop' }).waitFor();
    await see('No tickets about this yet.');
    await go(`tickets/${ticket.id}`, /Laptop will not start/);
    await page.getByLabel('Equipment').selectOption({ label: 'Ivy laptop (FX-42)' });
    await page.getByRole('link', { name: 'See equipment' }).click();
    await page.locator('h1').filter({ hasText: 'Ivy laptop' }).waitFor();
    await page.getByRole('link', { name: /Laptop will not start/ }).waitFor();
    expect(getTicket(ctx, ticket.id).assetId).not.toBeNull();
    await go(`companies/${co.id}`, 'Fern Studio');
    await see('Equipment (1)');
    await h.shot('equipment');
  });

  it('a rule gives new tickets about refunds to one person', async () => {
    const { page, go, see } = h;
    await go('targets', 'Response targets');
    await page.getByRole('button', { name: 'Add a rule' }).click();
    await page.getByLabel('Rule 1 words').fill('refund');
    await page.getByLabel('Sam', { exact: true }).check();
    await page.getByRole('button', { name: 'Save rules' }).click();
    await see('Saved.');
    expect(createTicket(h.app.ctx, { subject: 'Refund for my order' }).assignee).toBe('Sam');
    expect(createTicket(h.app.ctx, { subject: 'Opening hours?' }).assignee).toBeNull();
  });

  it('forms: ask people to confirm their email', async () => {
    const { page, go, see } = h;
    await go('forms', 'Forms');
    await page.getByRole('button', { name: 'New form' }).click();
    await page.getByLabel('Form name').fill('Newsletter');
    await page.getByLabel(/Ask people to confirm their email/).check();
    await page.getByRole('button', { name: 'Save form' }).click();
    await page.locator('h1').filter({ hasText: 'Newsletter' }).waitFor();
    await see(/people confirm by email first/);
  });
});

describe('outgoing webhooks', () => {
  it('add one, send a test, see the delivery log, change it, turn it off, delete it', async () => {
    const { page, go, see } = h;
    await go('settings', 'Settings');
    await page.getByRole('button', { name: 'Add an outgoing webhook' }).click();
    await page.getByLabel('Webhook name').fill('Zapier');
    await page.getByLabel('Address (https://)').fill('https://203.0.113.9/hook');
    await page.getByLabel('Events (comma-separated, * for any)').fill('deal.won, Bad Pattern');
    await page.getByRole('button', { name: 'Save webhook' }).click();
    await see('must look like "deal.won" or "contact.*"');
    await page.getByLabel('Events (comma-separated, * for any)').fill('deal.won, contact.*');
    await page.getByRole('button', { name: 'Save webhook' }).click();
    await see('https://203.0.113.9/hook · deal.won, contact.*');
    expect(await page.getByLabel(/^Secret for Zapier/).inputValue()).toMatch(/^whsec_/);
    await page.getByRole('button', { name: 'Send a test to Zapier' }).click();
    await see("The test didn't arrive: offline in tests");
    const log = page.getByRole('table', { name: 'Deliveries' });
    await log.getByText('webhook.test').waitFor();
    await log.getByText('Failed').waitFor();
    await page.getByRole('button', { name: 'Change Zapier' }).click();
    await page.getByLabel('Events (comma-separated, * for any)').fill('deal.*');
    await page.getByRole('button', { name: 'Save webhook' }).click();
    await see('https://203.0.113.9/hook · deal.*');
    await page.getByRole('button', { name: 'Turn off Zapier' }).click();
    await page.getByRole('button', { name: 'Turn on Zapier' }).waitFor();
    await h.shot('outgoing-webhooks');
    await page.getByRole('button', { name: 'Delete Zapier' }).click();
    await page.getByRole('button', { name: 'Send a test to Zapier' }).waitFor({ state: 'hidden' });
  });
});

describe('two-step sign-in', () => {
  it('set up with an authenticator app, sign in with a code, then turn it off', async () => {
    const { page, go, see, app } = h;
    await go('team', 'Team');
    await page.getByRole('button', { name: 'Set up two-step sign-in' }).click();
    const secret = (await page.getByLabel(/^Key/).inputValue()).replace(/ /g, '');
    expect(await page.getByLabel(/^Setup link/).inputValue()).toMatch(/^otpauth:\/\/totp\//);
    const codeAt = (shift: number) => totpCode(secret, totpStep(app.ctx.now()) + shift);
    await page.getByLabel('2. Type the 6-digit code the app shows').fill(codeAt(0));
    await page.getByRole('button', { name: 'Turn on' }).click();
    await see('Save these recovery codes');
    expect(await page.getByRole('list', { name: 'Recovery codes' }).locator('li').count()).toBe(10);
    await page.getByRole('button', { name: 'I saved them' }).click();
    await see('10 recovery codes left.');

    // Signing in now asks for the code after the password.
    await page.getByRole('button', { name: 'Sign out' }).click();
    await see('Sign in');
    await page.getByLabel('Email').fill('sam@bloom.example');
    await page.getByLabel('Password').fill('correct horse battery');
    await page.getByRole('button', { name: 'Sign in' }).click();
    const codeBox = page.getByLabel(/6-digit code from your authenticator app/);
    await codeBox.waitFor();
    await codeBox.fill('000000');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await see('That code is not right');
    await codeBox.fill(codeAt(1));
    await page.getByRole('button', { name: 'Sign in' }).click();
    await see('Hottest leads');

    await go('team', 'Team');
    await page.getByLabel('Or your password').fill('correct horse battery');
    await page.getByRole('button', { name: 'Turn off two-step sign-in' }).click();
    await page.getByRole('button', { name: 'Set up two-step sign-in' }).waitFor();
  });
});

describe('currencies', () => {
  it('set an exchange rate, sell in another currency, see it in the home currency', async () => {
    const { page, go, see } = h;
    await go('settings', 'Settings');
    const card = page.locator('section.card').filter({ hasText: 'Currencies' }).first();
    await card.getByLabel('Currency', { exact: true }).fill('eur');
    await card.getByLabel(/How many make 1 USD/).fill('0.8');
    await card.getByRole('button', { name: 'Save rate' }).click();
    await see('1 USD = 0.8 EUR');
    // The free rates service can't be reached in tests: the card says so plainly.
    await card.getByRole('button', { name: 'Update rates now' }).click();
    await see('Could not reach the exchange rates service');
    await card.getByLabel('Update rates automatically').check();
    await expect.poll(() => currencySetup(h.app.ctx).autoUpdate).toBe(true);
    await h.shot('currencies');

    const deal = createDeal(h.app.ctx, { name: 'Paris wedding', amount: 2000, currency: 'EUR' });
    await go(`deals/${deal.id}`, 'Paris wedding');
    await see('≈ $2,500.00');
    // "Show amounts in" (top bar): every amount in one currency at today's rate.
    const showIn = page.getByLabel('Show money in');
    await showIn.selectOption('USD');
    await see('$2,500.00');
    await showIn.selectOption('EUR');
    const usd = createDeal(h.app.ctx, { name: 'Boston deli', amount: 100 });
    await go(`deals/${usd.id}`, 'Boston deli');
    await see('€80.00'); // $100 at 0.8
    await h.shot('show-amounts-in');
    await showIn.selectOption('');
    createDeal(h.app.ctx, { name: 'Tokyo shop', amount: 900, currency: 'JPY' });
    await go('reports', 'Reports');
    await see('their currency has no');
  });
});

describe('automation power tools', () => {
  it('a tidy-up step, versions to restore, a catcher for failures and a step-by-step run', async () => {
    const { page, nav, go, see } = h;
    const ctx = h.app.ctx;
    const registry = builtInActions();
    await nav('Automations');
    await page.getByRole('button', { name: 'New automation' }).click();
    await page.getByLabel('Name').fill('Tidy names');
    await page.getByRole('button', { name: 'Tidy up data' }).click();
    await page.getByLabel('field *').fill('firstName');
    await page.getByLabel(/^change/).selectOption('Capitalise Each Word');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Create draft' }).click();
    await see('Version 1');
    await page.getByLabel('Name').fill('Tidy first names');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await see('Version 2');
    await h.shot('versions');
    await page.getByRole('button', { name: 'Restore version 1' }).click();
    await see('Version 3');

    // The automation to start when another one fails.
    const catcher = listWorkflows(ctx).find((w) => w.name === 'Tidy first names');
    if (catcher === undefined) throw new Error('not saved');
    setWorkflowStatus(ctx, registry, catcher.id, 'active');
    await nav('Automations');
    await page
      .getByLabel('Automation to start when one fails')
      .selectOption({ label: 'Tidy first names' });
    await expect.poll(() => getErrorAutomation(ctx)).toBe(catcher.id);

    // A run that fails: "Ivy" is not a number.
    const broken = createWorkflow(ctx, registry, {
      name: 'Add one',
      definition: {
        trigger: { type: 'manual' },
        entry: 'sum',
        nodes: [
          {
            id: 'sum',
            type: 'action',
            action: 'tidy_data',
            params: { field: 'lastName', value: '{{firstName}}', change: 'add', by: '1' },
            next: null,
          },
        ],
      },
    });
    setWorkflowStatus(ctx, registry, broken.id, 'active');
    const ivy = createContact(ctx, { email: 'ivy@mail.example', firstName: 'ivy' });
    const run = enrollContact(ctx, broken.id, ivy.id);
    // Skip the waits between tries.
    await expect
      .poll(
        () => {
          ctx.db
            .prepare("UPDATE enrollments SET wake_at = ? WHERE id = ? AND status = 'active'")
            .run(new Date(0).toISOString(), run.id);
          return getEnrollment(ctx, run.id).status;
        },
        { timeout: 15_000 },
      )
      .toBe('failed');
    await expect.poll(() => getContact(ctx, ivy.id).firstName, { timeout: 15_000 }).toBe('Ivy'); // the catcher ran for Ivy
    await go(`automations/${broken.id}`, 'Add one');
    await page.getByRole('button', { name: /^Steps for/ }).click();
    await see('Error: The value "ivy" is not a number');
    await h.shot('run-steps');
    await page.getByRole('button', { name: 'Try again from here' }).click();
    await page.getByRole('button', { name: 'Try again from here' }).waitFor({ state: 'hidden' });
    await see(/sum: retried/);
  });
});

describe('time and prepaid hours', () => {
  it('log time on a ticket, see the week, add prepaid hours and bill the rest', async () => {
    const { page, go, see } = h;
    const ctx = h.app.ctx;
    const co = createCompany(ctx, { name: 'Hourly Ltd' });
    const t = createTicket(ctx, { subject: 'Server is slow', companyId: co.id });
    await go(`tickets/${t.id}`, /Server is slow/);
    await page.getByLabel('Hours', { exact: true }).fill('1');
    await page.getByLabel('Minutes', { exact: true }).fill('30');
    await page.getByLabel('What you did').fill('Cleared the disk');
    await page.getByRole('button', { name: 'Log time' }).click();
    await see(/1h 30m · Sam · .* · Not billed yet/);
    await go('time', 'Time');
    await page.getByRole('table', { name: 'My week' }).getByText('1h 30m').first().waitFor();
    await page.getByLabel(/^Hourly rate/).fill('80');
    await page.getByRole('button', { name: 'Save rate' }).click();
    await page.getByRole('button', { name: 'Add prepaid hours' }).click();
    await page.getByLabel('Company').selectOption({ label: 'Hourly Ltd' });
    await page.getByLabel('Hours bought').fill('1');
    await page.getByRole('button', { name: 'Add hours' }).click();
    const row = page.locator('tr').filter({ hasText: 'Hourly Ltd' });
    await row.getByText('0m of 1h').waitFor();
    await row.getByText('30m', { exact: true }).waitFor();
    await row.getByRole('button', { name: 'Bill unbilled time' }).click();
    await page.locator('h1').filter({ hasText: /INV-/ }).waitFor();
    await see('$40.00');
  });
});

describe('change history and quote approvals', () => {
  it('a contact page shows who changed which field', async () => {
    const { page, go, see } = h;
    const ctx = h.app.ctx;
    if (findUserByEmail(ctx, 'ben@bloom.example') === null) {
      createUser(ctx, {
        email: 'ben@bloom.example',
        name: 'Ben',
        role: 'staff',
        password: 'correct horse battery',
      });
    }
    const hal = createContact(ctx, { email: 'hal@history.example', firstName: 'Hal' });
    await go(`contacts/${hal.id}`, 'Hal');
    await see('No changes yet.');
    await page.getByLabel('Owner', { exact: true }).first().selectOption({ label: 'Ben' });
    const history = page.getByRole('list', { name: 'Change history' });
    await history.getByText('Owner:').waitFor();
    expect(await history.textContent()).toMatch(/Owner: empty → Ben, by Sam, just now/);
    await h.shot('contact-history');
  });

  it('a quote with a big discount waits for an admin before it can be sent', async () => {
    const { page, go, see } = h;
    const ctx = h.app.ctx;
    await go('settings', 'Settings');
    await see('Quote approvals');
    await page.getByLabel('Needs approval when the discount is over (%)').fill('10');
    await page.getByRole('button', { name: 'Save approval rule' }).click();
    await see('Saved.');
    const ivy = createContact(ctx, { email: 'ivy@approve.example', firstName: 'Ivy' });
    const q = createQuote(ctx, {
      title: 'Garden party',
      contactId: ivy.id,
      lines: [{ name: 'Lanterns', quantity: 4, unitPrice: 25 }],
    });
    await go(`quotes/${q.id}`, /Garden party/);
    await page.getByRole('button', { name: 'Send by email' }).waitFor();
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.getByLabel('Line 1 discount').fill('25');
    await page.getByRole('button', { name: 'Save quote' }).click();
    await see('needs approval');
    await see('because the discount is over 10%');
    expect(await page.getByRole('button', { name: 'Send by email' }).count()).toBe(0);
    await page.getByRole('button', { name: 'Ask for approval' }).click();
    await see('waiting for approval');
    await page.getByLabel('Approval note').fill('Fine for a regular');
    await page.getByRole('button', { name: 'Approve' }).click();
    await see('Approved by Sam: “Fine for a regular”');
    await page.getByRole('button', { name: 'Send by email' }).waitFor();
    await h.shot('quote-approval');
    saveApprovalRule(ctx, { maxDiscountPercent: null, maxTotal: null });
  });
});

describe('the helper never covers the page', () => {
  it('docks beside the page on a wide window, and stays open between screens', async () => {
    const { page, go } = h;
    await page.setViewportSize({ width: 1400, height: 900 });
    await go('contacts', 'Contacts');
    await page.getByRole('button', { name: 'Open SAM helper' }).click();
    const panel = page.getByRole('complementary', { name: 'SAM helper' });
    await panel.waitFor();
    await page.waitForTimeout(400);
    const main = await page.locator('main').boundingBox();
    const side = await panel.boundingBox();
    expect(main).not.toBeNull();
    expect(side).not.toBeNull();
    if (main === null || side === null) return;
    expect(main.x + main.width).toBeLessThanOrEqual(side.x + 1);
    await go('deals', 'Deals');
    await page.getByLabel('Message SAM').waitFor();
    await page.getByRole('button', { name: 'Close SAM helper' }).click();
    await panel.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Open SAM helper' }).waitFor();
  });

  it('floats on a narrow window and closes when you move on', async () => {
    const { page, go } = h;
    await page.setViewportSize({ width: 1000, height: 900 });
    await go('contacts', 'Contacts');
    await page.getByRole('button', { name: 'Open SAM helper' }).click();
    await page.getByLabel('Message SAM').waitFor();
    await go('deals', 'Deals');
    await page.getByRole('complementary', { name: 'SAM helper' }).waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 1400, height: 900 });
  });
});

describe('no problems', () => {
  it('had no errors in the page', () => {
    expect(h.errors).toEqual([]);
  });
});
