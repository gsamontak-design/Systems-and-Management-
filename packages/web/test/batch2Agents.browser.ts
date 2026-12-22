import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createContact, listTasks, updateContact, type ChatModel, type ChatReply } from '@sam/core';
import { startHarness, type Harness } from './harness.js';

const call = (name: string, args: unknown): ChatReply => ({
  content: '',
  toolCalls: [{ id: name, name, arguments: args }],
});
const say = (content: string): ChatReply => ({ content, toolCalls: [] });
let script: ChatReply[] = [];
let shown = '';
const model: ChatModel = {
  name: 'fake',
  chat: async (messages) => {
    shown = messages.map((m) => m.content).join('\n');
    // Long enough for the screen to say it is working.
    await new Promise((r) => setTimeout(r, 300));
    return script.shift() ?? say('Nothing more to do.');
  },
};
const shop = fileURLToPath(new URL('../../core/test/batch2Agents.fakeApp.ts', import.meta.url));

let h: Harness;
beforeAll(async () => {
  h = await startHarness({ model });
  createContact(h.app.ctx, { firstName: 'Ann', lastName: 'Lee', email: 'ann@mail.example' });
}, 120_000);
afterAll(() => h.close());

const button = (name: string | RegExp) => h.page.getByRole('button', { name, exact: true });
const tab = (name: string) =>
  h.page
    .getByRole('navigation', { name: 'Sections' })
    .getByRole('link', { name, exact: true })
    .click();
const finished = () => h.page.getByText('Finished').first().waitFor({ timeout: 15_000 });

it('starts from a ready-made agent, runs it, answers it and edits its notes', async () => {
  const { page, nav, see, shot, app } = h;
  await nav('Automations');
  await tab('AI agents');
  await see('No agents yet');
  await shot('agents-library');
  await button('Start from Lead sorter').click();
  await page.getByLabel('Agent name').fill('Morning leads');
  await page.getByLabel(/Contacts it may change/).fill('3');
  await shot('agents-form');
  await button('Save agent').click();
  await page.getByRole('heading', { name: 'Morning leads' }).waitFor();
  await see('It has not run yet.');

  script = [
    call('new_contacts', { days: 2 }),
    call('update_contact', { contact: 'ann@mail.example', stage: 'opportunity' }),
    call('create_task', { title: 'Call the most promising ones today', contact: 'Ann Lee' }),
    call('create_deal', { name: 'Big one' }),
    call('save_note', { note: 'Looked at the contacts added this week' }),
    say('Call Ann first: she is new.'),
  ];
  await button('Run now').click();
  await see('Working…');
  await finished();
  await see('Call Ann first: she is new.');
  await see('Looked up new contacts');
  await see('Kept a note');
  expect(listTasks(app.ctx, {}).items.map((t) => t.title)).toEqual([
    'Call the most promising ones today',
  ]);
  expect(await page.getByLabel('Its notes').inputValue()).toBe(
    'Looked at the contacts added this week',
  );
  await shot('agents-results');

  await page.getByRole('link', { name: 'Answer it in Approvals' }).click();
  await see('AI agent “Morning leads”');
  await shot('agents-approvals');
  await button('Approve').click();
  await see('Nothing is waiting.');
  await h.go('agents', 'AI agents');
  await page.getByRole('link', { name: 'Morning leads' }).click();
  await see('You said yes');
  await page.getByLabel('Its notes').fill('Ann is a friend of ours');
  await button('Save notes').click();
  await page.waitForTimeout(400);
  await button('Run now').click();
  await see('Working…');
  await see('Nothing more to do.');
  expect(shown).toContain('Ann is a friend of ours');
});

it('shows what an agent changed as made by AI, and undoes it', async () => {
  const { page, go, see } = h;
  await go('ai', 'AI control');
  await button('Show what would be undone').click();
  await see('AI agent “Morning leads”');
  await button(/^Undo \d+ AI change/)
    .first()
    .click();
  await see(/^Undone: 1 change/);
  await page.waitForTimeout(100);
});

it('keeps the way you do a job, and rules for every tool', async () => {
  const { page, go, see, shot } = h;
  await go('ai-skills', 'AI skills');
  await button('New skill').click();
  await page.getByLabel('Name of the skill').fill('Refunds');
  await page.getByLabel('Use it for').fill('a customer asks for a refund or a return');
  await page.getByLabel('How you do it').fill('Offer an exchange first.');
  await button('Save skill').click();
  await see('Offer an exchange first.');
  await button('Change Refunds').click();
  await page.getByLabel('How you do it').fill('Always offer an exchange first.');
  await button('Save skill').click();
  await see('Always offer an exchange first.');
  await shot('agents-skills');

  await tab('What the AI may do');
  const rule = (name: string) => page.getByLabel(`Rule for ${name}`, { exact: true });
  await rule('Draft invoices').waitFor();
  expect(await rule('Draft invoices').getByRole('option').count()).toBe(2);
  expect(await rule('Add tasks').getByRole('option').count()).toBe(3);
  await rule('Open deals').selectOption('never');
  await page.waitForTimeout(400);
  await shot('agents-rules');
  await go('agents', 'AI agents');
  await button('New agent').click();
  const deals = page.getByLabel(/^Open deals/);
  await deals.waitFor();
  expect(await deals.textContent()).toContain('Switched off for all AI');
  await tab('AI skills');
  await button('Delete Refunds').click();
  await see('No skills yet.');
});

it('connects another app, warns what leaves this computer, and asks before using it', async () => {
  const { page, go, see, shot } = h;
  await go('ai-apps', 'Connected apps');
  await see('What the AI sends to a connected app leaves this computer.');
  await button('Connect an app').click();
  await page.getByLabel('App name').fill('My Shop');
  await page.getByLabel('Its address').fill('https://192.168.1.4/mcp');
  await button('Connect').click();
  await page.getByRole('alert').first().waitFor();
  await page.getByLabel('Where it is').selectOption('program');
  await page.getByLabel('Program to run').fill(process.execPath);
  await page.getByLabel('What to give it, one part per line').fill(`${shop}\nstdio`);
  await shot('agents-connect');
  await button('Connect').click();
  await see('list orders');
  await shot('agents-app');
  const options = page.getByLabel('Rule for refund order').getByRole('option');
  expect(await options.count()).toBe(2);

  await go('agents', 'AI agents');
  await button('New agent').click();
  await page.getByLabel('Agent name').fill('Order watcher');
  await page.getByLabel('Its goal, in your own words').fill('Look at the newest orders.');
  await page.getByLabel('My Shop: list orders').selectOption('ask');
  await page.getByRole('checkbox', { name: 'Morning leads' }).check();
  await button('Save agent').click();
  await page.getByRole('heading', { name: 'Order watcher' }).waitFor();
  script = [call('my_shop_list_orders', { day: 'Monday' }), say('I asked for the orders.')];
  await button('Run now').click();
  await see('I asked for the orders.');
  await page.getByRole('link', { name: 'Answer it in Approvals' }).click();
  await see('Use “list orders” in My Shop, sending day: Monday');
  await button('Approve').click();
  await see('Nothing is waiting.');
  await go('agents', 'AI agents');
  await page.getByRole('link', { name: 'Order watcher' }).click();
  await see('Order 1001 for tulips on Monday');

  // One agent gives work to another.
  script = [
    call('hand_over', { agent: 'Morning leads', work: 'Look at the newest contacts' }),
    say('Nobody new.'),
    say('Handed it over.'),
  ];
  await button('Run now').click();
  await see('Handed it over.');
  await see('Gave work to Morning leads');
  await shot('agents-together');
  await tab('Connected apps');
  await button('Disconnect My Shop').click();
  await see('No apps connected.');
});

it('uses a named agent in an automation, and will not delete it there', async () => {
  const { page, nav, go, see, shot, app } = h;
  await nav('Automations');
  await page.getByRole('button', { name: 'New automation' }).click();
  await page.getByLabel('Name').fill('Welcome by agent');
  await page.getByLabel('Starts').selectOption('contact.created');
  await page.getByRole('button', { name: 'AI agent: work towards a goal' }).click();
  await page.getByLabel('Which agent').selectOption({ label: 'Order watcher' });
  await see('It works on the person this automation runs for');
  await shot('agents-step');
  await page.getByRole('button', { name: 'Done' }).click();
  await page.getByRole('button', { name: 'Create draft' }).click();
  await page.getByRole('button', { name: 'Switch on' }).click();
  await page.getByRole('button', { name: 'Pause' }).waitFor();
  script = [say('Zed is welcome.')];
  const zed = createContact(app.ctx, { firstName: 'Zed', email: 'zed@mail.example' });
  updateContact(app.ctx, zed.id, { lastName: 'Ray' });
  await page.waitForTimeout(2500);
  await go('agents', 'AI agents');
  await page.getByRole('link', { name: 'Order watcher' }).click();
  await see('by an automation');
  await see('Zed is welcome.');
  await button('Delete agent').click();
  await see('is still used in the automation “Welcome by agent”');
  expect(shown).toContain('zed@mail.example');
});

it('fits a phone, and shows no errors', async () => {
  const { page, go, shot, errors } = h;
  await page.setViewportSize({ width: 390, height: 844 });
  await go('agents', 'AI agents');
  await button('New agent').click();
  await shot('agents-phone');
  await go('ai-rules', 'What the AI may do');
  await shot('agents-rules-phone');
  expect(errors).toEqual([]);
});
