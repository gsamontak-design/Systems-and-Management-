import { describe, expect, it } from 'vitest';
import {
  answerTexts,
  createArticle,
  createContact,
  eraseContact,
  erasureConfirmation,
  exportContactData,
  getContact,
  getTextAnswers,
  giveTextToAi,
  handOverText,
  listMail,
  markTextAnswerWrong,
  receiveSms,
  replyToText,
  saveSettings,
  saveSmsAccount,
  saveTextAnswers,
  setAiStopped,
  setArticlePublished,
  setMailStatus,
  suppress,
  takeTextsIn,
  textAi,
  textAnswerResults,
  type ChatModel,
} from '../src/index.js';
import { fakeAi, fakeTexts } from './batch6FrontDesk.fakes.js';
import { makeCtx, type TestCtx } from './helpers.js';

const ANN = '+15551230001';
const HOUR = 3_600_000;

const answering = () =>
  fakeAi((system, user) => {
    if (system.includes('careful translator')) {
      const text = JSON.parse(/<data>(.*)<\/data>/.exec(user)?.[1] ?? '""') as string;
      return {
        translation: text === 'We deliver every weekday.' ? 'Entregamos.' : 'do you deliver',
      };
    }
    if (user.startsWith('List up to 8')) return { words: [] };
    if (user.includes('price')) {
      return { found: true, usedTexts: [1], answer: 'We deliver every weekday for $5.' };
    }
    return user.includes('deliver')
      ? { found: true, usedTexts: [1], answer: 'We deliver every weekday.' }
      : { found: false, usedTexts: [], answer: '' };
  });

function shop(settings = { sms: true, whatsapp: true, most: 3 }) {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    timezone: 'Europe/London',
  });
  saveSmsAccount(ctx, {
    accountSid: `AC${'a'.repeat(32)}`,
    provider: 'twilio',
    authToken: 'a1'.repeat(16),
    from: '+15550001111',
    whatsappFrom: '+15550002222',
  });
  const a = createArticle(ctx, { title: 'Delivery', body: 'We deliver every weekday.' });
  setArticlePublished(ctx, a.id, true);
  const ann = createContact(ctx, { firstName: 'Ann', phone: ANN });
  saveTextAnswers(ctx, settings, { isOwner: true });
  takeTextsIn(ctx); // The first time only marks where to start.
  return { ctx, ann, texts: fakeTexts(), ai: answering() };
}
type Shop = ReturnType<typeof shop>;

let n = 0;
function arrives(ctx: TestCtx, text: string, via: 'sms' | 'whatsapp' = 'sms') {
  ctx.advance(1000);
  receiveSms(ctx, {
    from: ANN,
    text,
    key: `in${String(n++)}`,
    at: ctx.now(),
    via,
  });
  takeTextsIn(ctx);
  ctx.advance(1000);
}
async function says(s: Shop, text: string, via: 'sms' | 'whatsapp' = 'sms') {
  arrives(s.ctx, text, via);
  const before = s.texts.sent.length;
  await answerTexts(s.ctx, s.ai.model, s.texts);
  return s.texts.sent.slice(before).map((m) => m.text);
}
const thread = (ctx: TestCtx) => listMail(ctx, {}).items[0]?.id ?? '';

it('is off at first, and only an owner switches it on', async () => {
  const s = shop({ sms: false, whatsapp: false, most: 3 });
  expect(await says(s, 'Do you deliver?')).toEqual([]);
  expect(s.ai.asked).toEqual([]);
  const on = { sms: true, whatsapp: false, most: 2 };
  expect(() => saveTextAnswers(s.ctx, on, { isOwner: false })).toThrow(/Only an owner/);
  expect(() => saveTextAnswers(s.ctx, { ...on, most: 11 }, { isOwner: true })).toThrow();
  saveTextAnswers(s.ctx, on, { isOwner: true });
  saveTextAnswers(s.ctx, { ...on, most: 1 }, { isOwner: false });
  expect(getTextAnswers(s.ctx)).toEqual({ ...on, most: 1 });
  // Each channel has its own switch.
  expect(await says(s, 'Do you deliver?', 'whatsapp')).toEqual([]);
  expect(await says(s, 'Do you deliver?')).toHaveLength(1);
});

describe('an answer', () => {
  it('comes from the articles, says it is AI first, and stays visible to the team', async () => {
    const s = shop();
    expect(await says(s, 'Do you deliver?')).toEqual([
      'AI assistant of Bloom: We deliver every weekday.',
    ]);
    expect(await says(s, 'And do you deliver flowers?')).toEqual(['AI: We deliver every weekday.']);
    const id = thread(s.ctx);
    const { answers, handover } = textAi(s.ctx, id);
    expect(handover).toBeNull();
    expect(answers[0]).toMatchObject({ sources: ['Delivery'], question: 'Do you deliver?' });
    expect(listMail(s.ctx, {}).items[0]).toMatchObject({ unread: 2 });
    expect(markTextAnswerWrong(s.ctx, answers[0]?.id ?? '', true).wrong).toBe(true);
    expect(() => markTextAnswerWrong(s.ctx, 'nope', true)).toThrow();
    expect(textAnswerResults(s.ctx)).toMatchObject({ sent: 2, wrong: 1, handedOver: 0 });
  });

  it('works on WhatsApp, and in the customer’s language', async () => {
    const s = shop();
    expect(await says(s, 'Hola, quiero saber si hacen entregas para mi casa', 'whatsapp')).toEqual([
      'AI assistant of Bloom: Entregamos.',
    ]);
    expect(s.texts.sent[0]).toMatchObject({ via: 'whatsapp' });
  });

  it('is never sent with a made-up price: a person is asked', async () => {
    const s = shop();
    const [text] = await says(s, 'What is the price?');
    expect(text).not.toContain('$5');
    expect(textAi(s.ctx, thread(s.ctx)).handover?.why).toBe('unknown');
    expect(textAnswerResults(s.ctx).noArticle).toHaveLength(1);
  });
});

describe('a person', () => {
  it.each([
    ['Can I talk to a person?', 'customer'],
    ['This is unacceptable', 'upset'],
    ['Do you sell cakes?', 'unknown'],
  ])('is asked for after "%s"', async (text, why) => {
    const s = shop();
    const sent = await says(s, text);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^AI assistant of Bloom: /);
    const id = thread(s.ctx);
    expect(textAi(s.ctx, id).handover?.why).toBe(why);
    // Quiet from here on, until the conversation is done.
    expect(await says(s, 'Do you deliver?')).toEqual([]);
    setMailStatus(s.ctx, id, 'done');
    expect(await says(s, 'Do you deliver?')).toHaveLength(1);
  });

  it('takes over after the number of answers the owner chose', async () => {
    const s = shop({ sms: true, whatsapp: false, most: 1 });
    await says(s, 'Do you deliver?');
    expect((await says(s, 'Do you deliver on Friday?'))[0]).not.toContain('weekday');
    const id = thread(s.ctx);
    expect(textAi(s.ctx, id).handover?.why).toBe('limit');
    giveTextToAi(s.ctx, id);
    expect((await says(s, 'Do you deliver?'))[0]).toContain('weekday');
  });

  it('can take over, by a button or by answering', async () => {
    const s = shop();
    arrives(s.ctx, 'Do you deliver?');
    const id = thread(s.ctx);
    handOverText(s.ctx, id, 'team');
    expect(await answerTexts(s.ctx, s.ai.model, s.texts)).toMatchObject({ answered: 0 });
    giveTextToAi(s.ctx, id);
    arrives(s.ctx, 'Do you deliver?');
    await replyToText(s.ctx, s.texts, id, { body: 'Hi, Sam here' });
    expect(textAi(s.ctx, id).handover?.why).toBe('team');
    await answerTexts(s.ctx, s.ai.model, s.texts);
    expect(s.texts.sent.map((m) => m.text)).toEqual(['Hi, Sam here']);
  });
});

describe('it stays quiet', () => {
  it('after STOP, also when that comes while it is thinking', async () => {
    const s = shop();
    expect(await says(s, 'STOP')).toEqual([]);
    expect(s.ai.asked).toEqual([]);
    const t = shop();
    const slow: ChatModel = {
      name: 'slow',
      chat: (...args) => {
        suppress(t.ctx, 'sms', ANN, 'unsubscribed');
        return t.ai.model.chat(...args);
      },
    };
    arrives(t.ctx, 'Do you deliver?');
    expect(await answerTexts(t.ctx, slow, t.texts)).toMatchObject({ answered: 0, left: 1 });
    expect(t.texts.sent).toEqual([]);
  });

  it('for thanks, when late, stopped or without a model', async () => {
    const s = shop();
    expect(await says(s, 'Thanks!')).toEqual([]);
    arrives(s.ctx, 'Do you deliver?');
    s.ctx.advance(25 * HOUR);
    expect(await answerTexts(s.ctx, s.ai.model, s.texts)).toMatchObject({ left: 1 });
    arrives(s.ctx, 'Do you deliver?');
    expect(await answerTexts(s.ctx, null, s.texts)).toMatchObject({ left: 1 });
    setAiStopped(s.ctx, true);
    expect(await says(s, 'Do you deliver?')).toEqual([]);
    expect(s.texts.sent).toEqual([]);
  });

  it('when the AI is too slow, and leaves the rest to the team', async () => {
    const s = shop();
    arrives(s.ctx, 'Do you deliver?');
    const never: ChatModel = { name: 'never', chat: () => new Promise(() => undefined) };
    expect(await answerTexts(s.ctx, never, s.texts, { limitMs: 20 })).toMatchObject({ left: 1 });
    const broken: ChatModel = { name: 'x', chat: () => Promise.reject(new Error('bug')) };
    arrives(s.ctx, 'Do you deliver?');
    await expect(answerTexts(s.ctx, broken, s.texts)).rejects.toThrow('bug');
  });

  it('when the texts can’t be sent, and tries nothing twice', async () => {
    const s = shop();
    arrives(s.ctx, 'Do you deliver?');
    s.texts.fail = 'no credit';
    await expect(answerTexts(s.ctx, s.ai.model, s.texts)).rejects.toThrow();
    s.texts.fail = null;
    await answerTexts(s.ctx, s.ai.model, s.texts);
    expect(s.texts.sent).toEqual([]);
    expect(textAi(s.ctx, thread(s.ctx)).answers).toEqual([]);
  });
});

it('answers a few short texts in a row once', async () => {
  const s = shop();
  arrives(s.ctx, 'Hi there');
  arrives(s.ctx, 'do you deliver?');
  expect(await answerTexts(s.ctx, s.ai.model, s.texts)).toMatchObject({ answered: 1, left: 1 });
  expect(s.texts.sent).toHaveLength(1);
});

it('is in a copy of someone’s data, and goes when they are erased', async () => {
  const s = shop();
  await says(s, 'Do you deliver?');
  expect(JSON.stringify(exportContactData(s.ctx, s.ann.id).aiAnswersToTexts)).toContain('weekday');
  eraseContact(s.ctx, s.ann.id, erasureConfirmation(getContact(s.ctx, s.ann.id)));
  expect(s.ctx.db.prepare('SELECT count(*) FROM text_answers').pluck().get()).toBe(0);
});
