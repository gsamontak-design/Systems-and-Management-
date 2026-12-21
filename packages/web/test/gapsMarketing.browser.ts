import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContact, createTemplate, saveSettings, sendEmail, subscribe } from '@sam/core';
import { startHarness, type Harness } from './harness.js';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
  for (const firstName of ['Ann', 'Bo']) {
    const email = `${firstName.toLowerCase()}@mail.example`;
    const c = createContact(h.app.ctx, { firstName, email });
    subscribe(h.app.ctx, c.id, { channel: 'email', basis: 'consent', source: 'form' });
  }
}, 120_000);
afterAll(async () => {
  await h.close();
});

describe('lists by hand and email care', () => {
  it('hand-picked list: make it, add people two ways, see it on the contact, rename', async () => {
    const { page, go, see } = h;
    await go('lists', 'Lists');
    await page.getByRole('button', { name: 'New hand-picked list' }).click();
    await page.getByLabel('List name').fill('VIPs');
    await page.getByRole('button', { name: 'Create list' }).click();
    await page.locator('h1').filter({ hasText: 'VIPs' }).waitFor();
    await see('Nobody is in this list yet.');
    await page
      .getByLabel('Person', { exact: true })
      .selectOption({ label: 'Ann <ann@mail.example>' });
    await page.getByRole('button', { name: 'Add to list' }).click();
    await see('People in this list (1)');

    await go('contacts', 'Contacts');
    await page.getByLabel('Pick everyone shown').check();
    await page.getByLabel('Change', { exact: true }).selectOption('list');
    await page.getByLabel('Hand-picked list').selectOption({ label: 'VIPs' });
    await page.getByRole('button', { name: 'Apply' }).click();
    await page.getByRole('link', { name: 'Bo', exact: true }).first().click();
    await page.locator('h1').filter({ hasText: 'Bo' }).waitFor();
    await page.getByRole('link', { name: 'VIPs' }).click();
    await see('People in this list (2)');
    await h.shot('hand-picked-list');
    await page.getByRole('button', { name: 'Remove' }).first().click();
    await see('People in this list (1)');
    await page.getByRole('button', { name: 'Rename' }).click();
    await page.getByLabel('List name').fill('Best customers');
    await page.getByRole('button', { name: 'Save list' }).click();
    await page.locator('h1').filter({ hasText: 'Best customers' }).waitFor();
    await go('lists', 'Lists');
    await see('hand-picked');
    expect(h.errors).toEqual([]);
  });

  it('email limit per person: set it, then empty it', async () => {
    const { page, go, see } = h;
    saveSettings(h.app.ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hello@bloom.example',
      postalAddress: '1 Market Street',
      publicBaseUrl: 'https://t.bloom.example',
    });
    const box = page.getByLabel(/one person gets in a week/);
    await go('settings', 'Settings');
    await expect.poll(() => page.getByLabel('Business name').inputValue()).toBe('Bloom');
    await box.fill('3');
    await page.getByRole('button', { name: 'Save settings' }).click();
    await see('Saved.');
    await go('lists', 'Lists');
    await go('settings', 'Settings');
    await expect.poll(() => box.inputValue()).toBe('3');
    await box.fill('');
    await page.getByRole('button', { name: 'Save settings' }).click();
    await see('Saved.');
    await go('lists', 'Lists');
    await go('settings', 'Settings');
    await expect.poll(() => page.getByLabel('Business name').inputValue()).toBe('Bloom');
    expect(await box.inputValue()).toBe('');
    expect(h.errors).toEqual([]);
  });

  it('email health: shown on top of the emails', async () => {
    await h.go('emails', 'Marketing');
    await h.see('Email health, last 30 days');
    await h.see('too few emails to tell');
    await h.shot('email-health');
    expect(h.errors).toEqual([]);
  });

  it('sends an email again to those who did not open it', async () => {
    const { page, go, see } = h;
    const { ctx } = h.app;
    await go('settings', 'Settings');
    await page.getByRole('button', { name: 'Connect mailbox' }).click();
    await page.getByLabel('Email address').fill('hello@bloom.example');
    await page.getByLabel('App password').fill('app-password');
    await page.getByRole('button', { name: 'Connect mailbox' }).click();
    await see(/Sending as hello@bloom.example/);
    const t = createTemplate(ctx, { name: 'Spring', subject: 'Spring', body: 'Hi' });
    const cy = createContact(ctx, { firstName: 'Cy', email: 'cy@mail.example' });
    subscribe(ctx, cy.id, { channel: 'email', basis: 'consent', source: 'form' });
    const mail = { send: () => Promise.resolve({ providerMessageId: 'p' }) };
    await sendEmail(ctx, mail, { contactId: cy.id, templateId: t.id });
    ctx.db.prepare('UPDATE messages SET sent_at = ?').run('2020-01-01T00:00:00.000Z');
    await go(`emails/${t.id}`, 'Spring');
    await page.getByLabel('New subject line').fill('Did you see this?');
    await page.getByRole('button', { name: 'See how many people' }).click();
    await see('It would go to 1 person.');
    await h.shot('send-again');
    await page.getByRole('button', { name: 'Send again', exact: true }).click();
    await see(/Sending again to 1 person/);
    await expect
      .poll(
        () =>
          ctx.db.prepare("SELECT subject FROM messages WHERE status = 'sent' ORDER BY id").all(),
        { timeout: 10_000 },
      )
      .toEqual([{ subject: 'Spring' }, { subject: 'Did you see this?' }]);
    await page.getByRole('button', { name: 'See how many people' }).click();
    await see('Nobody to send it to right now.');
    expect(h.errors).toEqual([]);
  });
});
