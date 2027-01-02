import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createBill,
  createContact,
  aiTopics,
  createArticle,
  createTicket,
  findPromises,
  nightSettings,
  rehearseNext,
  replyToTicket,
  setArticlePublished,
  noteDraft,
  noteSent,
  noteUnsure,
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

it('asks "always do this?", and lets the owner correct and take along what the AI learned', async () => {
  const { app, go, page, see, shot } = h;
  for (const thing of ['roses', 'tulips', 'lilies']) {
    const t = createTicket(app.ctx, { subject: 'Hi', body: `My ${thing} wilted` });
    noteDraft(app.ctx, 'ticket', t.id, 'Hello,\nWe are sorry to hear that.\nRegards');
    noteSent(app.ctx, 'ticket', t.id, 'Hello,\nWe are sorry to hear that.\nThe Bloom team');
  }
  noteUnsure(app.ctx, 'Is there parking?');
  await go('ai-lessons', 'What the AI learned');
  await see('End with “The Bloom team”.');
  await shot('usp-lessons');
  await page.getByRole('button', { name: 'Yes, always' }).click();
  await page.getByLabel('Teach it something').fill('Offer a call.');
  await page.getByRole('button', { name: 'Save lesson' }).click();
  await see('Offer a call.');
  const file = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save the file' }).click();
  expect((await file).suggestedFilename()).toBe('my-ai.json');
  await page.getByRole('button', { name: 'Write an article' }).click();
  await page.locator('h1').filter({ hasText: 'Is there parking?' }).waitFor();
});

it('rehearses on past questions, and keeps a topic for people', async () => {
  const { app, go, page, see, shot } = h;
  const a = createArticle(app.ctx, {
    title: 'When we deliver',
    body: 'We deliver every weekday.',
    category: 'Delivery',
  });
  setArticlePublished(app.ctx, a.id, true);
  const t = createTicket(app.ctx, { subject: 'Hi', body: 'Do you deliver on Monday?' });
  replyToTicket(app.ctx, t.id, { body: 'Yes, every weekday.' });
  await go('rehearsal', 'Rehearsal');
  await page.getByRole('button', { name: 'Start the rehearsal' }).click();
  await see(/0 of \d+ answered/);
  const answer = '{"found":true,"usedTexts":[1],"answer":"We deliver every weekday."}';
  const good: ChatModel = {
    name: 'fake',
    chat: () => Promise.resolve({ content: answer, toolCalls: [] }),
  };
  while (await rehearseNext(app.ctx, good));
  await see('We deliver every weekday.');
  await page.getByRole('button', { name: 'As good' }).first().click();
  await see(/1 of 1 marked/);
  await page.getByLabel(/Only the topics I switch on here/).click();
  await expect.poll(() => aiTopics(app.ctx).only).toBe(true);
  await page.getByLabel('Delivery by itself').click();
  await expect.poll(() => aiTopics(app.ctx)).toEqual({ only: true, on: ['Delivery'] });
  await shot('usp-rehearsal');
});

it('shows what matters most, asks about promises, and sets up night work', async () => {
  const { app, go, page, see, shot } = h;
  const ann = createContact(app.ctx, { firstName: 'Nora', lastName: 'Bell', email: 'n@x.example' });
  const t = createTicket(app.ctx, { subject: 'Hi', body: "I'll pay on Monday.", contactId: ann.id }); // prettier-ignore
  replyToTicket(app.ctx, t.id, { body: "I'll send the quote tomorrow." });
  findPromises(app.ctx);
  await go('home', 'Home');
  await see('Did you promise this to Nora Bell?');
  await shot('usp-morning');
  await page.getByRole('button', { name: 'Yes, make a task' }).click();
  await go('promises', 'Promises');
  await page.getByRole('button', { name: 'Write a friendly note' }).click();
  expect(await page.getByLabel('Your note').inputValue()).toContain('Hi Nora,');
  await shot('usp-promises');

  await go('our-ways', 'How we do things here');
  await page.getByRole('button', { name: 'Write steps' }).click();
  await page.getByLabel('The work').fill('Open the shop');
  await page.getByLabel('Steps, one on each line').fill('Lights on\nCount the till');
  await page.getByRole('button', { name: 'Save the steps' }).click();
  await page.getByRole('button', { name: 'Make a task of it' }).click();
  await see(/is in your tasks, with its steps/);

  await go('night', 'Night work');
  await page.getByLabel('Work at night').click();
  await expect.poll(() => nightSettings(app.ctx).on).toBe(true);
  await see(/It starts tonight|It waits|It works now/);
  await shot('usp-night');
  await page.getByLabel('Work at night').click();
});
