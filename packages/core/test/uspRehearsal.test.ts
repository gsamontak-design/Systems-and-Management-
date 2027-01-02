import { describe, expect, it } from 'vitest';
import {
  aiTopics,
  answerChats,
  answerTexts,
  chatMessages,
  createArticle,
  createContact,
  createTicket,
  getTextAnswers,
  listChats,
  markRehearsal,
  receiveFromVisitor,
  receiveSms,
  rehearsal,
  rehearsalWaiting,
  rehearseNext,
  replyAsTeam,
  replyToTicket,
  retestRehearsal,
  SamError,
  saveAiAnswers,
  saveAiTopics,
  saveSettings,
  saveSmsAccount,
  saveTextAnswers,
  setArticlePublished,
  startRehearsal,
  stopRehearsal,
  takeTextsIn,
  topicOf,
  updateArticle,
  type ChatModel,
} from '../src/index.js';
import { fakeAi, fakeTexts } from './batch6FrontDesk.fakes.js';
import { makeCtx, type TestCtx } from './helpers.js';

const TRUTH = { answer: 'We deliver every weekday.' };
const ai = () =>
  fakeAi((_system, user) => {
    if (user.startsWith('List up to 8')) return { words: [] };
    const question = user.slice(user.indexOf('"question"'));
    return question.includes('deliver')
      ? { found: true, usedTexts: [1], answer: TRUTH.answer }
      : { found: false, usedTexts: [], answer: '' };
  });

function shop() {
  TRUTH.answer = 'We deliver every weekday.';
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
  const article = createArticle(ctx, {
    title: 'When we deliver',
    body: 'We deliver every weekday. We deliver on time.',
    category: 'Delivery',
  });
  setArticlePublished(ctx, article.id, true);
  return { ctx, article, ai: ai() };
}
const DAY = { from: '2020-01-01', to: '2099-01-01' };
const SECRET = 'Yes! Weekdays, and ask for Pat.';

function ask(ctx: TestCtx, body: string, answer: string | null = SECRET) {
  ctx.advance(60_000);
  const t = createTicket(ctx, { subject: 'Question', body });
  if (answer !== null) replyToTicket(ctx, t.id, { body: answer });
  return t;
}
async function all(ctx: TestCtx, model: ChatModel) {
  while (await rehearseNext(ctx, model));
}
/** Everything that could carry words to a customer. */
const outbox = (ctx: TestCtx) =>
  ['messages', 'chat_messages', 'ticket_messages', 'mail_messages', 'events', 'ai_drafts'].map(
    (t) => ctx.db.prepare(`SELECT count(*) FROM ${t}`).pluck().get(),
  );

describe('a rehearsal', () => {
  it('answers past questions without seeing the real answer, and sends nothing', async () => {
    const s = shop();
    ask(s.ctx, 'Do you deliver on Tuesday?');
    ask(s.ctx, 'Is there parking?');
    ask(s.ctx, 'Nobody answered this', null);
    receiveFromVisitor(
      s.ctx,
      { chat: 'c1', text: 'Hi, do you deliver?' },
      { key: 'k1', at: s.ctx.now() },
    );
    replyAsTeam(s.ctx, listChats(s.ctx)[0]?.id ?? '', SECRET);
    const before = outbox(s.ctx);
    expect(startRehearsal(s.ctx, s.ai.model.name, DAY)).toEqual({ questions: 3 });
    expect(rehearsal(s.ctx, null)).toMatchObject({ waiting: 3, outdated: false });
    await all(s.ctx, s.ai.model);
    expect(outbox(s.ctx)).toEqual(before);
    expect(s.ai.asked.join('\n')).not.toContain('Pat');
    const r = rehearsal(s.ctx, s.ai.model.name);
    expect(r).toMatchObject({ waiting: 0, left: 1, outdated: false });
    expect(r.items).toHaveLength(3);
    expect(r.items.find((i) => i.question.includes('Tuesday'))).toMatchObject({
      realAnswer: SECRET,
      answer: 'We deliver every weekday.',
      topic: 'Delivery',
      mark: null,
    });
    const silent = r.items.find((i) => i.answer === '');
    expect(() => {
      markRehearsal(s.ctx, silent?.id ?? '', 'same');
    }).toThrow('not found');
  });

  it('suggests "on" above 95 in 100, and asks again after an article changes', async () => {
    const s = shop();
    for (let i = 0; i < 21; i++) ask(s.ctx, `Do you deliver in week ${String(i)}?`);
    startRehearsal(s.ctx, 'fake', { ...DAY, most: 100 });
    await all(s.ctx, s.ai.model);
    const topic = () => rehearsal(s.ctx, 'fake').topics[0];
    const { items } = rehearsal(s.ctx, 'fake');
    for (const i of items.slice(0, 9)) markRehearsal(s.ctx, i.id, 'same');
    expect(topic()).toMatchObject({ marked: 9, good: 9, suggest: false });
    for (const i of items.slice(9, 19)) markRehearsal(s.ctx, i.id, 'better');
    expect(topic()).toMatchObject({ marked: 19, suggest: true });
    markRehearsal(s.ctx, items[19]?.id ?? '', 'wrong');
    // 19 of 20 is exactly 95, which is not above it.
    expect(topic()).toMatchObject({ marked: 20, good: 19, wrong: 1, suggest: false });

    expect(retestRehearsal(s.ctx, 'fake')).toBe(false);
    s.ctx.advance(3_600_000);
    updateArticle(s.ctx, s.article.id, { body: 'We deliver every weekday, and on Saturday.' });
    expect(rehearsal(s.ctx, 'fake').outdated).toBe(true);
    expect(retestRehearsal(s.ctx, 'fake')).toBe(false); // The writer may not be done yet.
    s.ctx.advance(3_600_000);
    expect(retestRehearsal(s.ctx, 'fake')).toBe(true);
    await rehearseNext(s.ctx, s.ai.model);
    expect(topic()?.marked).toBe(20); // The same answer keeps its mark.
    TRUTH.answer = 'We deliver every weekday, and on Saturday.';
    await all(s.ctx, s.ai.model);
    expect(topic()?.marked).toBe(1);
  });

  it('stops, waits while the AI does not work, and says when there is nothing', async () => {
    const s = shop();
    expect(() => startRehearsal(s.ctx, 'fake', DAY)).toThrow('Choose more days');
    expect(() => startRehearsal(s.ctx, 'fake', { from: '2027-02-02', to: '2027-01-01' })).toThrow(
      'after the last',
    );
    expect(retestRehearsal(s.ctx, 'fake')).toBe(false);
    ask(s.ctx, 'Do you deliver?');
    startRehearsal(s.ctx, 'fake', DAY);
    const broken: ChatModel = {
      name: 'fake',
      chat: () => Promise.reject(new SamError('CONFLICT', 'The AI is not running')),
    };
    expect(await rehearseNext(s.ctx, broken)).toBe(false);
    expect(rehearsalWaiting(s.ctx)).toBe(1);
    stopRehearsal(s.ctx);
    expect(rehearsalWaiting(s.ctx)).toBe(0);
  });
});

describe('answering by itself per topic', () => {
  it('leaves a topic that is off to a person, in chat and by text', async () => {
    const s = shop();
    const only = (on: string[]) => saveAiTopics(s.ctx, { only: true, on }, { isOwner: true });
    expect(() => saveAiTopics(s.ctx, { only: false, on: [] }, { isOwner: false })).toThrow(
      'Only an owner',
    );
    expect(topicOf(s.ctx, ['prices.pdf'])).toBe('prices.pdf');
    only(['Opening hours']);
    saveAiAnswers(s.ctx, { on: true, mode: 'auto', translate: false }, { isOwner: true });
    const says = async (chat: string) => {
      receiveFromVisitor(s.ctx, { chat, text: 'Do you deliver?' }, { key: chat, at: s.ctx.now() });
      const r = await answerChats(s.ctx, s.ai.model);
      return { r, texts: chatMessages(s.ctx, chat).map((m) => m.text).join('\n') }; // prettier-ignore
    };
    const off = await says('c1');
    expect(off.r).toMatchObject({ suggested: 1, answered: 0 });
    expect(off.texts).not.toContain('every weekday');

    saveSmsAccount(s.ctx, {
      accountSid: `AC${'a'.repeat(32)}`,
      provider: 'twilio',
      authToken: 'a1'.repeat(16),
      from: '+15550001111',
    });
    createContact(s.ctx, { firstName: 'Ann', phone: '+15551230001' });
    saveTextAnswers(s.ctx, { ...getTextAnswers(s.ctx), sms: true }, { isOwner: true });
    takeTextsIn(s.ctx);
    const texts = fakeTexts();
    receiveSms(s.ctx, { from: '+15551230001', text: 'Do you deliver?', key: 'in1', at: s.ctx.now(), via: 'sms' }); // prettier-ignore
    takeTextsIn(s.ctx);
    expect(await answerTexts(s.ctx, s.ai.model, texts)).toMatchObject({ handedOver: 1 });
    expect(texts.sent.map((m) => m.text).join()).not.toContain('every weekday');

    expect(only(['Delivery', 'Delivery'])).toEqual({ only: true, on: ['Delivery'] });
    expect((await says('c2')).texts).toContain('every weekday');
    expect(aiTopics(s.ctx).on).toEqual(['Delivery']);
  });
});
