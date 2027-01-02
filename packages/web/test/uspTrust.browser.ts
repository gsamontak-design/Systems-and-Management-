import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createContact,
  listSealed,
  listUsers,
  nothingLeaves,
  noteWayOut,
  type ChatModel,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

/** Proof of what left this computer, the strict switch and sealed clients. */
let h: Harness;
const model: ChatModel = {
  name: 'fake',
  chat: () => Promise.resolve({ content: 'Fine.', toolCalls: [] }),
};
beforeAll(async () => {
  h = await startHarness({ model });
}, 120_000);
afterAll(async () => {
  expect(h.errors).toEqual([]);
  await h.close();
});

it('lists what left and refuses outside AI with one switch', async () => {
  const { app, go, page, see, shot } = h;
  noteWayOut('api.cloudflare.com', 'Checking the relay', false);
  await go('what-left', 'What left this Mac');
  await see('Checking the relay');
  await see(/Nothing went to an AI outside this Mac/);
  await page.getByRole('button', { name: 'Let nothing leave for AI' }).click();
  await page.getByRole('button', { name: 'Allow outside AI again' }).waitFor();
  expect(nothingLeaves(app.ctx)).toBe(true);
  await see('Prove it: pull the plug');
  await shot('usp-what-left');
});

it('seals a client', async () => {
  const { app, go, page, see, shot } = h;
  createContact(app.ctx, { firstName: 'Vera', lastName: 'Quiet' });
  await go('sealed', 'Sealed clients');
  await page.getByLabel('Person', { exact: true }).selectOption({ label: 'Vera Quiet' });
  await page.getByRole('button', { name: 'Seal', exact: true }).click();
  await see('Only you see this. No AI may read it.');
  const me = listUsers(app.ctx)[0];
  expect(me === undefined ? [] : listSealed(app.ctx, me)).toHaveLength(1);
  await shot('usp-sealed');
});
