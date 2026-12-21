import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContact, defineCustomField, listTasks, listWorkflows } from '@sam/core';
import { startHarness, type Harness } from './harness.js';

let h: Harness;
beforeAll(async () => {
  h = await startHarness({
    deps: {
      fetch: () =>
        Promise.resolve(
          new Response('<title>Shop</title><p>Open daily</p>', {
            headers: { 'content-type': 'text/html' },
          }),
        ),
    },
  });
  createContact(h.app.ctx, { email: 'ivy@mail.example', firstName: 'Ivy' });
}, 120_000);
afterAll(async () => {
  await h.close();
});

const saved = (name: string) => {
  const wf = listWorkflows(h.app.ctx).find((w) => w.name === name);
  if (wf === undefined) throw new Error(`${name} was not saved`);
  return wf;
};
const newAutomation = async (name: string) => {
  await h.nav('Automations');
  await h.page.getByRole('button', { name: 'New automation' }).click();
  await h.page.getByLabel('Name').fill(name);
};
const runForIvy = async () => {
  await h.page.getByLabel('Find a contact').fill('ivy');
  await h.page.getByRole('button', { name: 'Ivy', exact: true }).click();
  await h.page.getByRole('button', { name: 'Switch on and run' }).click();
};

describe('automation gaps', () => {
  it('repeats an action for each item in a list', async () => {
    const { page, see } = h;
    await newAutomation('Pack it all');
    await page.getByRole('button', { name: 'Repeat for each item' }).click();
    await see('Choose what “Repeat for each item” should do.');
    await page.getByLabel('The list *').fill('Rose, Fern');
    await page.getByLabel('For each item, do *').selectOption('create_task');
    await page.getByLabel('title *').fill('Pack {{item}} for {{firstName}}');
    await h.shot('repeat-step');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Create draft' }).click();
    await see('Version 1');
    await runForIvy();
    await see('Finished: every step ran.');
    const titles = listTasks(h.app.ctx).items.map((t) => t.title);
    expect(titles.sort()).toEqual(['Pack Fern for Ivy', 'Pack Rose for Ivy']);
    expect(h.errors).toEqual([]);
  });

  it('waits until a date in their record', async () => {
    const { page, see } = h;
    defineCustomField(h.app.ctx, {
      objectType: 'contact',
      key: 'renewal',
      label: 'Renewal',
      type: 'date',
    });
    await newAutomation('Before renewal');
    await page.getByRole('button', { name: 'Wait until a date' }).click();
    await see('Choose the date for “Wait until …”.');
    await page.getByLabel('Which date').selectOption({ label: 'Their Renewal' });
    await page.getByLabel(/^Days after it/).fill('-3');
    await page.getByLabel(/^If it has already passed/).selectOption('leave');
    await h.shot('wait-until-step');
    await see('Wait until 3 days before their renewal');
    await page.getByRole('button', { name: 'Create draft' }).click();
    await expect.poll(() => listWorkflows(h.app.ctx).length).toBe(2);
    expect(saved('Before renewal').definition.nodes[0]).toMatchObject({
      type: 'wait_until',
      field: 'custom.renewal',
      offsetDays: -3,
      ifPassed: 'leave',
    });
    expect(h.errors).toEqual([]);
  });

  it('stops with an error and shows it in the results and the list', async () => {
    const { page, see, nav } = h;
    await newAutomation('Stopper');
    await page.getByRole('button', { name: 'Stop with an error' }).click();
    await page.getByLabel('message *').fill('No budget from {{firstName}}');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Create draft' }).click();
    await see('Version 1');
    await runForIvy();
    await see('1 started, 0 finished, 1 failed.');
    await page
      .getByLabel('What went wrong most')
      .getByText(/No budget from Ivy/)
      .waitFor();
    await h.shot('automation-results');
    await nav('Automations');
    await page.getByRole('row', { name: /Stopper.* 0%/ }).waitFor();
    expect(h.errors).toEqual([]);
  });

  it('copies, downloads and brings back an automation, leaving keys out', async () => {
    const { page, see, go, nav } = h;
    const wf = saved('Stopper');
    await go(`automations/${wf.id}`, 'Stopper');
    await page.getByRole('button', { name: 'Make a copy' }).click();
    await page.locator('h1').filter({ hasText: 'Stopper copy' }).waitFor();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download' }).click();
    expect((await download).suggestedFilename()).toBe('Stopper-copy.json');

    await nav('Automations');
    await page.getByText('Bring in an automation from a file').click();
    const file = page.getByLabel('Automation file');
    await file.setInputFiles({
      name: 'x.json',
      mimeType: 'application/json',
      buffer: Buffer.from('hello'),
    });
    await see('This is not an automation file downloaded from SAM');
    const text = JSON.stringify({
      format: 'sam-automation',
      version: 1,
      name: 'From a friend',
      definition: wf.definition,
      uses: [],
      blanked: ['“X-Key” in the step “Call”'],
    });
    await file.setInputFiles({
      name: 'y.json',
      mimeType: 'application/json',
      buffer: Buffer.from(text),
    });
    await see('Fill in “X-Key” in the step “Call”');
    await h.shot('automation-import');
    expect(saved('From a friend').status).toBe('draft');
    expect(h.errors).toEqual([]);
  });

  it('reads a web page for later steps', async () => {
    const { page, see } = h;
    await newAutomation('Read their site');
    await page.getByRole('button', { name: 'Read a web page' }).click();
    // An address made of numbers, so the test needs no name lookup.
    await page.getByLabel('url *').fill('https://93.184.216.34/');
    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Create draft' }).click();
    await see('Version 1');
    await runForIvy();
    await see('Finished: every step ran.');
    await page.getByRole('button', { name: /^Steps for Ivy/ }).click();
    await see(/title: Shop, text: Open daily/);
    expect(h.errors).toEqual([]);
  });
});
