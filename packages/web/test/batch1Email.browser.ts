import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  contactEmails,
  createContact,
  createTemplate,
  createWorkflow,
  findContactByEmail,
  getWorkflow,
  saveSettings,
  type OutgoingEmail,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

let h: Harness;
let ann = '';
let offer = '';
const sent: OutgoingEmail[] = [];
const none = () => Promise.reject(Object.assign(new Error('none'), { code: 'ENOTFOUND' }));

beforeAll(async () => {
  h = await startHarness({
    deps: {
      makeSmtp: () => ({
        send: (e: OutgoingEmail) => {
          sent.push(e);
          return Promise.resolve({ providerMessageId: 'p1' });
        },
        verify: () => Promise.resolve(),
        close: () => undefined,
      }),
      dns: {
        resolveTxt: (name) =>
          name === '_dmarc.bloom.example' ? Promise.resolve([['v=DMARC1; p=none']]) : none(),
        resolveMx: (name) =>
          name === 'gone.example' ? none() : Promise.resolve([{ exchange: 'mx', priority: 1 }]),
        resolve4: none,
        resolve6: none,
      },
    },
  });
  const { ctx } = h.app;
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hello@bloom.example',
    postalAddress: '1 Market Street',
  });
  ann = createContact(ctx, { firstName: 'Ann', email: 'ann@work.example' }).id;
  createContact(ctx, { firstName: 'Bo', email: 'bo@gmial.com' });
  createContact(ctx, { firstName: 'Cy', email: 'cy@gone.example' });
  offer = createTemplate(ctx, {
    name: 'Welcome',
    kind: 'transactional',
    subject: 'Welcome',
    body: 'Hello {{firstName}}',
  }).id;
  await h.app.background.connections.saveMailbox(ctx, {
    preset: 'gmail',
    user: 'hello@bloom.example',
    password: 'pw',
  });
}, 120_000);

afterAll(async () => {
  expect(h.errors).toEqual([]);
  await h.close();
});

const file = (name: string) => ({
  name,
  mimeType: 'text/plain',
  buffer: Buffer.from('ten roses'),
});

it('saves your signature and says how your domain looks', async () => {
  const { page, go, see, shot } = h;
  await go('/signin', 'Your sign-in');
  await page.getByLabel(/Shown under emails/).fill('**Sam**\nBloom');
  await page.getByRole('button', { name: 'Save signature' }).click();
  await see('Saved.');
  await shot('email-signature');

  await go('/settings', 'Settings');
  await page.getByRole('button', { name: 'Check my domain' }).click();
  await see('Who may send for you (SPF)');
  await see('It only watches');
  await page.getByLabel('DKIM key name (selector)').fill('k9');
  await page.getByRole('button', { name: 'Check my domain again' }).click();
  await see('There is no key called "k9"');
  const toggle = page.getByLabel('Add new people who email us to contacts');
  await toggle.click();
  await see('Newsletters, automatic emails and your own team are left out.');
  await shot('email-settings');
});

it('keeps several addresses for a person', async () => {
  const { page, go, see, shot } = h;
  await go(`/contacts/${ann}`, 'Ann');
  await page.getByLabel('Another email address').fill('ann@home.example');
  await page.getByLabel('Kind of new address').selectOption('home');
  await page.getByRole('button', { name: 'Add address' }).click();
  await page.getByRole('button', { name: 'Send marketing to ann@home.example' }).click();
  await see('Gets marketing');
  await page.getByRole('button', { name: 'Check ann@home.example' }).click();
  await see('Looks right, and this domain takes email');
  await shot('email-addresses');
  await page.getByRole('button', { name: 'Make ann@home.example the main address' }).click();
  await page.getByRole('button', { name: 'Make ann@work.example the main address' }).waitFor();
  await page.getByRole('button', { name: 'Remove ann@home.example' }).click();
  await page.getByRole('button', { name: 'Remove ann@home.example' }).waitFor({ state: 'hidden' });
  expect(contactEmails(h.app.ctx, ann).map((e) => e.address)).toEqual(['ann@work.example']);
});

it('sends one email with copies and files', async () => {
  const { page, go, see, shot } = h;
  await go(`/emails/${offer}`, 'Welcome');
  await page.getByLabel('Add a file (5 MB together)').setInputFiles(file('menu.txt'));
  await page.getByRole('button', { name: 'Remove file menu.txt' }).waitFor();
  await shot('email-files');

  await go(`/contacts/${ann}`, 'Ann');
  await page.getByLabel('Email to send').selectOption({ label: 'Welcome' });
  await page.getByText('Add copies or files').click();
  await page.getByLabel(/Copy to \(CC\)/).fill('boss@bloom.example');
  await page.getByLabel(/Hidden copy to \(BCC\)/).fill('secret@bloom.example');
  await page.getByLabel(/Attach a new file/).setInputFiles(file('quote.txt'));
  await page.getByLabel(/^Attach quote\.txt/).waitFor();
  await shot('email-copies');
  await page.getByRole('button', { name: 'Send email' }).click();
  await see('Copied to boss@bloom.example · Hidden copy to secret@bloom.example');
  await see('With menu.txt, quote.txt');
  const mine = sent.filter((e) => e.to === 'ann@work.example');
  expect(mine).toHaveLength(2);
  expect(mine[0]?.html).toContain('<strong>Sam</strong>');
  expect(mine[0]?.attachments).toHaveLength(2);
  await shot('email-sent');
});

it('copies a colleague on an automation email', async () => {
  const { app, page, go, see, shot } = h;
  const wf = createWorkflow(app.ctx, app.background.registry, {
    name: 'Hello',
    definition: {
      trigger: { type: 'manual' },
      entry: 's',
      nodes: [
        {
          id: 's',
          type: 'action',
          action: 'send_email',
          params: { templateId: offer },
          next: null,
        },
      ],
    },
  });
  await go(`/automations/${wf.id}`, 'Hello');
  await page.locator('.react-flow__node').filter({ hasText: 'Send email' }).click();
  await page.getByLabel(/^Also send a copy to these email addresses/).fill('boss@bloom.example');
  await shot('email-automation');
  await page.getByRole('button', { name: 'Done' }).click();
  await page.getByRole('button', { name: /^Save/ }).first().click();
  await see('Version 2');
  expect(JSON.stringify(getWorkflow(app.ctx, wf.id))).toContain('"copyTo":["boss@bloom.example"]');
});

it('finds addresses that will not work, and fixes one', async () => {
  const { page, go, see, shot } = h;
  await go('/email-check', 'Email check');
  await page.getByRole('button', { name: 'Check addresses' }).click();
  await see("“gone.example” can't receive email");
  await shot('email-check');
  await page.getByRole('button', { name: 'Use bo@gmail.com' }).click();
  await page.getByRole('button', { name: 'Use bo@gmail.com' }).waitFor({ state: 'hidden' });
  expect(findContactByEmail(h.app.ctx, 'bo@gmail.com')).not.toBeNull();
});
