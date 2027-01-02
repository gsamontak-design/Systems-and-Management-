import { expect, it } from 'vitest';
import { createContact, createUser, listAudit, type ChatModel } from '@sam/core';
import { createBackground } from '../src/connections.js';
import { owner } from './kit.js';

it('shows what left, keeps the strict switch for the owner, and seals a client', async () => {
  const model: ChatModel = {
    name: 'fake',
    chat: () => Promise.resolve({ content: 'Fine.', toolCalls: [] }),
  };
  const { ctx, ok, call } = await owner({ model });
  const signIn = (email: string) => ok('login', { email, password: 'a long password' });
  const admin = createUser(ctx, { email: 'adam@x.example', name: 'Adam', password: 'a long password', role: 'admin' }); // prettier-ignore
  const ann = createContact(ctx, { firstName: 'Zelda', lastName: 'Sealed' });

  expect(await ok('whatLeft')).toMatchObject({ lines: [], aiTimes: 0, owner: true });
  await ok('setNothingLeaves', { on: true });
  expect(await ok('whatLeft')).toMatchObject({ nothingForAi: true });
  expect(await ok('plugState')).toMatchObject({ ai: true, last: null });

  await ok('sealClient', { client: { kind: 'contact', recordId: ann.id } });
  expect(await ok('sealedClients')).toMatchObject([{ name: 'Zelda Sealed', aiMayRead: false }]);
  await ok('contact', { id: ann.id });
  const opened = () => listAudit(ctx, {}).items.filter((a) => a.action === 'sealed.opened').length;
  expect(opened()).toBe(1);

  await signIn(admin.email);
  expect((await call('contact', { id: ann.id })).status).toBe(404);
  expect(JSON.stringify(await ok('contacts', {}))).not.toContain('Zelda');
  expect((await call('setNothingLeaves', { on: false })).status).toBe(403);
  expect(opened()).toBe(1);
  // A whole copy of the data would hold what this person may not see.
  for (const op of ['exportDataNow']) expect((await call(op)).status).toBe(403);
});

it('checks a new bank account and hands out the receipts of the AI', async () => {
  const { ctx, ok, call, raw } = await owner();
  const s = await ok('createSupplier', { supplier: { name: 'Petal Farm', phone: '+44 1' } });
  const bill = (payTo: string) =>
    ok('createBill', { bill: { supplierId: s.id, amount: 10, dueOn: '2026-12-10', payTo } });
  await bill('11112222');
  const changed = await bill('33334444');
  expect((await call('payBill', { id: changed.id })).status).toBe(409);
  const checks = await ok<{ accounts: { id: string }[] }>('paymentChecks');
  const id = checks.accounts[0]?.id;
  await ok('checkAccount', { id, check: { right: true, spokeTo: 'Pat' } });
  await ok('payBill', { id: changed.id });

  await ok('setAiStopped', { stopped: true });
  const r = await ok<{ lines: { said: string; job: string }[] }>('aiReceipts', { period: {} });
  expect(r.lines[0]).toMatchObject({ kind: 'decision', job: 'setAiStopped' });
  const zip = await raw('exportAiReceipts', { period: {} });
  expect(zip.status).toBe(200);
  createUser(ctx, { email: 'adam@x.example', name: 'Adam', password: 'a long password', role: 'admin' }); // prettier-ignore
  await ok('login', { email: 'adam@x.example', password: 'a long password' });
  expect((await call('aiReceipts', { period: {} })).status).toBe(403);
});

it('learns from answers to tickets, and turns an open question into an article', async () => {
  const model: ChatModel = {
    name: 'fake',
    chat: () => Promise.resolve({ content: 'Dear you,\nWe will check.\nRegards', toolCalls: [] }),
  };
  const { ctx, ok, call } = await owner({ model });
  const ann = createContact(ctx, { firstName: 'Zelda', email: 'z@x.example' });
  for (const thing of ['clocks', 'lamps', 'chairs']) {
    const t = await ok('createTicket', {
      ticket: { subject: 'Hi', body: `Do you restore antique ${thing}?`, contactId: ann.id },
    });
    const draft = await ok<{ draft: string; unsure: string | null }>('draftTicketReply', {
      id: t.id,
    });
    expect(draft.unsure).toBe(thing === 'clocks' ? `Do you restore antique clocks?` : null);
    await ok('replyToTicket', {
      id: t.id,
      reply: { body: 'Dear you,\nWe will check.\nWarm wishes' },
    });
  }
  interface Learned {
    ideas: { what: string; rule: string }[];
    examples: unknown[];
    unsure: { ids: string[]; question: string }[];
  }
  const learned = await ok<Learned>('aiLessons');
  expect(learned.ideas).toMatchObject([{ rule: 'End with “Warm wishes”.', times: 3 }]);
  expect(learned.examples).toHaveLength(3);
  await ok('answerLessonIdea', { what: learned.ideas[0]?.what, yes: true });
  await ok('saveAiLesson', { rule: 'Be kind.' });
  const lessons = await ok<{ id: string }[]>('aiLessonsBackTo', { day: '2999-01-01' });
  await ok('deleteAiLesson', { id: lessons[1]?.id });
  const article = await ok('articleForUnsure', { ...learned.unsure[0] });
  expect(article).toMatchObject({ title: 'Do you restore antique clocks?', status: 'draft' });
  await ok('clearAiUnsure', { ids: [] });
  const file = await ok('takeAiAway', { examples: true });
  expect(await ok('bringAi', { file })).toMatchObject({ added: 0 });
  const { examples } = await ok<{ examples: { id: string }[] }>('aiLessons');
  await ok('deleteAiExample', { id: examples[0]?.id });
  expect(await ok('forgetAiCustomer', { contactId: ann.id })).toEqual({ forgotten: 2 });
  expect((await call('bringAi', { file: {} })).status).toBe(400);
});

it('rehearses in the background', async () => {
  const model: ChatModel = {
    name: 'fake',
    chat: () => Promise.resolve({ content: '{"found":false,"words":[]}', toolCalls: [] }),
  };
  const { ctx, ok } = await owner({ model });
  const t = await ok('createTicket', { ticket: { subject: 'Hi', body: 'Is there parking?' } });
  await ok('replyToTicket', { id: t.id, reply: { body: 'Yes, behind the shop.' } });
  const days = { from: '2020-01-01', to: '2999-01-01' };
  expect(await ok('startRehearsal', days)).toEqual({ questions: 1 });
  const bg = createBackground(ctx, { model: null, chatModel: model });
  await bg.runJob('rehearsal');
  expect(await ok('rehearsal')).toMatchObject({ waiting: 0, left: 1 });
  expect(await ok('retestRehearsal')).toBe(true);
  await ok('stopRehearsal');
  expect(await ok('saveAiTopics', { topics: { only: true, on: [] } })).toEqual(
    await ok('aiTopics'),
  );
  expect((await ok<{ waiting: number }>('rehearsal')).waiting).toBe(0);
});
