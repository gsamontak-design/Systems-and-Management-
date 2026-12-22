import { describe, expect, it, vi } from 'vitest';
import {
  chatExtras,
  chatMessages,
  createArticle,
  initWorkspace,
  receiveFromVisitor,
  saveRelayConnection,
  setArticlePublished,
  type ChatModel,
  type Ctx,
} from '@sam/core';
import { createBackground } from '../src/connections.js';
import { tempDir } from '../../core/test/helpers.js';
import { owner, teammate } from './kit.js';

const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(40, 7)]);

/** Answers, translates and finds words, always the same way. */
const model: ChatModel = {
  name: 'fake',
  chat: (messages) => {
    const all = messages.map((m) => m.content).join('\n');
    const reply = all.includes('careful translator')
      ? { translation: all.includes('into Spanish') ? 'Cuesta $8.' : 'What does delivery cost?' }
      : all.includes('List up to 8')
        ? { words: ['delivery'] }
        : { found: true, usedTexts: [1], answer: 'Delivery costs $8.' };
    return Promise.resolve({ content: JSON.stringify(reply), toolCalls: [] });
  },
};

let n = 0;
const says = (ctx: Ctx, chat: string, text: string) => {
  receiveFromVisitor(
    ctx,
    { chat, text, secret: 's'.repeat(43) },
    { key: `k${String(n++)}`, at: ctx.now() },
  );
};
const article = (ctx: Ctx) => {
  const a = createArticle(ctx, { title: 'Zebra delivery', body: 'Delivery costs $8.' });
  setArticlePublished(ctx, a.id, true);
  return a;
};
const connect = (ctx: Ctx) => {
  saveRelayConnection(ctx, {
    url: 'https://relay.invalid',
    siteId: 'site_abcdefghijklmnop',
    pullKey: 'k'.repeat(32),
  });
};

describe('AI answers in the app', () => {
  it('the owner switches it on; an admin can’t let it answer alone; staff can’t change it', async () => {
    const s = await owner({ model });
    expect(await s.ok('aiAnswers')).toMatchObject({ on: false, mode: 'suggest', isOwner: true });
    const args = { settings: { on: true, mode: 'auto', translate: false }, teamLanguage: 'de' };
    const admin = await teammate(s.ctx, s.base, 'admin');
    expect(await admin('saveAiAnswers', args)).toBe(403);
    expect(await s.ok('aiAnswers')).toMatchObject({ on: false, teamLanguage: 'en' });
    const staff = await teammate(s.ctx, s.base, 'staff');
    expect(
      await staff('saveAiAnswers', { settings: { on: false, mode: 'suggest', translate: false } }),
    ).toBe(403);
    expect(await s.ok('saveAiAnswers', args)).toMatchObject({
      on: true,
      mode: 'auto',
      live: false,
    });
    expect(await s.ok('aiAnswers')).toMatchObject({ on: true, teamLanguage: 'de' });
  });

  it('suggestions, handing over, translations and results in one chat', async () => {
    const s = await owner({ model });
    article(s.ctx);
    await s.ok('saveAiAnswers', { settings: { on: true, mode: 'suggest', translate: false } });
    connect(s.ctx);
    const bg = createBackground(s.ctx, {
      model: null,
      chatModel: model,
      deps: { fetch: () => Promise.reject(new Error('offline')) },
      onError: () => undefined,
    });
    says(s.ctx, 'c1', 'What does zebra delivery cost?');
    says(s.ctx, 'c2', 'What does zebra delivery cost?');
    says(s.ctx, 'c3', '¿Cuánto cuesta el envío?');
    await bg.runJob('answers');
    const extras = (id: string) => chatExtras(s.ctx, id);
    const one = extras('c1').answers[0]?.id;
    const two = extras('c2').answers[0]?.id;
    await s.ok('sendAiSuggestion', { id: one });
    expect(chatMessages(s.ctx, 'c1').at(-1)?.text).toMatch(/^🤖 AI, checked by our team: /);
    expect(await s.ok('markAiAnswer', { id: one, wrong: true })).toMatchObject({ result: 'wrong' });
    expect(await s.ok('dismissAiSuggestion', { id: two })).toMatchObject({ status: 'dismissed' });
    expect(await s.ok('aiAnswerResults')).toMatchObject({ days: 30, sent: 1, wrong: 1 });
    await s.ok('takeOverChat', { id: 'c2' });
    expect((await s.ok('chatExtras', { id: 'c2' })).handedOverWhy).toBe('team');
    await s.ok('giveChatToAi', { id: 'c2' });
    expect(extras('c2').handedOverWhy).toBeNull();
    // The AI had to translate the Spanish question to answer it.
    expect(Object.values(extras('c3').teamText)).toEqual(['What does delivery cost?']);
    says(s.ctx, 'c3', '¿Tienen flores para una boda?');
    expect(await s.ok('translateChat', { id: 'c3' })).toEqual({ done: 1 });
    const t = await s.ok<{ text: string }>('translateChatReply', { id: 'c3', text: 'It is $8.' });
    expect(t).toMatchObject({ text: 'Cuesta $8.', exact: true });
    await s.ok('replyToChat', { id: 'c3', text: t.text, teamText: 'It is $8.' });
    expect(Object.values(extras('c3').teamText)).toContain('It is $8.');
    expect(extras('c3').handedOverWhy).toBe('team');
  });

  it('translates in the background when asked to, not while all AI is off', async () => {
    const s = await owner({ model });
    connect(s.ctx);
    const bg = createBackground(s.ctx, {
      model: null,
      chatModel: model,
      workspace: initWorkspace(tempDir('bg'), { name: 'T' }),
      deps: { fetch: () => Promise.reject(new Error('offline')) },
      onError: () => undefined,
    });
    says(s.ctx, 'c1', '¿Cuánto cuesta el envío?');
    await bg.runJob('answers');
    expect(chatExtras(s.ctx, 'c1').teamText).toEqual({});
    await s.ok('saveAiAnswers', { settings: { on: false, mode: 'suggest', translate: true } });
    await s.ok('setAiStopped', { stopped: true });
    await bg.runJob('answers');
    expect(chatExtras(s.ctx, 'c1').teamText).toEqual({});
    await s.ok('setAiStopped', { stopped: false });
    await bg.runJob('answers');
    expect(Object.values(chatExtras(s.ctx, 'c1').teamText)).toEqual(['What does delivery cost?']);
  });

  it('collecting messages wakes the AI, and each reply goes out once', async () => {
    const s = await owner();
    article(s.ctx);
    await s.ok('saveAiAnswers', { settings: { on: true, mode: 'auto', translate: false } });
    connect(s.ctx);
    const sent: string[] = [];
    const relay = ((url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.endsWith('/chat')) {
        sent.push((JSON.parse(init.body as string) as { text: string }).text);
      }
      return Promise.resolve(Response.json({ items: [], more: false }));
    }) as typeof fetch;
    const bg = createBackground(s.ctx, { model: null, chatModel: model, deps: { fetch: relay } });
    says(s.ctx, 'c1', 'What does zebra delivery cost?');
    await Promise.all([bg.runJob('relay'), bg.runJob('answers')]);
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    await bg.runJob('relay');
    expect(sent).toEqual([expect.stringMatching(/^🤖 AI: Delivery costs \$8\./)]);
  });

  it('sends files of more than 1 MB and downloads them as a file', async () => {
    const workspace = initWorkspace(tempDir('files'), { name: 'T' });
    const s = await owner({ workspace });
    says(s.ctx, 'c1', 'Hi');
    const bytes = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024, 1)]);
    await s.ok('sendChatFile', { id: 'c1', name: 'a.png', data: bytes.toString('base64') });
    const id = chatExtras(s.ctx, 'c1').files[0]?.id;
    const res = await s.raw('downloadChatFile', { id });
    expect(res.headers.get('content-disposition')).toContain('attachment');
    expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    const html = Buffer.from('<html>').toString('base64');
    expect((await s.call('sendChatFile', { id: 'c1', name: 'a.png', data: html })).status).toBe(
      400,
    );
  });

  it('articles in more languages, and looking by meaning', async () => {
    const s = await owner({ model });
    const a = article(s.ctx);
    const draft = await s.ok('draftArticleVersion', { id: a.id, language: 'es' });
    expect(draft).toMatchObject({ body: 'Cuesta $8.' });
    const version = { language: 'es', title: 'Envío', body: 'Cuesta $8.' };
    expect(await s.ok('saveArticleVersion', { id: a.id, version })).toEqual({ live: false });
    expect(await s.ok('articleVersions', { id: a.id })).toMatchObject({
      teamLanguage: 'en',
      versions: [{ ...version, outOfDate: false }],
    });
    await s.ok('deleteArticleVersion', { id: a.id, language: 'es' });
    const found = await s.ok<{ id: string }[]>('articlesByMeaning', { search: 'bring it round' });
    expect(found.map((x) => x.id)).toContain(a.id);
    expect(await s.ok('liveVisitors')).toBeNull();
    const bare = await owner();
    expect((await bare.call('articlesByMeaning', { search: 'x' })).body.error?.message).toMatch(
      /not set up/,
    );
  });
});
