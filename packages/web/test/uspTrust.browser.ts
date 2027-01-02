import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createBill,
  createContact,
  createSupplier,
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

it('stops a bill with another bank account until somebody called', async () => {
  const { app, go, page, see, shot } = h;
  const s = createSupplier(app.ctx, { name: 'Petal Farm', phone: '+44 20 7946 0000' });
  const bill = { supplierId: s.id, amount: 100, dueOn: '2027-12-10' };
  createBill(app.ctx, { ...bill, payTo: '11112222' });
  createBill(app.ctx, { ...bill, payTo: '33334444' });
  await go('bills', 'Bills to pay');
  await see('New bank account: call first');
  expect(await page.getByRole('button', { name: 'Mark as paid' }).count()).toBe(1);
  await go('payment-shield', 'Payment shield');
  await see('+44 20 7946 0000');
  await shot('usp-shield');
  await page.getByLabel('Who did you speak to?').fill('Pat');
  await page.getByRole('button', { name: 'They say it is right' }).click();
  await see('No new bank accounts to check.');
});

it('shows the sealed log of the AI', async () => {
  const { go, page, see, shot } = h;
  await go('ai-receipts', 'AI receipts');
  await see(/all in order/);
  await shot('usp-receipts');
  const file = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Make the report' }).click();
  expect((await file).suggestedFilename()).toBe('ai-receipts.zip');
});
