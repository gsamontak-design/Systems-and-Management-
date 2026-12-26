import { describe, expect, it } from 'vitest';
import {
  createArticle,
  receiveSms,
  saveSmsAccount,
  setArticlePublished,
  takeTextsIn,
  type OutgoingSms,
} from '@sam/core';
import { createBackground } from '../src/connections.js';
import { fakeAi, scripted, shopFetch } from '../../core/test/batch6FrontDesk.fakes.js';
import { owner, teammate } from './kit.js';

const ACCOUNT = {
  provider: 'twilio' as const,
  accountSid: `AC${'a'.repeat(32)}`,
  authToken: 'a1'.repeat(16),
  from: '+15550001111',
};
const QUESTIONS = {
  on: true,
  questions: [{ ask: 'How many guests?', rule: 'least', value: '20' }],
  bookingPage: null,
};

describe('the questions to visitors', () => {
  it('are read by the team and switched on by the owner only', async () => {
    const { ctx, ok, call, base } = await owner();
    expect(await ok('chatQuestions')).toMatchObject({ on: false, most: 5, isOwner: true });
    const admin = await teammate(ctx, base, 'admin');
    expect(await admin('saveChatQuestions', { settings: QUESTIONS })).toBe(403);
    expect(await admin('saveChatQuestions', { settings: { ...QUESTIONS, on: false } })).toBe(200);
    expect(await ok('saveChatQuestions', { settings: QUESTIONS })).toEqual(QUESTIONS);
    const bad = await call('saveChatQuestions', { settings: { ...QUESTIONS, questions: [] } });
    expect(bad.body.error?.message).toContain('write at least one question');
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('saveChatQuestions', { settings: QUESTIONS })).toBe(403);
    expect(await staff('chatQuestions')).toBe(200);
  });
});

describe('answers to texts', () => {
  it('are sent in the background, seen in the inbox, and handed over', async () => {
    const ai = fakeAi((_s, user) =>
      user.startsWith('List up to 8')
        ? { words: [] }
        : { found: true, usedTexts: [1], answer: 'We deliver every weekday.' },
    );
    const { ctx, ok, call, base } = await owner({ model: ai.model });
    expect(await ok('textAnswers')).toMatchObject({ sms: false, connected: false, hasModel: true });
    saveSmsAccount(ctx, ACCOUNT);
    const a = createArticle(ctx, { title: 'Delivery', body: 'We deliver every weekday.' });
    setArticlePublished(ctx, a.id, true);
    const settings = { sms: true, whatsapp: false, most: 3 };
    const admin = await teammate(ctx, base, 'admin');
    expect(await admin('saveTextAnswers', { settings })).toBe(403);
    await ok('saveTextAnswers', { settings });
    await ok('createContact', { contact: { firstName: 'Tess', phone: '+15551239999' } });
    takeTextsIn(ctx);
    receiveSms(ctx, { from: '+15551239999', text: 'Do you deliver?', key: 'm1' });
    takeTextsIn(ctx);

    const sent: OutgoingSms[] = [];
    const background = createBackground(ctx, {
      model: null,
      chatModel: ai.model,
      onError: (_job, error) => {
        throw error as Error;
      },
      deps: {
        makeSms: () => ({
          send: (m: OutgoingSms) => {
            sent.push(m);
            return Promise.resolve({ providerMessageId: 'SM1' });
          },
        }),
        fetch: () => Promise.reject(new Error('no internet in tests')),
      },
    });
    await background.runJob('texts');
    expect(sent.map((m) => m.text)).toEqual([
      expect.stringMatching(/^AI assistant of .+: We deliver every weekday\.$/),
    ]);

    const inbox = await ok<{ items: { id: string }[] }>('inbox', {});
    const id = inbox.items[0]?.id ?? '';
    const ai1 = await ok<{ handover: null; answers: { id: string }[] }>('textAi', { id });
    expect(ai1.answers).toHaveLength(1);
    expect(await ok('markTextAnswer', { id: ai1.answers[0]?.id ?? '', wrong: true })).toMatchObject(
      { wrong: true },
    );
    await ok('takeOverText', { id });
    expect(await ok('textAi', { id })).toMatchObject({ handover: { why: 'team' } });
    await ok('giveTextToAi', { id });
    expect(await ok('textAi', { id })).toMatchObject({ handover: null });
    expect(await ok('textAnswerResults', { days: 7 })).toMatchObject({ sent: 1, wrong: 1 });
    expect((await call('textAnswerResults', { days: 0 })).status).toBe(400);
  });
});

it('looks an automation over, and lets the AI sum it up', async () => {
  const ai = fakeAi(() => ({ summary: 'You can turn the two waits into one.' }));
  const { ctx, ok, call, base } = await owner({ model: ai.model });
  const wait = (id: string, next: string) => ({ id, type: 'wait', duration: { hours: 1 }, next });
  const tell = { id: 'n', type: 'action', action: 'notify_team', params: { message: 'Hi' } };
  const { id } = await ok<{ id: string }>('createWorkflow', {
    name: 'Slow',
    definition: {
      trigger: { type: 'manual' },
      entry: 'w',
      nodes: [wait('w', 'v'), wait('v', 'n'), { ...tell, next: null }],
    },
  });
  expect(await ok('reviewAutomation', { id })).toMatchObject({
    hasModel: true,
    findings: [{ kind: 'two_waits', after: { nodes: [{ id: 'w' }, { id: 'n' }] } }],
  });
  expect(await ok('sumUpReview', { id })).toEqual({
    summary: 'You can turn the two waits into one.',
  });
  expect((await call('reviewAutomation', { id: 'nope' })).status).toBe(404);
  const viewer = await teammate(ctx, base, 'viewer');
  expect(await viewer('reviewAutomation', { id })).toBe(403);
});

it('lets Ask SAM use a connected app, for people who may send things out', async () => {
  const net = shopFetch();
  const uses: [string, unknown] = ['shop_list_orders', { day: 'Monday' }];
  const ai = scripted('', uses, uses, uses);
  const { ctx, ok, base } = await owner({ model: ai.model, fetch: net.fetch });
  await ok('connectApp', { app: { name: 'Shop', url: 'http://localhost/mcp' } });
  expect(await ok('aiWarm')).toEqual({ warming: true });
  const a = await ok<{ changes: { tool: string; args: unknown }[] }>('ask', { request: 'Orders?' });
  expect(a.changes).toEqual([
    expect.objectContaining({ summary: 'Use “list orders” in Shop, sending day: Monday' }),
  ]);
  const changes = a.changes.map(({ tool, args }) => ({ tool, args }));
  const staff = await teammate(ctx, base, 'staff');
  expect(await staff('applyChanges', { changes })).toBe(403);
  expect(net.used).toEqual([]);
  expect(await ok('applyChanges', { changes })).toEqual([
    expect.objectContaining({ answer: expect.stringContaining('Order 1001') as string }),
  ]);
  expect(net.used).toEqual(['list_orders']);
  expect(await staff('ask', { request: 'Orders?' })).toBe(200);
  expect(ai.seen.at(-1)?.tools.some((t) => t.name.startsWith('shop_'))).toBe(false);
});

it('times the AI, reads pasted answers, and looks at the public pages', async () => {
  const { ctx, ok, call, base } = await owner({ model: scripted('', 'Hello').model });
  expect(await ok('aiSpeed')).toMatchObject({ last: null });
  expect(await ok('checkAiSpeed')).toMatchObject({ last: { model: 'fake' } });
  expect(await ok('prepareAiSearchQuestions', { trade: 'florist', town: 'Leeds' })).toEqual({
    added: 5,
  });
  expect(await ok('readPastedAnswer', { text: 'Try Petal Co' })).toMatchObject({ named: false });
  expect((await call('readPastedAnswer', { text: '' })).status).toBe(400);
  // No relay: there are no public pages to read.
  expect(await ok('aiReading')).toMatchObject({ pages: [] });
  const staff = await teammate(ctx, base, 'staff');
  expect(await staff('checkAiSpeed')).toBe(403);
  const viewer = await teammate(ctx, base, 'viewer');
  expect(await viewer('prepareAiSearchQuestions', { trade: 'florist', town: 'York' })).toBe(403);
});

it('gives an agent a table, and deletes it only when asked', async () => {
  const { ctx, ok, call, base } = await owner();
  const { id } = await ok<{ id: string }>('saveAiAgent', {
    agent: { name: 'Buyer', goal: 'Keep track of what suppliers answer.' },
  });
  const table = { id, name: 'Suppliers', columns: ['Name'], rowLimit: 5 };
  const t = await ok<{ id: string }>('addAgentTable', table);
  expect((await call('addAgentTable', { ...table, name: 'X', rowLimit: 0 })).status).toBe(400);
  await ok('setAgentTableLimit', { id: t.id, rowLimit: 7 });
  expect(await ok('agentTables', { id })).toMatchObject([{ name: 'Suppliers', rowLimit: 7 }]);
  const viewer = await teammate(ctx, base, 'viewer');
  expect(await viewer('addAgentTable', table)).toBe(403);
  await ok('deleteAiAgent', { id, tables: true });
  expect(await ok('lookupTables')).toEqual([]);
});
