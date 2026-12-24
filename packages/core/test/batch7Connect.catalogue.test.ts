import { expect, it } from 'vitest';
import { createInboundWebhook, listConnectables, suggestMapping } from '../src/index.js';
import { makeCtx } from './helpers.js';

it('names the apps people look for, and says how sure SAM is of each', () => {
  const ctx = makeCtx();
  const all = listConnectables(ctx);
  expect(new Set(all.map((c) => c.name)).size).toBe(all.length);
  const named = all.filter((c) => c.steps !== undefined);
  expect(named.length).toBeGreaterThanOrEqual(20);
  for (const c of named) {
    if (c.proof === 'maker') expect(c.help, c.name).toMatch(/^https:\/\//);
  }
  expect(all.find((c) => c.id === 'teams')?.text).toContain('only once a day');
  const zapier = () => listConnectables(ctx).find((c) => c.id === 'zapier');
  expect(zapier()).toMatchObject({ on: false, proof: 'maker' });
  createInboundWebhook(ctx, { name: 'Zapier (people)', eventType: 'zapier.received', easy: true });
  expect(zapier()?.on).toBe(true);
});

it('knows the columns of Google Contacts, Outlook and Calendly', () => {
  expect(
    suggestMapping([
      'First Name',
      'Last Name',
      'E-mail 1 - Value',
      'Phone 1 - Value',
      'Organization Name',
    ]),
  ).toEqual({
    'First Name': 'firstName',
    'Last Name': 'lastName',
    'E-mail 1 - Value': 'email',
    'Phone 1 - Value': 'phone',
    'Organization Name': 'company',
  });
  expect(suggestMapping(['Invitee First Name', 'Invitee Email', 'E-mail Address'])).toEqual({
    'Invitee First Name': 'firstName',
    'Invitee Email': 'email',
    'E-mail Address': 'ignore',
  });
});
