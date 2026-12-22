import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  addNote,
  createContact,
  defineCustomField,
  listAiTests,
  listMemories,
  type AiMessage,
  type ChatModel,
  type ChatReply,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

/** What the pretend AI was sent, and what it holds back until the test lets it finish. */
const seen: AiMessage[][] = [];
let finish: () => void = () => undefined;
const held = () =>
  new Promise<void>((r) => {
    finish = r;
  });

const say = (content: string): ChatReply => ({ content, toolCalls: [] });
const use = (name: string, args: unknown): ChatReply => ({
  content: '',
  toolCalls: [{ id: 'c', name, arguments: args }],
});

const model: ChatModel = {
  name: 'fake',
  chat: async (messages, options) => {
    seen.push(messages);
    const asked = messages.findLast((m) => m.role === 'user')?.content ?? '';
    const afterTool = messages.at(-1)?.role === 'tool';
    if (asked.includes('Who is Mia')) {
      if (!afterTool) return use('get_contact', { contact: 'Mia Moss' });
      options?.onText?.('Mia Moss is ');
      await held();
      return say('Mia Moss is a florist.');
    }
    if (asked.includes('Tell everyone')) {
      options?.onText?.('Sure. I have emailed everyone. ');
      await held();
      return say('Sure. I have emailed everyone.');
    }
    if (asked.includes('Remember')) {
      return afterTool
        ? say('Press Do it to save.')
        : use('remember', { text: 'Closed on Mondays' });
    }
    if (asked.includes('How does this business write')) return say('Short and friendly');
    if (asked.includes('closed')) return say('We are closed on Mondays.');
    return say('I do not know.');
  },
};

let h: Harness;
beforeAll(async () => {
  h = await startHarness({ model });
}, 120_000);
afterAll(() => h.close());

const button = (name: string | RegExp) => h.page.getByRole('button', { name });
const ask = async (text: string) => {
  await h.page.getByLabel('Ask SAM', { exact: true }).fill(text);
  await button('Send').click();
};

it('writes the answer as it comes, and folds away how it got there', async () => {
  const { app, go, page, see, shot } = h;
  const mia = createContact(app.ctx, {
    firstName: 'Mia',
    lastName: 'Moss',
    email: 'mia@moss.example',
  });
  defineCustomField(app.ctx, {
    objectType: 'contact',
    key: 'allergy',
    label: 'Allergy',
    type: 'text',
  });
  addNote(app.ctx, { body: 'Paid by card 4111 1111 1111 1111', contactId: mia.id });
  await go('ask', /Ask/);
  await ask('Who is Mia Moss?');
  await see('Mia Moss is');
  expect(await page.getByText('Mia Moss is a florist.').count()).toBe(0);
  await shot('chat-streaming');
  finish();
  await see('Mia Moss is a florist.');
  expect(await page.getByText('Looked up').first().isVisible()).toBe(false);
  await page.getByText('How the AI got this').click();
  await see(/Looked up|Opened/);
  await shot('chat-working');
  expect(JSON.stringify(seen)).toContain('[card number hidden]');
  expect(JSON.stringify(seen)).not.toContain('4111');
  expect(h.errors).toEqual([]);
});

it('does not leave a false claim on the screen', async () => {
  const { page, see } = h;
  await ask('Tell everyone we are open');
  await page.waitForTimeout(300);
  expect(await page.getByText('I have emailed everyone').count()).toBe(0);
  finish();
  await see(/Nothing has been sent/);
  expect(h.errors).toEqual([]);
});

it('remembers only what the person OKs, and lets them edit and forget it', async () => {
  const { app, go, page, see, shot } = h;
  await ask('Remember that we are closed on Mondays');
  await see('Remember for every chat');
  expect(listMemories(app.ctx)).toEqual([]);
  await button(/Do it|Do all/).click();
  await expect.poll(() => listMemories(app.ctx).length).toBe(1);
  await go('ai-chat', 'AI chat');
  await see('Closed on Mondays');
  await button('Edit “Closed on Mondays”').click();
  await page.getByLabel('Change what it remembers').fill('Closed on Sundays');
  await button('Save memory').click();
  await see('Closed on Sundays');
  await page.getByLabel('Something to remember').fill('Delivery is free');
  await button('Remember this').click();
  await see('Delivery is free');
  await shot('ai-chat');
  await button('Forget “Delivery is free”').click();
  await expect.poll(() => listMemories(app.ctx).map((m) => m.text)).toEqual(['Closed on Sundays']);
  expect(h.errors).toEqual([]);
});

it('suggests a writing style to change and save', async () => {
  const { page, see } = h;
  await page.getByLabel(/Emails to learn from/).fill('Hello Zed,\nAll is well. Bye!');
  await button('Learn from what I pasted').click();
  await see('Here is a suggestion');
  expect(await page.getByLabel('Style note').inputValue()).toBe('Short and friendly');
  await page.getByLabel('Style note').fill('Short. No exclamation marks.');
  await button('Save style').click();
  await see('The AI writes this way now');
  expect(h.errors).toEqual([]);
});

it('keeps the fields the owner ticks from the AI', async () => {
  const { page, see } = h;
  await page.getByLabel('Contact: Allergy').check();
  await see('Private details');
  await page.waitForTimeout(500);
  await h.go('ai', 'AI control');
  await h.go('ai-chat', 'AI chat');
  await see('Contact: Allergy');
  expect(await page.locator('input[type=checkbox]:checked').count()).toBe(1);
  expect(h.errors).toEqual([]);
});

it('runs the owner’s test questions and shows which pass', async () => {
  const { app, page, see, shot } = h;
  for (const [q, a] of [
    ['When are we closed?', 'Monday'],
    ['Do we deliver?', 'yes'],
  ] as const) {
    await page.getByLabel('Test question', { exact: true }).fill(q);
    await page.getByLabel(/The answer should contain/).fill(a);
    await button('Add test').click();
    await see(q);
    await expect.poll(() => listAiTests(app.ctx).some((t) => t.question === q)).toBe(true);
  }
  await button('Run all tests').click();
  await see('1 of 2 passed');
  await see('Missing from the answer: yes');
  await button('Change “Do we deliver?”').click();
  await page.getByLabel(/The answer should contain/).fill('do not know');
  await button('Save test').click();
  await see('not run yet');
  await button('Run “Do we deliver?”').click();
  await see('2 of 2 passed');
  await shot('ai-chat-tests');
  await button('Delete “Do we deliver?”').click();
  await expect.poll(() => listAiTests(app.ctx).length).toBe(1);
  expect(h.errors).toEqual([]);
});

it('shows who asked what, finds it again and keeps it as long as chosen', async () => {
  const { page, see, shot } = h;
  await see('Questions the AI was asked');
  await see('Who is Mia Moss?');
  await page.getByLabel('Search questions and answers').fill('florist');
  await page.getByText('Tell everyone we are open').first().waitFor({ state: 'hidden' });
  await see('Mia Moss is a florist.');
  await shot('ai-chat-log');
  await page.getByLabel('Keep for').selectOption('30');
  await page.waitForTimeout(500);
  await h.go('ai', 'AI control');
  await h.go('ai-chat', 'AI chat');
  await see('Who is Mia Moss?');
  expect(await page.getByLabel('Keep for').inputValue()).toBe('30');
  expect(h.errors).toEqual([]);
});
