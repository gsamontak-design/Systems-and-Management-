import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AiMessage, ChatModel, ChatReply } from '@sam/core';
import { startApp, type RunningApp } from '../../server/src/app.js';
import { tempDir } from '../../core/test/helpers.js';

/** Just the parts of Playwright this test uses (it is installed outside the repo). */
interface Locator {
  getAttribute: (name: string) => Promise<string | null>;
  click: (o?: { force?: boolean }) => Promise<void>;
  fill: (text: string) => Promise<void>;
  check: () => Promise<void>;
  selectOption: (value: string | { label: string }) => Promise<unknown>;
  textContent: () => Promise<string | null>;
  inputValue: () => Promise<string>;
  waitFor: (o?: { state?: 'visible' | 'hidden' | 'attached'; timeout?: number }) => Promise<void>;
  count: () => Promise<number>;
  first: () => Locator;
  nth: (i: number) => Locator;
  filter: (o: { hasText: string | RegExp }) => Locator;
  locator: (selector: string) => Locator;
  getByRole: (role: string, o?: { name?: string | RegExp; exact?: boolean }) => Locator;
  getByLabel: (label: string | RegExp, o?: { exact?: boolean }) => Locator;
  isVisible: () => Promise<boolean>;
  getByText: (text: string | RegExp, o?: { exact?: boolean }) => Locator;
  press: (key: string) => Promise<void>;
  dragTo: (
    target: Locator,
    o?: {
      sourcePosition?: { x: number; y: number };
      targetPosition?: { x: number; y: number };
    },
  ) => Promise<void>;
  boundingBox: () => Promise<{ x: number; y: number; width: number; height: number } | null>;
}
interface Page extends Locator {
  goto: (url: string) => Promise<unknown>;
  screenshot: (o: { path: string; fullPage?: boolean }) => Promise<unknown>;
  on: (
    event: 'pageerror' | 'console',
    fn: (e: { message?: string; type?: () => string; text?: () => string }) => void,
  ) => void;
  waitForTimeout: (ms: number) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  setViewportSize: (s: { width: number; height: number }) => Promise<void>;
  mouse: {
    move: (x: number, y: number, o?: { steps?: number }) => Promise<void>;
    down: () => Promise<void>;
    up: () => Promise<void>;
  };
}
interface Browser {
  newPage: (o?: { viewport?: { width: number; height: number } }) => Promise<Page>;
  close: () => Promise<void>;
}
const { chromium } = createRequire(import.meta.url)('playwright') as {
  chromium: { launch: () => Promise<Browser> };
};

const PW = 'correct horse battery';
const web = fileURLToPath(new URL('..', import.meta.url));
const shots = process.env.SAM_SCREENSHOTS;

/** A pretend local AI: plans a task, drafts an automation, otherwise answers. */
const model: ChatModel = {
  name: 'scripted',
  chat: (messages: AiMessage[]): Promise<ChatReply> => {
    const last = messages.at(-1);
    const user = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    if (last?.role === 'tool') {
      return Promise.resolve({ content: 'Ready: press Do it to go ahead.', toolCalls: [] });
    }
    if (/remind/i.test(user)) {
      return Promise.resolve({
        content: '',
        toolCalls: [{ id: 'c1', name: 'create_task', arguments: { title: 'Buy vases' } }],
      });
    }
    if (/automation/i.test(user)) {
      return Promise.resolve({
        content: '',
        toolCalls: [
          {
            id: 'c2',
            name: 'draft_workflow',
            arguments: {
              name: 'Form follow-up',
              startWhen: 'form.submitted',
              steps: [{ wait: { days: 1 } }, { do: 'create_task', with: { title: 'Call them' } }],
            },
          },
        ],
      });
    }
    return Promise.resolve({ content: 'You have nothing urgent today.', toolCalls: [] });
  },
};

let app: RunningApp;
let browser: Browser;
let page: Page;
const errors: string[] = [];

beforeAll(async () => {
  const vite = join(
    dirname(createRequire(import.meta.url).resolve('vite/package.json')),
    'bin',
    'vite.js',
  );
  execFileSync(process.execPath, [vite, 'build', '--logLevel', 'error'], {
    cwd: web,
  });
  app = await startApp({
    workspace: tempDir('app'),
    port: 0,
    model: null,
    chatModel: model,
    webDir: `${web}dist`,
    tickMs: 200,
    deps: {
      // The mailbox check signs in to a pretend mail server; Ollama is "not installed".
      makeSmtp: ((config: { auth: { password?: string } }) => ({
        send: () => Promise.resolve({ providerMessageId: 'p1' }),
        verify: () =>
          config.auth.password === 'right-app-password'
            ? Promise.resolve()
            : Promise.reject(new Error('The mailbox refused the sign-in.')),
        close: () => undefined,
      })) as never,
      checkMailbox: (() => Promise.resolve({ checked: 0, counts: {} })) as never,
      ollama: { fetch: () => Promise.reject(new Error('ECONNREFUSED')) },
    },
  });
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on('pageerror', (e) => errors.push(`page: ${e.message ?? ''}`));
  page.on('console', (m) => {
    if (m.type?.() === 'error' && !/status of 4\d\d/.test(m.text?.() ?? ''))
      errors.push(`console: ${m.text?.() ?? ''}`);
  });
}, 120_000);

afterAll(async () => {
  await browser.close();
  await app.stop();
});

const shot = async (name: string) => {
  if (shots !== undefined) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });
};
const nav = async (name: string) => {
  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name, exact: true })
    .click();
  await page
    .locator('h1')
    .filter({ hasText: new RegExp(`^${name}$`) })
    .waitFor();
};
const see = async (text: string | RegExp) => {
  try {
    await page.getByText(text).first().waitFor({ timeout: 10_000 });
  } catch (e) {
    await shot('failed');
    throw e;
  }
};

describe('SAM in a real browser', () => {
  it('sets up the owner, then every screen works', async () => {
    await page.goto(app.url);
    await see('Welcome! Create the owner account');
    await page.getByLabel('Your name').fill('Sam');
    await page.getByLabel('Email').fill('sam@bloom.example');
    await page.getByLabel('Password').fill(PW);
    await page.getByRole('button', { name: 'Create account' }).click();
    await see('Hottest leads');
    await shot('home');
    // The AI's axolotl cheers when poked.
    const axolotl = page.locator('.ai-hello .ai-mark');
    await axolotl.click();
    expect(await axolotl.getAttribute('data-pose')).toBe('cheer');
    // Its picture really loads from SAM's own server.
    const width = await page.evaluate(async () => {
      const img = document.querySelector<HTMLImageElement>('.ai-hello .ai-mark img');
      await img?.decode();
      return img?.naturalWidth ?? 0;
    });
    expect(width).toBeGreaterThan(0);

    // Settings first, so emails and money have a business behind them.
    await nav('Settings');
    await page.getByLabel('Business name').fill('Bloom Florist');
    await page.getByLabel('Emails come from (name)').fill('Bloom');
    await page.getByLabel('Emails come from (address)').fill('hi@bloom.example');
    await page.getByLabel(/Postal address/).fill('1 Market St, Town');
    await page.getByLabel('Home currency').fill('GBP');
    await page.getByRole('button', { name: 'Save settings' }).click();
    await see('Saved.');

    // Connections: a wrong app password is caught before saving.
    await page.getByRole('button', { name: 'Connect mailbox' }).click();
    await page.getByLabel('Email provider').selectOption('icloud');
    await page.getByLabel('Email address').fill('hi@bloom.example');
    await page.getByLabel('App password').fill('wrong');
    await page.getByRole('button', { name: 'Connect mailbox' }).click();
    await see('The mailbox refused the sign-in.');
    await page.getByLabel('App password').fill('right-app-password');
    await page.getByRole('button', { name: 'Connect mailbox' }).click();
    await see('Sending as hi@bloom.example through iCloud Mail. Reading replies.');
    await see('Ollama is not running');
    await see('Reading your mailbox');
    await shot('connections');

    // Contacts.
    await nav('Contacts');
    await page.getByRole('button', { name: 'New contact' }).click();
    await page.getByLabel('First name').fill('Ann');
    await page.getByLabel('Last name').fill('Lee');
    await page.getByLabel('Email').fill('ann@lee.example');
    await page.getByRole('button', { name: 'Add contact' }).click();
    await page.getByRole('heading', { name: 'Ann Lee' }).waitFor();
    await page.getByLabel('New note').fill('Prefers white roses');
    await page.getByRole('button', { name: 'Add', exact: true }).first().click();
    await see('Prefers white roses');
    await page.getByLabel('New task').fill('Call Ann');
    await page.getByRole('button', { name: 'Add', exact: true }).nth(1).click();
    await see('Call Ann');
    await page.getByLabel('Change stage').selectOption('customer');
    await page.getByText('customer', { exact: true }).first().waitFor();
    await see('contact lifecycle changed');
    await shot('contact');

    // Tasks.
    await nav('Tasks');
    await page.getByLabel('New task').fill('Order ribbon');
    await page.getByRole('button', { name: 'Add task' }).click();
    await see('Order ribbon');
    await page.getByLabel('Done: Order ribbon').click();
    await page.getByText('Order ribbon').waitFor({ state: 'hidden' });

    // Deals: add one and drag it to the next column.
    await nav('Deals');
    await page.getByRole('button', { name: 'New deal' }).click();
    await page.getByLabel('Name').fill('Wedding flowers');
    await page.getByLabel('Amount').fill('1200');
    await page.getByRole('button', { name: 'Add deal' }).click();
    await see('Wedding flowers');
    const columns = page.locator('.column');
    const card = page.locator('.deal').filter({ hasText: 'Wedding flowers' });
    // Picked up by its name, as a person would (the card also has menus).
    await card.dragTo(columns.nth(2), { sourcePosition: { x: 12, y: 12 } });
    await columns.nth(2).getByText('Wedding flowers').waitFor();
    await shot('deals');

    // Support.
    await nav('Support');
    await page.getByLabel('New ticket subject').fill('Wilted roses');
    await page.getByLabel('Customer email').fill('ann@lee.example');
    await page.getByRole('button', { name: 'Open ticket' }).click();
    await page.getByRole('link', { name: 'Wilted roses' }).click();
    await page.getByLabel('Answer').fill('Sorry! New ones are on the way.');
    await page.getByRole('button', { name: 'Send answer' }).click();
    await see(/Sent by email/); // through the mailbox connected in Settings
    await see('Sorry! New ones are on the way.');

    // Ask SAM: it plans, and nothing changes until "Do it".
    await nav('Ask SAM');
    await page.getByLabel('Ask SAM').fill('Remind me to buy vases');
    await page.getByRole('button', { name: 'Send' }).click();
    await see('Create task “Buy vases”');
    await page.getByRole('button', { name: 'Do it' }).click();
    await see('✓ Create task “Buy vases”');
    await page.getByLabel('Ask SAM').fill('Make an automation for form follow-ups');
    await page.getByRole('button', { name: 'Send' }).click();
    await page.getByRole('button', { name: 'Show it on the canvas' }).click();
    await page.locator('.preview .box').first().waitFor();
    await page.locator('.preview .box').nth(2).waitFor({ state: 'attached' });
    expect(await page.locator('.preview .box').count()).toBe(3);
    await shot('ask');

    // Automations: draw one on the canvas.
    await nav('Automations');
    await page.getByRole('button', { name: 'New automation' }).click();
    await page.getByLabel('Name').fill('Welcome new leads');
    await page.getByLabel('Starts').selectOption('contact.created');
    await page.getByRole('button', { name: 'Create a task' }).click();
    await page.getByLabel('title *').fill('Say hello');
    await page.getByRole('button', { name: 'Done' }).click();
    await page
      .getByRole('complementary', { name: 'Steps you can add' })
      .getByRole('button', { name: 'Wait', exact: true })
      .click();
    await page.locator('.box').filter({ hasText: 'Say hello' }).waitFor();
    await page.locator('.react-flow__edge').nth(1).waitFor({ state: 'attached' });
    expect(await page.locator('.react-flow__edge').count()).toBe(2);
    await page.getByRole('button', { name: 'Create draft' }).click();
    await page.getByRole('button', { name: 'Switch on' }).waitFor();
    await page.getByRole('button', { name: 'Switch on' }).click();
    await page.getByRole('button', { name: 'Pause' }).waitFor();
    await shot('automation');
    // A new contact starts it, and the automation makes the task.
    await nav('Contacts');
    await page.getByRole('button', { name: 'New contact' }).click();
    await page.getByLabel('First name').fill('Bo');
    await page.getByRole('button', { name: 'Add contact' }).click();
    await page.getByRole('heading', { name: 'Bo' }).waitFor();
    await page.waitForTimeout(1000); // the automation runs in the background
    await nav('Tasks');
    await see('Say hello');

    // Reports.
    await nav('Reports');
    await page.getByRole('button', { name: 'Run report' }).click();
    await see(/Total:/);
    await page.getByLabel('Report name').fill('Leads by source');
    await page.getByRole('button', { name: 'Save report' }).click();
    await page.getByRole('button', { name: 'Leads by source' }).waitFor();
    await page.getByRole('button', { name: 'New dashboard from saved reports' }).click();
    await page.getByRole('button', { name: 'Dashboard 1' }).click();
    await page.getByRole('heading', { name: 'Dashboard 1' }).waitFor();
    await see('Sales forecast');
    await shot('reports');

    // Records.
    await nav('Records');
    await page.getByRole('button', { name: 'New kind of record' }).click();
    await page.getByLabel(/What is it called/).fill('Pet');
    await page.getByRole('button', { name: 'Add a field' }).click();
    await page.getByLabel('Field 1 name').fill('Species');
    await page.getByRole('button', { name: 'Create' }).click();
    await see('New pet');
    await page.getByLabel('Name *').fill('Rex');
    await page.getByLabel('Species').fill('dog');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await page.getByRole('cell', { name: 'Rex' }).waitFor();

    // Money.
    await nav('Money');
    await see('No invoices here.');

    // Approvals.
    await nav('Approvals');
    await see('Nothing is waiting.');

    // Team: add someone, who can then sign in with a smaller menu.
    await nav('Team');
    await page.getByLabel('Name').fill('Kim');
    await page.getByLabel('Email').fill('kim@bloom.example');
    await page.getByLabel("New person's role").selectOption('viewer');
    await page.getByLabel(/First password/).fill(PW);
    await page.getByRole('button', { name: 'Add person' }).click();
    await page.getByRole('cell', { name: 'kim@bloom.example' }).waitFor();

    // The activity log shows what happened.
    await nav('Activity');
    await see('Sam used createContact');
    await shot('activity');

    // Sign out, sign in as the viewer.
    await page.getByRole('button', { name: 'Sign out' }).click();
    await see('Sign in');
    await page.getByLabel('Email').fill('kim@bloom.example');
    await page.getByLabel('Password').fill(PW);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await see('Hottest leads');
    const menu = await page.getByRole('navigation', { name: 'Main' }).textContent();
    expect(menu).toContain('Contacts');
    expect(menu).not.toContain('Team');
    expect(menu).not.toContain('Settings');
    await nav('Contacts');
    expect(await page.getByRole('button', { name: 'New contact' }).count()).toBe(0);

    // Phone width: no sideways scrolling.
    await page.setViewportSize({ width: 390, height: 800 });
    await nav('Home');
    const wide = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(wide).toBe(false);
    await shot('phone');

    expect(errors).toEqual([]);
  }, 180_000);
});
