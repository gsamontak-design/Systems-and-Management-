import { expect, it } from 'vitest';
import {
  createContact,
  createRecord,
  createUser,
  defineObject,
  getUser,
  setUserAccess,
  type ChatModel,
} from '@sam/core';
import { mayUse } from '../src/limited.js';
import { OPERATIONS } from '../src/api.js';
import { owner } from './kit.js';

function fake() {
  const box: { answer: unknown } = { answer: {} };
  const model: ChatModel = {
    name: 'fake',
    // Answers later, like a real one: the person's view of the records must still be there.
    chat: () =>
      new Promise((done) => {
        setTimeout(() => {
          done({ content: JSON.stringify(box.answer) } as never);
        }, 5);
      }),
  };
  return { model, box };
}
const vehicles = {
  about: 'custom:vehicle',
  measure: 'count',
  field: '',
  groupBy: 'custom.make',
  period: 'all_time',
  compare: false,
  only: [{ field: 'contact', value: 'Theirs' }],
  missing: '',
};

it('makes reports from words on what each person may see', async () => {
  const { model, box } = fake();
  const { ctx, ok, call } = await owner({ model });
  defineObject(ctx, {
    key: 'vehicle',
    label: 'Vehicle',
    plural: 'Vehicles',
    fields: [{ key: 'make', label: 'Make', type: 'text' }],
  });
  const kim = createUser(ctx, {
    name: 'Kim',
    email: 'kim@bloom.example',
    role: 'staff',
    password: 'correct horse battery',
  });
  const mine = createContact(ctx, { firstName: 'Mine', ownerId: kim.id });
  const theirs = createContact(ctx, { firstName: 'Theirs' });
  createRecord(ctx, 'vehicle', { name: 'A', contactId: mine.id, values: { make: 'Ford' } });
  createRecord(ctx, 'vehicle', { name: 'B', contactId: theirs.id, values: { make: 'Kia' } });
  box.answer = vehicles;
  const question = { question: 'Vehicles by make of Theirs' };

  const r = await ok<{ definition: object; leftOut: string[] }>('askForReport', question);
  expect(r.leftOut).toEqual([]);
  expect(await ok('report', { definition: r.definition })).toMatchObject({ total: 1 });
  expect(await ok('reportValues', { object: 'custom:vehicle', field: 'custom.make' })).toEqual([
    'Ford',
    'Kia',
  ]);
  expect(await ok('numberAlerts')).toEqual({ on: true, alerts: [] });
  await ok('setNumberAlerts', { on: false });
  expect(await ok('numberAlerts')).toMatchObject({ on: false });

  setUserAccess(ctx, kim.id, { sees: 'own', team: null });
  const limited = getUser(ctx, kim.id);
  const may = (op: string) => mayUse(limited, op, OPERATIONS[op] as never);
  expect(['askForReport', 'reportValues', 'explainCampaign'].map(may)).toEqual([true, true, true]);
  expect(['setNumberAlerts', 'createPlannedCampaign'].map(may)).toEqual([false, false]);
  expect(
    (await call('login', { email: 'kim@bloom.example', password: 'correct horse battery' })).status,
  ).toBe(200);
  // The name of someone else's customer is not known to Kim's report.
  const asKim = await ok<{ definition: object; leftOut: string[] }>('askForReport', question);
  expect(asKim.leftOut).toHaveLength(1);
  expect(asKim.definition).not.toHaveProperty('where');
  expect(await ok('reportValues', { object: 'custom:vehicle', field: 'custom.make' })).toEqual([
    'Ford',
  ]);
});

it('plans a campaign and explains one', async () => {
  const { model, box } = fake();
  const { ok, call } = await owner({ model });
  box.answer = {
    name: 'Spring',
    emails: [{ subject: 'Hello', body: 'Hi', day: 0 }],
    page: { title: 'Spring', description: '', text: 'We dig.', points: [] },
    posts: [],
  };
  const plan = await ok<{ name: string; emails: object[]; page: object }>('planCampaign', {
    plan: { goal: 'More garden work', emails: 1, posts: 0 },
  });
  const c = await ok<{ id: string }>('createPlannedCampaign', {
    plan: { ...plan, warnings: undefined, startsOn: '2030-01-01', posts: [] },
  });
  expect(await ok('campaignAdvice', { id: c.id })).toMatchObject({ facts: [] });
  expect(await ok('explainCampaign', { id: c.id })).toMatchObject({ sentences: [] });
  const none = await owner();
  expect(
    (await none.call('planCampaign', { plan: { goal: 'More work' } })).body.error?.message,
  ).toBe('The local AI is not set up yet');
  expect((await call('campaignAdvice', { id: 'nope' })).status).toBe(404);
});
