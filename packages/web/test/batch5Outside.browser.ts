import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createContact,
  createTask,
  getContact,
  listUsers,
  queueChange,
  recordPresence,
  saveSettings,
  updateContact,
  builtInActions,
} from '@sam/core';
import { connectRelay } from './batch5Relay.kit.js';
import { startHarness, type Harness, type Page } from './harness.js';

/** The owner opens a way in for phones, connects one, and the phone shows the day (batch 5). */
let h: Harness;
let relay: Server;
let base = '';

beforeAll(async () => {
  h = await startHarness({ deps: { fetch } });
  const { ctx } = h.app;
  const business = {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  };
  saveSettings(ctx, business);
  const connected = await connectRelay(ctx);
  relay = connected.relay;
  base = connected.base;
  saveSettings(ctx, { ...business, publicBaseUrl: connected.base });
}, 120_000);
afterAll(async () => {
  await h.close();
  relay.close();
});

const wide = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth);

describe('phones and other computers', () => {
  it('everything is closed until the owner opens it, and a phone is connected with a code', async () => {
    const { ctx } = h.app;
    const zoe = createContact(ctx, { firstName: 'Zoe', lastName: 'Hart', email: 'zoe@x.example' });
    createTask(ctx, { title: 'Call Zoe', contactId: zoe.id, dueAt: new Date().toISOString() });
    const [user] = listUsers(ctx);
    if (user === undefined) throw new Error('no owner');
    queueChange(ctx, builtInActions(), {
      tool: 'add_note',
      args: { contact: 'Zoe Hart', text: 'Likes roses' },
      requestedBy: 'Claude',
      user,
    });
    await h.go('outside', 'Phones and other computers');
    await h.see('All are closed. SAM can only be used on this computer.');
    await h.see('Phones are switched off.');
    await h.shot('outside-closed');
    await h.page.setViewportSize({ width: 390, height: 800 });
    expect(await wide(h.page)).toBeLessThanOrEqual(390);
    await h.shot('outside-closed-phone');
    await h.page.setViewportSize({ width: 1400, height: 900 });
    await h.page.getByRole('button', { name: 'Open the way in for phones' }).click();
    await h.page.getByRole('button', { name: 'Connect my phone' }).click();
    const code = (await h.page.locator('.code-big').textContent()) ?? '';
    await h.shot('outside-pairing');

    // The phone: a browser of its own, which only ever talks to the relay.
    const phone = await h.phone();
    await phone.goto(await h.page.getByLabel('Address for your phone').inputValue());
    await phone.getByLabel('Code from SAM').fill(code.toLowerCase());
    await phone.getByLabel('Name of this phone').fill('Test phone');
    await h.shotOf(phone, 'phone-connect');
    await phone.getByRole('button', { name: 'Connect' }).click();
    await phone.getByLabel('PIN (6 to 12 numbers)').fill('480913');
    await phone.getByLabel('The same PIN again').fill('480913');
    await phone.getByRole('button', { name: 'Save' }).click();
    await phone.getByText('Call Zoe').first().waitFor();
    await h.shotOf(phone, 'phone-today');
    expect(await wide(phone)).toBeLessThanOrEqual(390);
    await phone.getByRole('button', { name: 'Contacts' }).click();
    await phone.getByRole('link', { name: 'Zoe Hart' }).click();
    // The list shows the address too, so wait for the contact's own page.
    await phone.getByRole('heading', { name: 'Zoe Hart' }).waitFor();
    expect(await phone.getByText('null').count()).toBe(0);
    await h.shotOf(phone, 'phone-contact');
    await phone.getByRole('button', { name: 'More' }).click();
    await phone.getByRole('button', { name: 'Approvals' }).click();
    await phone.getByRole('button', { name: 'Approve', exact: true }).first().waitFor();
    await h.shotOf(phone, 'phone-approvals');
    await phone.getByRole('button', { name: 'Approve', exact: true }).first().click();
    await phone.getByText('Approved.').waitFor();
    await phone.getByRole('button', { name: 'More' }).click();
    await phone.getByRole('button', { name: 'This phone' }).click();
    await phone.getByRole('button', { name: 'Lock now' }).click();
    await phone.getByLabel('PIN').fill('111111');
    await phone.getByRole('button', { name: 'Unlock' }).click();
    await phone.getByText('Wrong PIN. 4 tries left.').waitFor();
    await phone.getByLabel('PIN').fill('480913');
    await phone.getByRole('button', { name: 'Unlock' }).click();
    await phone.getByText('Notifications').first().waitFor();

    await h.see('Your phone is connected.');
    await h.page.getByRole('button', { name: 'Cut off Test phone' }).click();
    await h.see('pressed “Cut off”');
    await phone.getByRole('button', { name: 'Today' }).click();
    await phone.getByText('This phone is not connected to SAM any more.').waitFor();
    await h.page.getByRole('button', { name: 'Close everything now' }).click();
    await h.see('All are closed. SAM can only be used on this computer.');
  }, 60_000);

  it('says which online features wait', async () => {
    await h.page.getByRole('button', { name: 'Check the relay' }).click();
    await h.see('Your relay can do everything this SAM can.');
  });

  it('an online AI app is let in only with the code its page shows', async () => {
    await h.page.getByRole('button', { name: 'Open the way in for online AI' }).click();
    await h.see('Apps may only read.');
    const made = await fetch(`${base}/connect/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Some AI',
        redirect_uris: ['https://ai.example/back'],
      }),
    });
    const { client_id } = (await made.json()) as { client_id: string };
    const q = new URLSearchParams({
      response_type: 'code',
      client_id,
      redirect_uri: 'https://ai.example/back',
      code_challenge: 'c'.repeat(43),
      code_challenge_method: 'S256',
      resource: await h.page.getByLabel('Address for the AI app').inputValue(),
    });
    const browser = await h.phone();
    await browser.goto(`${base}/connect/authorize?${q.toString()}`);
    const code = (await browser.locator('.c').textContent()) ?? '';
    await h.shotOf(browser, 'ai-code');
    await h.page.getByLabel('Code that the AI app’s page shows').fill(code);
    await h.page.getByRole('button', { name: 'Look who asks' }).click();
    await h.see('ai.example');
    await h.shot('outside-ai');
    await h.page.getByRole('button', { name: 'Allow this app' }).click();
    await h.see('Allowed. Go back to the AI app');
    await h.page.getByRole('button', { name: 'Close everything now' }).click();
    await h.see('All are closed. SAM can only be used on this computer.');
  });

  it('warns before saving over what a colleague just saved, and says who is here', async () => {
    const { ctx } = h.app;
    const c = createContact(ctx, { firstName: 'Omar' });
    recordPresence(ctx, 'contact', c.id, { id: 'x', name: 'Ben' }, true);
    await h.go(`contacts/${c.id}`, 'Omar');
    await h.see('Ben is changing this now.');
    await h.page.getByRole('button', { name: 'Edit details' }).click();
    await h.page.getByLabel('Last name').fill('Mine');
    updateContact(ctx, c.id, { lastName: 'Theirs' });
    // The harness says yes to every question the browser asks.
    await h.page.getByRole('button', { name: 'Save details' }).click();
    await h.see('Omar Mine');
    expect(getContact(ctx, c.id).lastName).toBe('Mine');
    expect(h.asked.at(-1)).toContain('Last name is now “Theirs”');
    expect(h.errors).toEqual([]);
  });
});
