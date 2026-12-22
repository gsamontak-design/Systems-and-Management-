import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  actorFor,
  builtInActions,
  createContact,
  createDeal,
  createUser,
  createWorkflow,
  enrollContact,
  getEnrollment,
  getWorkflow,
  listWorkflows,
  requestWorkflowCheck,
  saveSettings,
  setWorkflowStatus,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

let h: Harness;
beforeAll(async () => {
  h = await startHarness({
    deps: {
      // A pretend Discord; everything else just says ok.
      fetch: (url) => {
        const path = url as string;
        const said = [
          {
            id: '5',
            type: 0,
            content: 'Hello',
            author: { id: '7', username: 'ann', global_name: 'Ann' },
          },
        ];
        return Promise.resolve(
          path.startsWith('https://discord.com/api/')
            ? Response.json(path.includes('/messages') ? said : { id: '1', name: 'help' })
            : new Response('ok'),
        );
      },
      openLive: () => Promise.resolve({ send: () => undefined, close: () => undefined }),
    },
    model: {
      name: 'fake',
      chat: () =>
        Promise.resolve({
          content: JSON.stringify({
            explanation: 'The deal has no stage called “Ofer”.',
            change: true,
            settings: { stage: 'Proposal' },
          }),
          toolCalls: [],
        }),
    },
  });
}, 120_000);
afterAll(async () => {
  await h.close();
});

const byName = (name: string) => {
  const wf = listWorkflows(h.app.ctx).find((w) => w.name === name);
  if (wf === undefined) throw new Error(`no automation called ${name}`);
  return getWorkflow(h.app.ctx, wf.id);
};

describe('more for automations', () => {
  it('offers many ready-made ones, switched off until you turn them on', async () => {
    const { page, see } = h;
    await h.nav('Automations');
    await page.getByRole('button', { name: 'New automation' }).click();
    await page.getByText(/Or start from a ready-made automation/).click();
    await page.getByRole('button', { name: 'Use “Wake up stuck deals”' }).click();
    await page.getByRole('button', { name: 'Create draft' }).click();
    await see('Version 1');
    expect(byName('Wake up stuck deals').status).toBe('draft');
  });

  it('starts only when a detail fits, and often enough', async () => {
    const { page, see } = h;
    await page.getByLabel('Starts').selectOption('page.viewed');
    await page.getByRole('button', { name: 'Only when…' }).click();
    await see('Fill in what the “Only when” detail should be.');
    await page.getByLabel('Detail 1', { exact: true }).selectOption({ label: 'Web address' });
    await page.getByLabel('Value for detail 1').fill('/prices');
    await page.getByLabel('Only once it has happened several times').check();
    await page.getByLabel('Times', { exact: true }).fill('2');
    await h.shot('start-rules');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await see('Version 2');
    expect(byName('Wake up stuck deals').definition.trigger).toMatchObject({
      eventType: 'page.viewed',
      rules: [{ field: 'url', op: 'contains', compare: '/prices' }],
      atLeast: { times: 2, withinDays: 7 },
    });
  });

  it('compares two versions in plain words', async () => {
    const { page, see } = h;
    await page.getByRole('button', { name: 'Compare', exact: true }).click();
    await see('When page.viewed happens 2 times in 7 days, if url contains /prices');
    await page.getByRole('columnheader', { name: 'Version 1' }).waitFor();
    await h.shot('compare-versions');
  });

  it('keeps notes and groups on the canvas', async () => {
    const { page, see } = h;
    await page.getByRole('button', { name: 'Sticky note' }).click();
    await page.getByLabel('What the note says').fill('Ask Mia before you change this');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.locator('.box-action').first().click();
    await page.getByLabel('Group on the canvas').selectOption('new');
    await page.locator('.flow-frame span').click();
    await page.getByLabel('Name of the group').fill('Sales calls');
    await h.shot('notes-and-groups');
    await page.getByRole('button', { name: 'Done' }).click();
    const start = await page.locator('.flow-frame').boundingBox();
    if (start === null) throw new Error('no frame');
    await page.mouse.move(start.x + 20, start.y + start.height - 10);
    await page.mouse.down();
    await page.mouse.move(start.x + 80, start.y + start.height + 38, { steps: 5 });
    await page.mouse.up();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await see('Version 3');
    const def = byName('Wake up stuck deals').definition;
    expect(def.notes).toMatchObject([{ text: 'Ask Mia before you change this' }]);
    expect(def.groups).toMatchObject([{ name: 'Sales calls', steps: [def.nodes[0]?.id] }]);
    expect(def.nodes[0]?.ui?.x).toBeGreaterThan(10);
    expect(h.errors).toEqual([]);
  });

  it('has a colleague look at an automation before it runs', async () => {
    const { page, see } = h;
    const { ctx } = h.app;
    await h.go('approvals', 'Approvals');
    await page.getByLabel('A colleague looks at an automation before it runs').check();
    await see('No automation is waiting.');
    const ann = createUser(ctx, {
      email: 'ann@bloom.example',
      name: 'Ann',
      role: 'admin',
      password: 'correct horse battery',
    });
    const wf = createWorkflow({ ...ctx, actor: actorFor(ann) }, builtInActions(), {
      name: 'Thank Ann’s customers',
      definition: {
        trigger: { type: 'manual' },
        entry: 'a',
        nodes: [
          { id: 'a', type: 'action', action: 'add_note', params: { text: 'Thanks' }, next: null },
        ],
      },
    });
    requestWorkflowCheck(ctx, ann, wf.id, 'First one, please look');
    await h.nav('Automations');
    await h.go('approvals', 'Approvals');
    await h.shot('automation-checks');
    await page.getByRole('link', { name: 'Thank Ann’s customers' }).click();
    await see('Waiting for a look');
    await page.getByRole('button', { name: 'Switch on', exact: true }).click();
    await see(/A colleague has to look at this automation/);
    await h.shot('automation-look');
    await page.getByRole('button', { name: 'Yes, it can run' }).click();
    await see('Sam said yes.');
    await page.getByRole('button', { name: 'Switch on', exact: true }).click();
    await page.getByRole('button', { name: 'Pause' }).waitFor();
    // Sam's own change waits, and the older version keeps running.
    await page.getByLabel('Name', { exact: true }).fill('Thank customers');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await see('Version 1 keeps running until version 2 has its yes.');
    await page.getByRole('button', { name: 'Ask for a look' }).click();
    await see('Someone who did not work on it has to answer.');
    await h.go('approvals', 'Approvals');
    await page.getByLabel('A colleague looks at an automation before it runs').uncheck();
    await page.getByText('What runs now keeps running when you turn this on.').waitFor();
    expect(h.errors).toEqual([]);
  });

  it('moves an automation over from the practice copy', async () => {
    const { page, see } = h;
    h.app.practice.start();
    await page.goto(`${h.app.url}/practice/#/automations`);
    await see('Every automation here is the same as in the real SAM.');
    await page.getByRole('link', { name: 'Wake up stuck deals' }).click();
    await page.getByRole('button', { name: 'Sticky note' }).waitFor();
    await page.locator('.box-action').first().click();
    await page.getByLabel('Label on the canvas (optional)').fill('Ring them');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.goto(`${h.app.url}/practice/#/automations`);
    await page.getByRole('button', { name: 'Look at “Wake up stuck deals”' }).click();
    await page.getByRole('cell', { name: 'Ring them' }).first().waitFor();
    await h.shot('move-to-real');
    await page.getByRole('button', { name: 'Move it over' }).click();
    await see('The real “Wake up stuck deals” has your changes now.');
    expect(byName('Wake up stuck deals').definition.nodes[0]?.label).toBe('Ring them');
    await page.goto(`${h.app.url}/#/automations`);
    h.app.practice.end();
    expect(h.errors).toEqual([]);
  });

  it('explains a failed step with AI and proposes a fix you accept', async () => {
    const { page, see } = h;
    const { ctx, background } = h.app;
    const wf = createWorkflow(ctx, background.registry, {
      name: 'Move the deal',
      definition: {
        trigger: { type: 'manual' },
        entry: 'a',
        nodes: [
          { id: 'a', type: 'action', action: 'move_deal', params: { stage: 'Ofer' }, next: null },
        ],
      },
    });
    setWorkflowStatus(ctx, background.registry, wf.id, 'active');
    const ivy = createContact(ctx, { firstName: 'Ivy', email: 'ivy@mail.example' });
    createDeal(ctx, { name: 'Ivy’s garden', contactId: ivy.id });
    const run = enrollContact(ctx, wf.id, ivy.id);
    // The two waits before a step counts as failed.
    for (let i = 0; i < 100 && getEnrollment(ctx, run.id).status === 'active'; i++) {
      ctx.db.prepare("UPDATE enrollments SET wake_at = '2020-01-01T00:00:00.000Z'").run();
      await page.waitForTimeout(100);
    }
    await h.go(`automations/${wf.id}`, 'Move the deal');
    await page.getByRole('button', { name: 'Steps for Ivy' }).click();
    await page.getByRole('button', { name: 'Explain and fix with AI' }).click();
    await see('The deal has no stage called “Ofer”.');
    await page.getByRole('cell', { name: 'Proposal' }).waitFor();
    await h.shot('fix-with-ai');
    await page.getByRole('button', { name: 'Use this fix' }).click();
    await see('It is in the step now.');
    expect(getWorkflow(ctx, wf.id).version).toBe(1);
    await page.getByRole('button', { name: 'Save changes' }).click();
    await see('Version 2');
    expect(getWorkflow(ctx, wf.id).definition.nodes[0]).toMatchObject({
      params: { stage: 'Proposal' },
    });
    expect(h.errors).toEqual([]);
  });

  it('chooses between accounts of an app by rule', async () => {
    const { page, see } = h;
    await h.go('settings', 'Settings');
    await page.getByRole('button', { name: 'Connect Slack' }).click();
    await page.getByLabel('Slack webhook link').fill('https://hooks.slack.com/services/one');
    await page.getByRole('button', { name: 'Save Slack' }).click();
    await page.getByRole('button', { name: 'Add another Slack account' }).click();
    await page.getByLabel('What you call this account').fill('Leeds office');
    await page
      .getByLabel('Slack webhook link for this account')
      .fill('https://hooks.slack.com/services/two');
    await page.getByRole('button', { name: 'Save this account' }).click();
    await page.getByRole('button', { name: 'Remove Leeds office' }).waitFor();
    await h.shot('more-accounts');
    await h.nav('Automations');
    await page.getByRole('button', { name: 'New automation' }).click();
    await page.getByLabel('Name').fill('Tell the right office');
    await page.getByRole('button', { name: 'Slack: post a message' }).click();
    await page.getByLabel('message *').fill('New: {{fullName}}');
    await page.getByLabel('Choose the account for each person').check();
    await page.getByLabel('Look at').fill('{{lastName}}');
    await page.getByLabel('Value for account 1').fill('Leeds');
    await page.getByLabel('Account 1', { exact: true }).selectOption({ label: 'Leeds office' });
    await h.shot('account-rule');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Create draft' }).click();
    await see('Version 1');
    expect(byName('Tell the right office').definition.nodes[0]).toMatchObject({
      params: { login: { value: '{{lastName}}', rules: [{ op: 'equals', compare: 'Leeds' }] } },
    });
    expect(h.errors).toEqual([]);
  });

  it('makes a PDF layout and uses it in a step', async () => {
    const { page, see } = h;
    saveSettings(h.app.ctx, {
      businessName: 'Bloom',
      fromName: 'Sam',
      fromEmail: 'sam@bloom.example',
      postalAddress: '1 High Street',
    });
    await h.go('pdf-layouts', 'PDF layouts');
    await see('No PDF layouts yet.');
    await page.getByRole('button', { name: 'New PDF layout' }).click();
    await page.getByLabel('Layout name').fill('Welcome letter');
    await page.getByLabel('Heading').fill('Welcome, {{firstName}}');
    await page.getByLabel('Text', { exact: true }).fill('# Next\nWe call you this week.');
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'See how it looks' }).click();
    expect((await download).suggestedFilename()).toBe('Welcome letter.pdf');
    await h.shot('pdf-layout');
    await page.getByRole('button', { name: 'Save layout' }).click();
    await page.getByRole('button', { name: 'Change Welcome letter' }).waitFor();
    await h.nav('Automations');
    await page.getByRole('button', { name: 'New automation' }).click();
    await page.getByLabel('Name').fill('Send the letter');
    await page.getByRole('button', { name: 'Make a PDF' }).click();
    await page.getByLabel('PDF layout *').selectOption({ label: 'Welcome letter' });
    await page.getByLabel(/^Name of the file/).fill('Letter for {{firstName}}');
    await h.shot('pdf-step');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Create draft' }).click();
    await see('Version 1');
    expect(byName('Send the letter').definition.nodes[0]).toMatchObject({
      action: 'make_pdf',
      params: { fileName: 'Letter for {{firstName}}' },
    });
    expect(h.errors).toEqual([]);
  });

  it('reads a Discord channel and keeps a live link', async () => {
    const { page, see } = h;
    const { background } = h.app;
    await h.go('settings', 'Settings');
    await page.getByLabel('Token of your Discord bot').fill('t'.repeat(40));
    await page.getByRole('button', { name: 'Connect the Discord bot' }).click();
    await page
      .getByLabel('Link of a Discord channel')
      .fill('https://discord.com/channels/111111111111111111/222222222222222222');
    await page.getByRole('button', { name: 'Read this channel' }).click();
    await see('not read yet');
    await background.runJob('discord');
    await page.getByRole('button', { name: 'Add a live link' }).click();
    await page.getByLabel('Name of the link').fill('Shop orders');
    await page.getByLabel(/^Live address/).fill('wss://live.example.com/orders?key=hush');
    await page.getByLabel(/^Where the email address is/).fill('customer.email');
    await page.getByRole('button', { name: 'Save live link' }).click();
    await page.getByRole('button', { name: 'Turn on Shop orders' }).click();
    await page.getByRole('button', { name: 'Turn off Shop orders' }).waitFor();
    await background.runJob('live');
    await h.nav('Automations');
    await h.go('settings', 'Settings');
    await see(/last read/);
    await see(/wss:\/\/live\.example\.com · 0 used/);
    expect(await page.getByText('hush').count()).toBe(0);
    await h.shot('live-starts');
    await page.setViewportSize({ width: 390, height: 800 });
    await h.shot('live-starts-phone');
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.getByRole('button', { name: 'Stop reading #help' }).click();
    await page.getByRole('button', { name: 'Stop reading #help' }).waitFor({ state: 'detached' });
    expect(h.errors).toEqual([]);
  });
});
