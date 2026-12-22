import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContact, createDeal, type Listener } from '@sam/core';
import { fakeModel, VISIT } from '../../core/test/batch3Calls.fakes.js';
import { startHarness, type Harness } from './harness.js';

/** Call notes, details that keep up to date, suggested fixes and deals that move (batch 3). */
let h: Harness;
const model = fakeModel();
const languages = [
  { id: 'en_GB', installed: true },
  { id: 'de_DE', installed: false },
];
const heard: string[] = [];
const listener: Listener = {
  status: () => Promise.resolve({ ready: true, problem: null, languages, best: 'en_GB' }),
  write: (_path, language) => {
    heard.push(language);
    return new Promise((r) => setTimeout(r, 300, VISIT));
  },
  install: (id) => {
    for (const l of languages) if (l.id === id) l.installed = true;
    return Promise.resolve();
  },
};

beforeAll(async () => {
  h = await startHarness({ model, deps: { listener } });
}, 120_000);
afterAll(async () => {
  await h.close();
}, 60_000);

const button = (name: string | RegExp) => h.page.getByRole('button', { name });
describe('167, 40, 168 and 172: call notes', () => {
  it('records a visit and brings it to a contact, a note and a task', async () => {
    // A pretend microphone: the computer's own is never touched.
    await h.page.evaluate(() => {
      const w = globalThis as unknown as { MediaRecorder: unknown; navigator: object };
      Object.defineProperty(w.navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop: () => 0 }] }) },
      });
      w.MediaRecorder = class {
        static isTypeSupported = () => true;
        state = 'inactive';
        ondataavailable = (_: object) => undefined;
        onstop = () => undefined;
        start() {
          this.state = 'recording';
        }
        stop() {
          this.state = 'inactive';
          this.ondataavailable({ data: new Blob(['sound']) });
          this.onstop();
        }
      };
      return null;
    });
    await h.nav('Contacts');
    await h.page.getByRole('link', { name: 'Call notes', exact: true }).first().click();
    await h.page.getByRole('heading', { name: 'New notes' }).waitFor();
    // A call needs everyone's yes first; your own words after a visit don't.
    expect(await button('Record').first().getAttribute('disabled')).not.toBeNull();
    await h.page.getByLabel('Everyone in it agreed to be recorded').check();
    expect(await button('Record').first().getAttribute('disabled')).toBeNull();
    await h.page.getByLabel('What was it?').selectOption('visit');
    await h.shot('calls-new');
    await button('Record').first().click();
    await h.see(/Recording 0:0\d/);
    await button('Stop recording').click();
    await h.see('Ready: recording.m4a (1 KB)');
    await button('Save and read').click();
    await h.see('This computer is writing down the recording…');
    await h.see('Priya wants a quote for twenty boxes.');
    expect(heard).toEqual(['en_GB']);
    await h.see('From: “I promised to send the quote by Friday.”');
    await h.shot('calls-note');
    await button('Approve all 3').click();
    await h.see('3 saved.');
    await h.page.getByRole('link', { name: 'Priya Shah' }).click();
    await h.page.locator('h1').filter({ hasText: 'Priya Shah' }).waitFor();
    await h.see('What was said');
    await h.page.getByRole('heading', { name: 'Calls, meetings and visits' }).waitFor();
    await h.see('Send the quote');
    await h.shot('calls-contact');
  });

  it('takes a file or typed text for a meeting, and lets the text be put right', async () => {
    await h.page.getByRole('link', { name: 'Record or write one' }).click();
    await h.see('The contact you came from');
    await h.page.getByLabel('What was it?').selectOption('meeting');
    await h.page.getByLabel('Title (optional)').fill('Kick-off');
    await h.page.getByLabel(/^How do you/).selectOption('file');
    await h.page
      .getByLabel(/^Recording \(M4A/)
      .setInputFiles({ name: 'talk.m4a', mimeType: 'audio/mp4', buffer: Buffer.from('x') });
    await h.page.getByLabel('When it is written down').selectOption('keep');
    await button('Save and read').click();
    await h.see('Recording: talk.m4a (1 KB)');
    await h.page.getByRole('heading', { name: 'Summary' }).waitFor();
    await button('Correct the text').click();
    await h.page.getByLabel('What was said').fill('Priya likes the boxes.');
    await button('Save text').click();
    await button('Have the AI read it').waitFor();
    await button('Delete the recording').click();
    await h.page.getByText('Recording: talk.m4a').waitFor({ state: 'detached' });
    await button('Choose the company').click();
    await h.page
      .getByLabel('The company', { exact: true })
      .selectOption({ label: 'Northwind Bakery' });
    await h.page.getByRole('link', { name: 'Northwind Bakery' }).first().waitFor();
    await button('Delete notes').click();
    await h.see('Earlier');

    await h.page.getByLabel(/^How do you/).selectOption('type');
    await h.page.getByLabel('What was said').fill('A short chat about nothing.');
    await button('Save and read').click();
    await h.page.getByRole('heading', { name: 'Summary' }).waitFor();
    // Its only suggestion is the summary, which has nobody to go to yet.
    await button(/^Approve: Save the summary/).click();
    await h.see('Say first who the notes are about');
  });

  it('gets another language only on a press, and says what happens then', async () => {
    await h.go('call-notes', 'Call notes');
    await h.page.getByText('Another spoken language').click();
    await h.see(/macOS downloads the language from Apple once/);
    await button('Get this language').click();
    await h.page.getByLabel(/^Spoken language/).selectOption('de_DE');
    expect(await h.page.getByText('Another spoken language').count()).toBe(0);
  });
});

describe('77 and 74: fixes and details that keep up to date', () => {
  it('looks for fixes and saves them all at once', async () => {
    createContact(h.app.ctx, { firstName: 'ANNA', email: 'anna@gmial.com' });
    createContact(h.app.ctx, { firstName: 'bob', email: 'bob@shop.example' });
    await h.go('quality', 'Data quality');
    await button('Look for fixes').click();
    await h.see('3 new fixes found.');
    await h.see('ANNA: change the email from anna@gmial.com to anna@gmail.com');
    await h.shot('calls-quality');
    await button(/^Decline: bob/).click();
    await h.see('1 declined.');
    await button('Approve all 2').click();
    await h.see('2 saved.');
    await button('Look for fixes').click();
    await h.see('Nothing new to fix.');
  });

  it('chooses what happens with new details', async () => {
    await h.page.getByLabel('New phone').selectOption('save');
    await button('Add a field for the job title').click();
    await h.page.getByLabel('New job title').selectOption('off');
    await h.go('home', /./);
    await h.go('quality', 'Data quality');
    await h.page.getByLabel('New phone').waitFor();
    expect(await h.page.getByLabel('New phone').inputValue()).toBe('save');
    expect(await h.page.getByLabel('New job title').inputValue()).toBe('off');
  });
});

describe('110: deals that move forward', () => {
  it('takes the owner’s words for each stage, and shows the reason on the deal', async () => {
    await h.go('pipelines', 'Pipelines');
    await button(/^When deals move forward/).click();
    await h.page.getByLabel('Ready for Qualified when').fill('They want a quote');
    await h.shot('calls-rules');
    await button('Save when deals move').click();
    await h.page.getByLabel('Ready for Qualified when').waitFor({ state: 'detached' });
    const contact = createContact(h.app.ctx, { firstName: 'Cleo' });
    const deal = createDeal(h.app.ctx, { name: 'Twenty boxes', contactId: contact.id });
    const chat = model.chat;
    model.chat = (messages, options) =>
      messages.some((m) => m.content.includes('numbered list of things'))
        ? Promise.resolve({
            content: '{"happened":[{"number":1,"sentence":"They want a quote for twenty boxes"}]}',
            toolCalls: [],
          })
        : chat(messages, options);
    await h.go(`call-notes/new-deal-${deal.id}`, 'Call notes');
    await h.page.getByLabel(/^How do you/).selectOption('type');
    await h.page.getByLabel('What was said').fill(VISIT);
    await button('Save and read').click();
    await h.see('Move the deal Twenty boxes from New to Qualified');
    await h.nav('Approvals');
    await h.see('Move the deal Twenty boxes from New to Qualified');
    await h.shot('calls-approvals');
    await h.go(`deals/${deal.id}`, 'Twenty boxes');
    await button(/^Approve: Move the deal/).click();
    await h.see(/moved to Qualified because of: “They want a quote for twenty boxes/);
    await h.shot('calls-deal');
  });

  it('fits a phone, without errors', async () => {
    await h.page.setViewportSize({ width: 390, height: 844 });
    for (const [path, title] of [
      ['call-notes', 'Call notes'],
      ['quality', 'Data quality'],
    ] as const) {
      await h.go(path, title);
      await h.page.waitForTimeout(400);
      await h.shot(`calls-phone-${path}`);
      expect(
        await h.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
    }
    expect(h.errors).toEqual([]);
  });
});
