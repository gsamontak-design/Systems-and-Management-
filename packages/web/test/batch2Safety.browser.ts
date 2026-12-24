import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createContact,
  createUser,
  defineCustomField,
  listUsers,
  userForAiKey,
  type User,
} from '@sam/core';
import { startHarness, type Harness, type Page } from './harness.js';

const PW = 'correct horse battery';
let h: Harness;
let kim: User;
beforeAll(async () => {
  h = await startHarness({
    fileVault: () => Promise.resolve('FileVault is Off.'),
    keyStore: () => ({ read: () => 'ab'.repeat(32), add: () => undefined }),
    aiApp: { node: '/SAM/node', script: '/SAM/mcp.mjs' },
  });
  const { ctx } = h.app;
  kim = createUser(ctx, { email: 'kim@bloom.example', name: 'Kim', role: 'staff', password: PW });
  defineCustomField(ctx, {
    objectType: 'contact',
    key: 'salary',
    label: 'Salary',
    type: 'number',
  });
  createContact(ctx, { firstName: 'Mina', ownerId: kim.id, custom: { salary: 4321 } });
  createContact(ctx, { firstName: 'Zebedee', custom: { salary: 9876 } });
}, 120_000);
afterAll(() => h.close());

const button = (name: string | RegExp) => h.page.getByRole('button', { name, exact: true });

async function signIn(email: string) {
  // The Team page has fields with the same names, so wait until it is gone.
  await button('Sign in').waitFor();
  await h.page.getByLabel('Email').fill(email);
  await h.page.getByLabel('Password').fill(PW);
  await button('Sign in').click();
  await h.see('Hottest leads');
}

it('makes a role, gives it to someone and hides records and a field from them', async () => {
  const { page, nav, go, see, shot, app } = h;
  await nav('Team');
  await button('Make a role').click();
  await page.getByLabel('Name of the role').fill('Sales helper');
  await page.getByLabel('Send emails, texts, quotes and invoices').check();
  await page.getByLabel('Contacts: Salary').check();
  await see('Automations and settings reach everything');
  await shot('safety-role-form');
  await button('Save role').click();
  await page.getByRole('cell', { name: 'Contacts: Salary' }).waitFor();
  await page.getByLabel('Role for Kim').selectOption({ label: 'Sales helper' });
  await page.getByRole('row', { name: /Sales helper.*Kim/ }).waitFor();
  await page.getByLabel('What Kim sees').selectOption('own');
  await page.getByLabel('Team of Kim').fill('North');
  await page.getByLabel('Team of Sam').click();
  await expect
    .poll(() => listUsers(app.ctx).find((u) => u.id === kim.id))
    .toMatchObject({ roleName: 'Sales helper', sees: 'own', team: 'North' });
  await shot('safety-team');

  await button('Sign out').click();
  await signIn('kim@bloom.example');
  await see('Sales helper');
  await nav('Contacts');
  await see('Mina');
  expect(await page.getByText('Zebedee').count()).toBe(0);
  await page.getByRole('link', { name: 'Mina' }).first().click();
  await page.locator('h1').filter({ hasText: 'Mina' }).waitFor();
  await page.waitForTimeout(500);
  expect(await page.getByText(/salary|4321/i).count()).toBe(0);
  await shot('safety-kim-contact');
  await go('home', /./);
  await button('Sign out').click();
  await signIn('sam@bloom.example');
}, 60_000);

it('shows whether the data is safe on this Mac', async () => {
  const { page, nav, see, shot } = h;
  await nav('Settings');
  await see('Is my data safe on this Mac?');
  await see(/connect your\s+accounts again there/);
  await page
    .locator('section, .card')
    .filter({ hasText: 'Is my data safe on this Mac?' })
    .first()
    .waitFor();
  // The data file is locked; the recovery code shows after the password.
  await see('do this now');
  const password = page.getByLabel('Your password, to see the recovery code');
  await password.fill('not my password');
  await button('Show the recovery code').click();
  await see('The current password is not right');
  await password.fill(PW);
  await button('Show the recovery code').click();
  await expect
    .poll(() => page.getByLabel(/^Recovery code/).inputValue())
    .toBe(Array(16).fill('abab').join(' '));
  await shot('safety-settings');
  await button('I saved it').click();
  expect(await page.getByText('do this now').count()).toBe(0);
});

it('connects an AI app with its own key, and stops it', async () => {
  const { page, go, see, shot, app } = h;
  await go('signin', 'Your sign-in');
  await page.getByLabel('Which app').selectOption({ label: 'Claude Code' });
  await button('Connect an AI app').click();
  await see('is almost connected');
  await shot('safety-ai-app');
  const setup = await page.getByLabel('What to paste').inputValue();
  expect(setup).toContain("'/SAM/node' '/SAM/mcp.mjs'");
  const key = /SAM_KEY=(\S+)/.exec(setup)?.[1] ?? '';
  expect(userForAiKey(app.ctx, key).name).toBe('Sam');
  await button('I pasted it').click();
  await button('Stop Claude Code').click();
  await see('stopped');
  expect(() => userForAiKey(app.ctx, key)).toThrow('does not accept this key');
});

it('adds a passkey and signs in with it', async () => {
  const { page, see, shot, app } = h;
  await page.goto(`${app.url}/#/signin`);
  await see('Browsers only allow passkeys at SAM’s other address'.replace('’', "'"));
  // Chrome's own pretend fingerprint reader.
  const cdp = await (
    page as unknown as {
      context: () => {
        newCDPSession: (p: Page) => Promise<{ send: (m: string, a?: object) => Promise<unknown> }>;
      };
    }
  )
    .context()
    .newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await page.getByRole('link', { name: 'Open SAM there' }).click();
  await page.getByLabel('Email').fill('sam@bloom.example');
  await page.getByLabel('Password').fill(PW);
  await button('Sign in').click();
  await see('Passkeys');
  await button('Add a passkey').click();
  await page.getByLabel(/Your password, to be sure/).fill(PW);
  await button('Continue').click();
  await page.getByRole('cell', { name: 'This Mac', exact: true }).waitFor();
  await shot('safety-passkey');
  await button('Sign out').click();
  await button('Use a passkey instead').click();
  await see('Hottest leads');
  await button('Sign out').click();
  await shot('safety-login');
  await signIn('sam@bloom.example');
  await page.goto(`${app.url.replace('127.0.0.1', 'localhost')}/#/signin`);
  await button('Remove This Mac').click();
  await button('Add a passkey').waitFor();
  await expect
    .poll(() => page.getByRole('cell', { name: 'This Mac', exact: true }).count())
    .toBe(0);
}, 60_000);

it('showed no errors', () => {
  expect(h.errors).toEqual([]);
});
