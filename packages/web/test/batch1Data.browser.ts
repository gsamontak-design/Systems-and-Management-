import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  aiStopped,
  applyChanges,
  createCompany,
  createContact,
  createDeal,
  createTask,
  createTemplate,
  createTicket,
  createWorkflow,
  defineCustomField,
  enrollContact,
  ensureDefaultPipeline,
  getContact,
  getDeal,
  listContacts,
  listCustomFields,
  listUsers,
  setWorkflowStatus,
  updateContact,
  type ChatModel,
  type Ctx,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

const model: ChatModel = {
  name: 'fake',
  chat: () => Promise.resolve({ content: 'Your tulips are ready, come by!', toolCalls: [] }),
};

let h: Harness;
/** What an outside AI app does. */
let ai: Ctx;
beforeAll(async () => {
  h = await startHarness({ model });
  ai = { ...h.app.ctx, ai: 'Claude', actor: { kind: 'mcp', id: 'claude', name: 'Claude' } };
}, 120_000);
afterAll(() => h.close());

const button = (name: string | RegExp) => h.page.getByRole('button', { name });
const gone = (text: string | RegExp) =>
  h.page.getByText(text).first().waitFor({ state: 'hidden', timeout: 10_000 });

it('marks what the AI made, in lists and on the record', async () => {
  const { app, go, page, see } = h;
  const mia = createContact(ai, { firstName: 'Mia', email: 'mia@mail.example' });
  createTask(ai, { title: 'Call Mia', contactId: mia.id });
  const co = createCompany(ai, { name: 'Mia Ltd' });
  const deal = createDeal(ai, { name: 'Mia deal', pipelineId: ensureDefaultPipeline(app.ctx).id });
  const ticket = createTicket(ai, { subject: 'Late order', channel: 'manual' });
  createContact(app.ctx, { firstName: 'Bo', email: 'bo@mail.example' });
  for (const [hash, title] of [
    ['contacts', 'Contacts'],
    ['companies', 'Companies'],
    ['deals', 'Deals'],
    ['tasks', 'Tasks'],
    ['tickets', 'Support'],
  ] as const) {
    await go(hash, title);
    await see('Made by AI');
    expect(await page.getByText('Made by AI').count()).toBe(1);
  }
  for (const [hash, title] of [
    [`contacts/${mia.id}`, 'Mia'],
    [`companies/${co.id}`, 'Mia Ltd'],
    [`deals/${deal.id}`, 'Mia deal'],
    [`tickets/${ticket.id}`, /Late order/],
  ] as const) {
    await go(hash, title);
    await see('Made by Claude');
  }
  expect(h.errors).toEqual([]);
});

it('labels records one by one and in bulk, and filters lists by label', async () => {
  const { app, go, page, see } = h;
  const lee = createContact(app.ctx, { firstName: 'Lee', email: 'lee@mail.example' });
  await go(`contacts/${lee.id}`, 'Lee');
  await page.getByLabel('New label').fill('VIP');
  await button('Add label').click();
  await button('Take off label VIP').waitFor();
  await h.shot('b-contact-label');
  await go('contacts', 'Contacts');
  await page.getByLabel('Pick everyone shown').check();
  await page.getByLabel('Label for the picked ones').fill('Spring');
  await button('Add label').click();
  await see(/^Changed 3\./);
  await h.shot('b-contacts-bulk');
  await page.getByLabel('Label', { exact: true }).selectOption('VIP');
  await page.getByRole('link', { name: 'Bo' }).waitFor({ state: 'hidden' });
  await page.getByRole('link', { name: 'Lee' }).waitFor();
  await go(`contacts/${lee.id}`, 'Lee');
  await button('Take off label VIP').click();
  await button('Take off label VIP').waitFor({ state: 'hidden' });
  expect(getContact(app.ctx, lee.id).labels).toEqual(['Spring']);

  await go('companies', 'Companies');
  await page.getByLabel('Pick Mia Ltd').check();
  await page.getByLabel('Label for the picked ones').fill('Trade');
  await button('Add label').click();
  await see(/^Changed 1\./);
  await button('Take label off').click();
  await page.getByLabel('Label', { exact: true }).waitFor({ state: 'hidden' });

  await go('deals', 'Deals');
  await page.getByLabel('Pick Mia deal').check();
  await page.getByLabel('Label for the picked ones').fill('Rush');
  await button('Add label').click();
  await see(/^Changed 1\./);
  await page.getByLabel('Label', { exact: true }).selectOption('Rush');
  await page.getByRole('link', { name: 'Mia deal' }).waitFor();
  await h.shot('b-deals-label');

  await go('lists', 'Lists');
  await button('New list').click();
  await page.getByLabel('List name').fill('Spring people');
  await page.getByLabel('Field 1').selectOption({ label: 'Label' });
  await page.getByLabel('Value 1').fill('spring');
  await button('Preview').click();
  await see(/3 people match/);
  expect(h.errors).toEqual([]);
});

it('scores the data and puts records right from the list', async () => {
  const { app, go, page, see } = h;
  const typo = createContact(app.ctx, { firstName: 'Ty', email: 'ty@gmial.com' });
  const bare = createContact(app.ctx, { firstName: 'Nomail', phone: '+44 20 7946 0958' });
  const deal = createDeal(app.ctx, {
    name: 'No amount',
    pipelineId: ensureDefaultPipeline(app.ctx).id,
  });
  await go('quality', 'Data quality');
  await see('out of 100');
  await button(/^Looks wrong: 1 contacts/).click();
  await see('The email ending looks mistyped');
  await h.shot('b-quality');
  await page.locator('input[aria-label="Right value for Ty"][value="ty@gmail.com"]').waitFor();
  await page.getByLabel('Right value for Ty').first().press('Enter');
  await gone('The email ending looks mistyped');
  expect(getContact(app.ctx, typo.id).email).toBe('ty@gmail.com');

  await button(/^No email: 1 contacts/).click();
  await page.getByLabel('Email for Nomail').fill('no@mail.example');
  await page.getByLabel('Email for Nomail').press('Enter');
  await see('All put right.');
  expect(getContact(app.ctx, bare.id).email).toBe('no@mail.example');

  await button(/^No amount: \d+ open deals/).click();
  await page.getByLabel('Amount for No amount').fill('12.5');
  await page.getByLabel('Amount for No amount').press('Enter');
  await page.getByLabel('Amount for No amount').waitFor({ state: 'hidden' });
  expect(getDeal(app.ctx, deal.id).amountCents).toBe(1250);

  const me = listUsers(app.ctx)[0]?.id ?? '';
  await button(/^No owner: \d+ contacts/).click();
  await page.getByLabel('Pick all shown').check();
  await page.getByLabel('New owner').selectOption(me);
  await button('Give them this owner').click();
  await see('All put right.');
  expect(getContact(app.ctx, bare.id).ownerId).toBe(me);
  expect(h.errors).toEqual([]);
});

it('merges a whole list of duplicates, keeping the chosen ones', async () => {
  const { app, go, page, see } = h;
  const same = (name: string, phone: string) =>
    [1, 2].map((n) =>
      createContact(app.ctx, {
        firstName: name,
        email: `${name.toLowerCase()}${String(n)}@mail.example`,
        phone,
      }),
    );
  const [ana1, ana2] = same('Anabel', '+44 20 7946 0101');
  const [zed1, zed2] = same('Zed', '+44 20 7946 0102');
  createCompany(app.ctx, { name: 'Petal Shop' });
  createCompany(app.ctx, { name: 'Petal Shop' });
  await go('duplicates', 'Duplicates');
  await page.getByLabel(/^Keep Anabel, anabel2/).check();
  await page.getByLabel('Pick all groups of people').check();
  await h.shot('b-duplicates');
  await button('Merge 2 picked groups').click();
  await see('Merged 2.');
  const left = listContacts(app.ctx, { limit: 100 }).items.map((c) => c.id);
  expect([ana1, ana2, zed1, zed2].map((c) => left.includes(c?.id ?? ''))).toEqual([
    false,
    true,
    true,
    false,
  ]);
  await button('Merge into Petal Shop').click();
  await see('No duplicate companies found.');
  expect(h.errors).toEqual([]);
});

it('shows where a field is used before it is changed or deleted', async () => {
  const { app, go, page, see } = h;
  const field = defineCustomField(app.ctx, {
    objectType: 'contact',
    key: 'flower',
    label: 'Flower',
    type: 'select',
    options: ['Rose', 'Tulip'],
  });
  defineCustomField(app.ctx, { objectType: 'contact', key: 'pet', label: 'Pet', type: 'text' });
  createTemplate(app.ctx, { name: 'Bouquet news', subject: 'Hi', body: 'Your {{custom.flower}}' });
  await go('fields', 'Fields');
  await button('Change or delete Flower').click();
  await see('Bouquet news');
  await see('Take it out of the places above first.');
  await h.shot('b-field-uses');
  await page
    .locator('section')
    .filter({ hasText: 'Where is this used?' })
    .getByLabel('Field name')
    .fill('Favourite flower');
  await button('Save field').click();
  await button('Change or delete Favourite flower').waitFor();
  expect(listCustomFields(app.ctx, 'contact').find((f) => f.id === field.id)?.label).toBe(
    'Favourite flower',
  );
  await button('Change or delete Pet').click();
  await button('Delete field').click();
  await button('Yes, delete it').click();
  await button('Change or delete Pet').waitFor({ state: 'hidden' });
  expect(h.errors).toEqual([]);
});

it('undoes AI changes, keeping what a person changed afterwards', async () => {
  const { app, go, page, see } = h;
  const user = listUsers(app.ctx)[0];
  if (user === undefined) throw new Error('no owner');
  const sam: Ctx = { ...app.ctx, actor: { kind: 'user', id: user.id, name: user.name } };
  const ola = createContact(sam, { firstName: 'Ola', email: 'ola@mail.example' });
  applyChanges(sam, [
    {
      tool: 'update_contact',
      args: { contact: 'ola@mail.example', firstName: 'Olaf', lastName: 'Snow' },
    },
  ]);
  updateContact(sam, ola.id, { lastName: 'Berg' });
  await go('ai', 'AI control');
  await button('Show what would be undone').click();
  await see('Will be put back');
  await see('Stays as it is');
  await see('Made by AI in this period');
  await h.shot('b-undo');
  await button('Undo 1 AI change').click();
  await see(/^Undone: 1 change\./);
  expect(getContact(app.ctx, ola.id)).toMatchObject({ firstName: 'Ola', lastName: 'Berg' });

  applyChanges(sam, [
    { tool: 'update_contact', args: { contact: 'ola@mail.example', firstName: 'Olga' } },
  ]);
  await go(`contacts/${ola.id}`, 'Olga Berg');
  await button("Undo the AI's change to First name").first().click();
  await see('Yes, undo it');
  await h.shot('b-undo-one');
  await button('Yes, undo it').click();
  await page.locator('h1').filter({ hasText: 'Ola Berg' }).waitFor();
  expect(h.errors).toEqual([]);
});

it('holds an AI message until someone has read it, and says so on the step', async () => {
  const { app, go, page, see } = h;
  const registry = app.background.registry;
  const wf = createWorkflow(app.ctx, registry, {
    name: 'Tulip texts',
    definition: {
      trigger: { type: 'manual' },
      entry: 'w',
      nodes: [
        { id: 'w', type: 'action', action: 'ai_write', params: { instructions: 'x' }, next: 's' },
        {
          id: 's',
          type: 'action',
          action: 'send_sms',
          params: { text: '{{steps.w.text}}' },
          next: null,
        },
      ],
    },
  });
  setWorkflowStatus(app.ctx, registry, wf.id, 'active');
  const kim = createContact(app.ctx, { firstName: 'Kim', phone: '+44 20 7946 0123' });
  enrollContact(app.ctx, wf.id, kim.id);
  await go(`automations/${wf.id}`, 'Tulip texts');
  await see('AI text: waits for your OK');
  await page.getByText('AI text: waits for your OK').click();
  await see(/waits under Approvals until someone reads it/);
  await h.shot('b-ai-step');
  await page.getByLabel('Send without a person reading it').check();
  await see('AI text: sent unread');
  await page.getByLabel('Send without a person reading it').uncheck();
  await see('AI text: waits for your OK');
  await page.waitForTimeout(1500);
  await go('approvals', 'Approvals');
  await see(/The AI wrote part of this text message to Kim/);
  await see('Your tulips are ready, come by!');
  await h.shot('b-approval');
  await button('Yes').click();
  await see('No automation is waiting.');
  expect(h.errors).toEqual([]);
});

it('stops all AI with one button and brings it back with one', async () => {
  const { app, go, page, see } = h;
  await go('settings', 'Settings');
  await button('Switch off all AI').click();
  await see(/All AI has been switched off since .*, by Sam/);
  expect(aiStopped(app.ctx)?.by).toBe('Sam');
  await go('contacts', 'Contacts');
  await see(/All AI has been switched off/);
  await go('ask', 'Ask SAM');
  await page.getByRole('link', { name: 'See more' }).click();
  await page.locator('h1').filter({ hasText: 'AI control' }).waitFor();
  await h.shot('b-ai-stopped');
  await button('Turn AI back on').click();
  await button('Switch off all AI').waitFor();
  await gone(/All AI has been switched off/);
  expect(aiStopped(app.ctx)).toBeNull();
  expect(h.errors).toEqual([]);
});
