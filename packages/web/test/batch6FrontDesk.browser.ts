import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  answerChats,
  type ChatModel,
  answerTexts,
  connectApp,
  builtInActions,
  createArticle,
  createBookingPage,
  createContact,
  createWorkflow,
  getWorkflow,
  listUsers,
  createDeal,
  publishBookingPages,
  saveAgent,
  receiveFromVisitor,
  receiveSms,
  saveAiAnswers,
  saveSettings,
  saveSmsAccount,
  setArticlePublished,
  takeTextsIn,
} from '@sam/core';
import { fakeAi, fakeTexts, scripted, shopFetch } from '../../core/test/batch6FrontDesk.fakes.js';
import { connectRelay } from './batch5Relay.kit.js';
import { startHarness, type Harness } from './harness.js';

/** The AI at the front desk: questions to visitors, texts, and what follows from them. */
let h: Harness;

const ai = fakeAi((system, user) =>
  system.includes('make an automation better')
    ? { summary: 'You can turn the two waits into one.' }
    : user.startsWith('List up to 8')
      ? { words: [] }
      : system.includes('The visitor was asked a question')
        ? { kind: 'answer', short: '', lead: 'A wedding, how lovely.' }
        : user.includes('deliver')
          ? { found: true, usedTexts: [1], answer: 'We deliver every weekday.' }
          : { found: false, usedTexts: [], answer: '' },
);
const texts = fakeTexts();
const shop = shopFetch();
/** The shop, and the relay on this computer; nothing further away. */
const near: typeof fetch = (input, init) => {
  const { hostname } = new URL(input instanceof Request ? input.url : input);
  return hostname === 'localhost'
    ? shop.fetch(input, init)
    : hostname === '127.0.0.1'
      ? fetch(input, init)
      : Promise.reject(new Error('no internet in tests'));
};
/** What Ask SAM's model answers next; everything else goes to `ai`. */
let chat = scripted();
const model: ChatModel = {
  name: 'fake',
  chat: (messages, options) =>
    (options?.tools === undefined || options.maxTokens === 1 ? ai : chat).model.chat(
      messages,
      options,
    ),
};

let n = 0;
async function visitor(chat: string, text: string, extra: Record<string, unknown> = {}) {
  const { ctx } = h.app;
  receiveFromVisitor(
    ctx,
    { chat, text, secret: 's'.repeat(43), ...extra },
    { key: `v${String(n++)}`, at: new Date() },
  );
  await answerChats(ctx, ai.model);
}
async function texter(text: string) {
  const { ctx } = h.app;
  receiveSms(ctx, { from: '+15551239999', text, key: `t${String(n++)}` });
  takeTextsIn(ctx);
  await answerTexts(ctx, ai.model, texts);
}
/** Nothing on a phone may be wider than the phone. */
async function fitsPhone(hash: string, heading: string, shot: string) {
  await h.page.setViewportSize({ width: 390, height: 800 });
  await h.go(hash, heading);
  await h.page.waitForTimeout(300);
  await h.shot(shot);
  const wide = await h.page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(wide).toBeLessThanOrEqual(1);
  await h.page.setViewportSize({ width: 1400, height: 900 });
}

beforeAll(async () => {
  h = await startHarness({ model, deps: { fetch: near } });
  const { ctx } = h.app;
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
  const a = createArticle(ctx, { title: 'Delivery', body: 'We deliver every weekday.' });
  setArticlePublished(ctx, a.id, true);
  createBookingPage(ctx, { title: 'Wedding talk', durationMinutes: 30 });
  createContact(ctx, { firstName: 'Tess', phone: '+15551239999' });
  saveAiAnswers(ctx, { on: true, mode: 'auto', translate: false }, { isOwner: true });
  takeTextsIn(ctx);
}, 120_000);

afterAll(async () => {
  await h.close();
}, 60_000);

describe('questions to website visitors', () => {
  it('are written and switched on', async () => {
    await h.go('ai-answers', 'AI answers');
    await h.page.getByRole('button', { name: 'Add a question' }).click();
    await h.page.getByLabel('What the AI asks, question 1').fill('What is it for?');
    await h.page.getByRole('button', { name: 'Add a question' }).click();
    await h.page.getByLabel('What the AI asks, question 2').fill('How many guests?');
    await h.page.getByLabel('A good answer to question 2').selectOption('least');
    await h.page.getByLabel('Number for question 2').fill('lots');
    await h.page
      .getByLabel('What a good fit is offered')
      .selectOption({ label: 'Free times of “Wedding talk”' });
    await h.page.getByLabel('Ask new visitors these questions').check();
    await h.page.getByRole('button', { name: 'Save questions' }).click();
    await h.see(/type a number for what a good answer is/);
    await h.page.getByLabel('Number for question 2').fill('20');
    await h.page.getByRole('button', { name: 'Save questions' }).click();
    await h.see('Questions saved.');
    await h.shot('e-700-settings');
  });

  it('end in answers on the chat, and a task', async () => {
    await visitor('c1', 'Hello', { email: 'ann@lee.example', name: 'Ann Lee' });
    await visitor('c1', 'A wedding');
    await visitor('c1', '40');
    await h.go('chats/c1', /Ann/);
    await h.see('Answers to your questions');
    await h.see('Good fit');
    await h.see('2 of 2 answered');
    await h.shot('e-700-chat');
    await h.nav('Tasks');
    await h.see(/Good fit: Ann Lee answered your questions/);
    await fitsPhone('ai-answers', 'AI answers', 'e-700-phone');
  });
});

describe('texts', () => {
  it('are switched on for each channel', async () => {
    await h.go('ai-answers', 'AI answers');
    await h.see(/Connect Twilio in Settings/);
    saveSmsAccount(h.app.ctx, {
      provider: 'twilio',
      accountSid: `AC${'a'.repeat(32)}`,
      authToken: 'a1'.repeat(16),
      from: '+15550001111',
    });
    await h.page.getByLabel('Answer texts by itself').check();
    await h.page.getByLabel('Most answers in one conversation').selectOption('2');
    await h.page.getByRole('button', { name: 'Save text answers' }).click();
    await h.see('Text answers saved.');
  });

  it('show what the AI answered and from what, and can be taken over', async () => {
    await texter('Do you deliver?');
    expect(texts.sent.at(-1)?.text).toBe('AI assistant of Bloom: We deliver every weekday.');
    await h.nav('Tasks');
    await h.go('ai-answers', 'AI answers');
    await h.see('Answers sent: 1. Passed to a person: 0. Marked wrong: 0.');
    await h.shot('e-701-settings');
    await h.page.getByRole('link', { name: 'Do you deliver?' }).first().click();
    await h.see('The AI in this conversation');
    await h.see(/From: Delivery\./);
    await h.page.getByRole('button', { name: 'This answer was wrong' }).click();
    await h.see('It was right after all');
    await h.page.getByRole('button', { name: 'Take over from the AI' }).click();
    await h.see('Your team has this conversation, so the AI stays quiet here.');
    await h.page.getByRole('button', { name: 'Let the AI answer again' }).click();
    await h.see(/The AI may answer the next message by itself/);
    await texter('Can I talk to a person?');
    await h.go('inbox', 'Team inbox');
    await h.page
      .getByRole('link', { name: /Tess|Do you deliver/ })
      .first()
      .click();
    await h.see('They asked for a person, so the AI stays quiet here.');
    await h.shot('e-701-conversation');
  });
});

it('says what could be better about an automation, and puts a change in', async () => {
  const wait = (id: string, next: string) =>
    ({ id, type: 'wait', duration: { hours: 1 }, next }) as const;
  const wf = createWorkflow(h.app.ctx, builtInActions(), {
    name: 'Slow hello',
    definition: {
      trigger: { type: 'manual' },
      entry: 'w',
      nodes: [
        wait('w', 'v'),
        wait('v', 'n'),
        { id: 'n', type: 'action', action: 'notify_team', params: { message: 'Hi' }, next: null },
      ],
    },
  });
  await h.go(`automations/${wf.id}`, 'Slow hello');
  await h.page.getByRole('button', { name: 'Look it over' }).click();
  await h.see('Two waits come right after each other. One wait does the same.');
  await h.see('You can turn the two waits into one.');
  await h.page.getByText('See the change').click();
  await h.shot('e-709');
  await h.page.getByRole('button', { name: 'Use this change' }).click();
  await h.see('The change is in the steps now. Look it over and save it.');
  expect(getWorkflow(h.app.ctx, wf.id).version).toBe(1);
  await h.page.getByRole('button', { name: 'Save changes' }).click();
  await h.page.getByRole('button', { name: 'Saved' }).waitFor();
  expect(getWorkflow(h.app.ctx, wf.id).definition.nodes).toHaveLength(2);
});

it('lets Ask SAM use a connected app after showing what is sent', async () => {
  const { ctx } = h.app;
  const boss = listUsers(ctx)[0];
  if (boss === undefined) throw new Error('nobody here');
  await connectApp(ctx, shop, { name: 'Shop', url: 'http://localhost/mcp' }, boss);
  chat = scripted(['shop_list_orders', { day: 'Monday' }]);
  await h.go('ask', 'Ask SAM');
  await h.page.getByLabel('Ask SAM', { exact: true }).fill('Show the shop orders of Monday');
  await h.page.getByRole('button', { name: 'Send' }).click();
  await h.page.getByLabel('Use “list orders” in Shop, sending day: Monday').waitFor();
  expect(shop.used).toEqual([]);
  await h.page.getByRole('button', { name: 'Do it' }).click();
  await h.see(/Order 1001 for tulips on Monday/);
  expect(shop.used).toEqual(['list_orders']);
  await h.shot('e-586');
});

it('answers a plain question at once, and times the AI', async () => {
  chat = scripted();
  await h.go('ask', 'Ask SAM');
  await h.page.getByLabel('Ask SAM', { exact: true }).fill('How many open deals do I have?');
  await h.page.getByRole('button', { name: 'Send' }).click();
  await h.see('No deals are open.');
  await h.go('ai-chat', 'AI chat');
  await h.page.getByRole('button', { name: 'Measure now' }).click();
  await h.see('One short answer after that');
  await h.page.getByRole('button', { name: 'Measure again' }).waitFor();
  await h.shot('e-582');
  await fitsPhone('ai-chat', 'AI chat', 'e-582-phone');
});

it('prepares questions for AI search, and finds the names in a pasted answer', async () => {
  createDeal(h.app.ctx, { name: 'Lee wedding', competitor: 'Petal Co' });
  await h.go('found', 'Being found online');
  await h.page.getByLabel('Your trade, in one or two words').fill('florist');
  await h.page.getByLabel('Your town').fill('Leeds');
  await h.page.getByRole('button', { name: 'Prepare the usual questions' }).click();
  await h.see('5 questions added.');
  await h.page.getByRole('button', { name: 'Write down an answer' }).first().click();
  const link = h.page.getByRole('link', { name: 'Copy the question and open ChatGPT' });
  expect(await link.getAttribute('href')).toBe('https://chatgpt.com/');
  await h.page.getByLabel(/^Asked/).selectOption('Google');
  expect(
    await h.page
      .getByRole('link', { name: 'Copy the question and open Google' })
      .getAttribute('href'),
  ).toContain('q=Who%20is%20a%20good%20florist%20in%20Leeds');
  await h.page.getByLabel(/^Paste the whole answer/).fill('Many like Petal Co. and BLOOM.');
  await h.page.getByRole('button', { name: 'Look for names' }).click();
  await h.see('The answer names you. It also names Petal Co. Check it, then save.');
  await h.shot('e-273');
  await fitsPhone('found', 'Being found online', 'e-273-phone');
  await h.page.getByRole('button', { name: 'Write down an answer' }).first().click();
  await h.page.getByLabel(/^Paste the whole answer/).fill('Bloom');
  await h.page.getByRole('button', { name: 'Look for names' }).click();
  await h.see(/It names no rival SAM knows of/);
  await h.page.getByRole('button', { name: 'Save answer' }).click();
  await h.see('1 (100%)');
});

it('gives an agent a table, and asks what to do with it at the end', async () => {
  const { id } = saveAgent(h.app.ctx, {
    name: 'Buyer',
    goal: 'Keep track of what suppliers answer.',
  });
  await h.go(`agents/${id}`, 'Buyer');
  await h.page.getByRole('button', { name: 'Give it a table' }).click();
  await h.page.getByLabel('Name of the table').fill('Suppliers');
  await h.page.getByLabel('Its columns, with a comma between them').fill('Supplier, Answer');
  await h.page.getByRole('button', { name: 'Make this table' }).click();
  await h.see('Supplier, Answer · 0 of at most 100 rows');
  // Asked at once, without opening the page again.
  await h.page.getByLabel(/^Also delete the tables it keeps/).waitFor();
  chat = scripted(
    ['save_my_row', { table: 'Suppliers', column: 'supplier', value: 'Rose Bros' }],
    'Noted.',
  );
  await h.page.getByRole('button', { name: 'Run now' }).click();
  await h.see('Added “Rose Bros” in its table “Suppliers”');
  await h.see(/1 of at most 100 rows/);
  await h.page.getByLabel('Most rows in Suppliers').fill('20');
  await h.page.getByRole('button', { name: 'Save limit' }).click();
  await h.see(/of at most 20 rows/);
  await h.shot('e-708');
  await fitsPhone(`agents/${id}`, 'Buyer', 'e-708-phone');
  await h.page.getByRole('link', { name: 'Suppliers' }).click();
  await h.page.locator('h1').filter({ hasText: 'Suppliers' }).waitFor();
  await h.see('Rose Bros');
  await h.go(`agents/${id}`, 'Buyer');
  await h.page.getByLabel(/^Also delete the tables it keeps/).check();
  await h.page.getByRole('button', { name: 'Delete agent' }).click();
  await h.page.getByRole('heading', { name: 'Ready-made agents' }).waitFor();
  await h.go('tables', 'Tables');
  await h.see('No tables yet.');
});

it('explains how to speak with a connected AI app', async () => {
  await h.go('signin', 'Your sign-in');
  await h.page.getByText('Speaking with it').first().click();
  await h.see(/“In SAM, what is overdue\?”/);
});

it('reads the public pages as an assistant would', async () => {
  const { ctx } = h.app;
  const { relay } = await connectRelay(ctx);
  try {
    await publishBookingPages(ctx, near);
    await h.go('ai-visitors', 'AI visitors');
    await h.page.getByRole('button', { name: 'Read my pages now' }).click();
    await h.see('It says what can be booked, and where, in a form programs understand.');
    await h.see(/free times are readable as plain text/);
    await h.see('It is closed. Open the front door and allow reading facts, if you want this.');
    await h.shot('e-710');
  } finally {
    relay.close();
  }
});

it('had no errors in the browser', () => {
  expect(h.errors).toEqual([]);
});
