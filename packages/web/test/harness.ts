import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listUsers, setNothingLeaves, type ChatModel } from '@sam/core';
import type { ConnectionDeps } from '../../server/src/connections.js';
import { startApp, type RunningApp } from '../../server/src/app.js';
import { tempDir } from '../../core/test/helpers.js';

interface InputFile {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

/** Just the parts of Playwright this test uses (it is installed outside the repo). */
export interface Locator {
  click: (o?: { force?: boolean }) => Promise<void>;
  fill: (text: string) => Promise<void>;
  check: () => Promise<void>;
  uncheck: () => Promise<void>;
  getAttribute: (name: string) => Promise<string | null>;
  selectOption: (value: string | { label: string } | { index: number }) => Promise<unknown>;
  textContent: () => Promise<string | null>;
  inputValue: () => Promise<string>;
  waitFor: (o?: {
    state?: 'visible' | 'hidden' | 'attached' | 'detached';
    timeout?: number;
  }) => Promise<void>;
  count: () => Promise<number>;
  first: () => Locator;
  last: () => Locator;
  nth: (i: number) => Locator;
  filter: (o: { hasText: string | RegExp }) => Locator;
  locator: (selector: string) => Locator;
  getByRole: (role: string, o?: { name?: string | RegExp; exact?: boolean }) => Locator;
  getByLabel: (label: string | RegExp, o?: { exact?: boolean }) => Locator;
  isVisible: () => Promise<boolean>;
  getByText: (text: string | RegExp, o?: { exact?: boolean }) => Locator;
  press: (key: string) => Promise<void>;
  selectText: () => Promise<void>;
  dragTo: (target: Locator, o?: { targetPosition?: { x: number; y: number } }) => Promise<void>;
  setInputFiles: (files: InputFile | InputFile[]) => Promise<void>;
  scrollIntoViewIfNeeded: () => Promise<void>;
  boundingBox: () => Promise<{ x: number; y: number; width: number; height: number } | null>;
}
export interface Page extends Locator {
  goto: (url: string) => Promise<unknown>;
  screenshot: (o: { path: string; fullPage?: boolean }) => Promise<unknown>;
  on: (
    event: 'pageerror' | 'console' | 'dialog',
    fn: (e: {
      message?: string;
      type?: () => string;
      text?: () => string;
      accept?: () => Promise<void>;
    }) => void,
  ) => void;
  waitForTimeout: (ms: number) => Promise<void>;
  waitForEvent: (
    event: 'download',
  ) => Promise<{ suggestedFilename: () => string; path: () => Promise<string | null> }>;
  evaluate: <T, A = undefined>(fn: (arg: A) => T | Promise<T>, arg?: A) => Promise<T>;
  route: (
    url: string,
    fn: (r: { fulfill: (o: { contentType: string; body: Buffer }) => Promise<void> }) => unknown,
  ) => Promise<void>;
  setViewportSize: (s: { width: number; height: number }) => Promise<void>;
  mouse: {
    move: (x: number, y: number, o?: { steps?: number }) => Promise<void>;
    down: () => Promise<void>;
    up: () => Promise<void>;
  };
}
export interface Browser {
  newPage: (o?: {
    viewport?: { width: number; height: number };
    reducedMotion?: 'reduce';
  }) => Promise<Page>;
  close: () => Promise<void>;
}

/** SAM_STILL=1: the mascot stands still, for a computer that has to draw 3D without a graphics chip. */
const still = process.env.SAM_STILL === '1' ? { reducedMotion: 'reduce' as const } : {};

const { chromium } = createRequire(import.meta.url)('playwright') as {
  chromium: { launch: () => Promise<Browser> };
};

const web = fileURLToPath(new URL('..', import.meta.url));

export interface Harness {
  app: RunningApp;
  page: Page;
  errors: string[];
  nav: (name: string) => Promise<void>;
  go: (hash: string, heading: string | RegExp) => Promise<void>;
  see: (text: string | RegExp) => Promise<void>;
  shot: (name: string) => Promise<void>;
  /** Another browser, the size of a phone, that shares nothing with `page`. */
  phone: () => Promise<Page>;
  shotOf: (page: Page, name: string) => Promise<void>;
  /** The questions the browser asked; each was answered with yes. */
  asked: string[];
  close: () => Promise<void>;
}

/** Builds the screens, starts SAM on a fresh workspace and opens Chromium, signed in as owner. */
export async function startHarness(
  options: {
    model?: ChatModel;
    deps?: ConnectionDeps;
    aiApp?: { node: string; script: string };
    fileVault?: () => Promise<string>;
    keyStore?: Parameters<typeof startApp>[0]['keyStore'];
    outside?: Parameters<typeof startApp>[0]['outside'];
    updates?: Parameters<typeof startApp>[0]['updates'];
  } = {},
): Promise<Harness> {
  const vite = join(
    dirname(createRequire(import.meta.url).resolve('vite/package.json')),
    'bin',
    'vite.js',
  );
  const outDir = tempDir('web');
  execFileSync(
    process.execPath,
    [vite, 'build', '--logLevel', 'error', '--outDir', outDir, '--emptyOutDir'],
    {
      cwd: web,
    },
  );
  const app = await startApp({
    workspace: tempDir('app'),
    port: 0,
    model: null,
    ...(options.model === undefined ? {} : { chatModel: options.model }),
    ...(options.fileVault === undefined ? {} : { fileVault: options.fileVault }),
    ...(options.keyStore === undefined ? {} : { keyStore: options.keyStore }),
    ...(options.aiApp === undefined ? {} : { aiApp: options.aiApp }),
    ...(options.updates === undefined ? {} : { updates: options.updates }),
    // Never on a real network, whatever this computer is connected to.
    outside: options.outside ?? { cards: () => [], idleMs: 20 },
    webDir: outDir,
    tickMs: 200,
    deps: {
      makeSmtp: () => ({
        send: () => Promise.resolve({ providerMessageId: 'p1' }),
        verify: () => Promise.resolve(),
        close: () => undefined,
      }),
      checkMailbox: (() => Promise.resolve({ checked: 0, counts: {} })) as never,
      makeSms: () => ({ send: () => Promise.resolve({ providerMessageId: 't1' }) }),
      ollama: { fetch: () => Promise.reject(new Error('ECONNREFUSED')) },
      fetch: () => Promise.reject(new Error('offline in tests')),
      ...options.deps,
    },
  });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, ...still });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`page: ${e.message ?? ''}`));
  page.on('console', (m) => {
    if (m.type?.() === 'error' && !/status of 4\d\d/.test(m.text?.() ?? ''))
      errors.push(`console: ${m.text?.() ?? ''}`);
  });
  const asked: string[] = [];
  page.on('dialog', (d) => {
    const { message } = d as { message?: unknown };
    if (typeof message === 'function') asked.push(String(message.call(d)));
    void d.accept?.();
  });
  const shots = process.env.SAM_SCREENSHOTS;
  const shotOf = async (of: Page, name: string) => {
    if (shots !== undefined) await of.screenshot({ path: `${shots}/${name}.png`, fullPage: true });
  };
  const shot = (name: string) => shotOf(page, name);
  const see = async (text: string | RegExp) => {
    try {
      await page.getByText(text).first().waitFor({ timeout: 10_000 });
    } catch (e) {
      await shot('failed');
      throw e;
    }
  };
  const heading = async (h: string | RegExp) => {
    try {
      await page
        .locator('h1')
        .filter({ hasText: typeof h === 'string' ? new RegExp(`^${h}$`) : h })
        .waitFor({ timeout: 10_000 });
    } catch (e) {
      await shot('failed');
      throw e;
    }
  };
  const nav = async (name: string) => {
    await page
      .getByRole('navigation', { name: 'Main' })
      .getByRole('link', { name, exact: true })
      .click();
    await heading(name);
  };
  const go = async (hash: string, h: string | RegExp) => {
    await page.goto(`${app.url}/#/${hash}`);
    await heading(h);
  };
  await page.goto(app.url);
  await see('Welcome! Create the owner account');
  await page.getByLabel('Your name').fill('Sam');
  await page.getByLabel('Email').fill('sam@bloom.example');
  await page.getByLabel('Password').fill('correct horse battery');
  await page.getByRole('button', { name: 'Create account' }).click();
  await see('Hottest leads');
  // A new business starts with the strict switch on. Most tests are about what it refuses.
  const me = listUsers(app.ctx)[0];
  if (me !== undefined) setNothingLeaves(app.ctx, me, false);
  return {
    app,
    page,
    errors,
    nav,
    go,
    see,
    shot,
    shotOf,
    asked,
    phone: () => browser.newPage({ viewport: { width: 390, height: 800 }, ...still }),
    close: async () => {
      await browser.close();
      await app.stop();
    },
  };
}
