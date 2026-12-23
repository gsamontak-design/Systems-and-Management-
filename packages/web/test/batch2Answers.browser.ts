import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  answerChats,
  articleVersions,
  chatExtras,
  chatMessages,
  createArticle,
  expectChatFile,
  getAiAnswers,
  receiveFromVisitor,
  saveSettings,
  setArticlePublished,
  updateArticle,
  type ChatModel,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

/** AI answers for website visitors, handing over, translations, files, and article languages. */
let h: Harness;

const model: ChatModel = {
  name: 'fake',
  chat: (messages) => {
    const all = messages.map((m) => m.content).join('\n');
    const reply = all.includes('careful translator')
      ? {
          translation: all.includes('into Spanish')
            ? 'El envío cuesta $8 y tarda 2 días.'
            : 'What does delivery cost?',
        }
      : all.includes('List up to 8')
        ? { words: ['delivery'] }
        : all.includes('clocks')
          ? { found: false, usedTexts: [], answer: '' }
          : { found: true, usedTexts: [1], answer: 'Delivery costs $8 and takes 2 days.' };
    return Promise.resolve({ content: JSON.stringify(reply), toolCalls: [] });
  },
};

let n = 0;
const says = (chat: string, text: string, extra: Record<string, unknown> = {}) => {
  receiveFromVisitor(
    h.app.ctx,
    { chat, text, secret: 's'.repeat(43), ...extra },
    { key: `k${String(n++)}`, at: new Date() },
  );
};
const answer = () => answerChats(h.app.ctx, model);
let articleId = '';

beforeAll(async () => {
  h = await startHarness({ model });
  const { ctx } = h.app;
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
  const a = createArticle(ctx, {
    title: 'Delivery areas and costs',
    body: 'Delivery costs $8 and takes 2 days.',
  });
  setArticlePublished(ctx, a.id, true);
  articleId = a.id;
}, 120_000);

afterAll(async () => {
  await h.close();
}, 60_000);

const button = (name: string | RegExp, exact = true) => h.page.getByRole('button', { name, exact });
const field = (name: string) => h.page.getByLabel(name, { exact: true });
/** Opens a chat afresh, also when another one is on screen. */
const openChat = async (id: string, name = 'Website visitor') => {
  await h.go('chats', 'Website chat');
  await h.go(`chats/${id}`, name);
};

describe('AI answers for website visitors', () => {
  it('the switch explains itself, and starts with "I press send"', async () => {
    await h.go('ai-answers', 'AI answers');
    await h.see(/separate from your automations/);
    await h.see(/Every message the AI writes says that it is AI/);
    await h.see('No AI answers sent yet.');
    await h.page.getByRole('radio', { name: /Suggest only, I press send/ }).check();
    await field(
      'Translate what visitors write in other languages for us, on this computer',
    ).check();
    await h.shot('ai-answers-settings');
    await button('Save AI answers').click();
    await h.see('Saved.');
    expect(getAiAnswers(h.app.ctx)).toEqual({ on: true, mode: 'suggest', translate: true });
    expect(h.errors).toEqual([]);
  }, 60_000);

  it('a suggestion: change it, send it, mark it wrong', async () => {
    says('c1', 'What does delivery cost?', { name: 'Vi' });
    await answer();
    await openChat('c1', 'Vi');
    await h.see(/Suggested for “What does delivery cost/);
    await h.shot('ai-suggestion');
    await field('Suggested answer').fill('It costs $8 and takes 2 days.');
    await button('Send this answer').click();
    await h.see('🤖 AI, checked by our team: It costs $8 and takes 2 days.');
    await button('This answer was wrong').click();
    await h.see(/Marked wrong/);
    expect(chatExtras(h.app.ctx, 'c1').answers[0]).toMatchObject({ result: 'wrong' });
    expect(h.errors).toEqual([]);
  }, 60_000);

  it('put one aside, take over, and give the chat back', async () => {
    says('c2', 'What does delivery cost?');
    await answer();
    await openChat('c2');
    await button('Don’t use it').click();
    await h.see('Nothing to send right now.');
    await button('Take over this chat').click();
    await h.see(/Your team has this chat/);
    await button('Let the AI help again').click();
    await h.see('Nothing to send right now.');
    says('c3', 'person');
    await openChat('c3');
    await h.see(/The visitor asked for a person/);
    await h.see(/passed this chat to our team/);
    await h.shot('ai-handed-over');
    expect(h.errors).toEqual([]);
  }, 60_000);

  it('another language: the original beside the translation, and a translated reply', async () => {
    says('c4', '¿Cuánto cuesta el envío?');
    await openChat('c4');
    await h.see('The visitor writes in Spanish.');
    await button('Translate their messages').click();
    await h.see('What does delivery cost?');
    await field('Reply').fill('Delivery is $8, 2 days.');
    await button('Translate my reply').click();
    await h.see('Translated by the AI. Read it, then press Send.');
    expect(await field('Reply').inputValue()).toBe('El envío cuesta $8 y tarda 2 días.');
    await button('Send').click();
    await h.see('Delivery is $8, 2 days.');
    await h.shot('ai-translated-chat');
    expect(chatMessages(h.app.ctx, 'c4').at(-1)?.text).toBe('El envío cuesta $8 y tarda 2 días.');
    expect(h.errors).toEqual([]);
  }, 60_000);

  it('files: send one, download it, and hear why one was refused', async () => {
    await openChat('c4');
    const buffer = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(99)]);
    const pick = field('Send a picture or PDF');
    await pick.setInputFiles({ name: 'roses.png', mimeType: 'image/png', buffer });
    await h.see('Sent a file: roses.png');
    const download = h.page.waitForEvent('download');
    await button('Download roses.png').click();
    expect((await download).suggestedFilename()).toBe('roses.png');
    await pick.setInputFiles({
      name: 'page.png',
      mimeType: 'image/png',
      buffer: Buffer.from('<script>'),
    });
    await h.see(/Only pictures \(JPG, PNG, GIF, WebP\) and PDF files/);
    const last = chatMessages(h.app.ctx, 'c1')[0]?.id ?? '';
    expectChatFile(h.app.ctx, last, { id: 'abc', name: 'theirs.pdf', size: 9 });
    await openChat('c1', 'Vi');
    await h.see('SAM is collecting this file.');
    expect(h.errors).toEqual([]);
  }, 60_000);

  it('results, and an article for a question that had none', async () => {
    says('c5', 'Do you repair clocks?');
    await answer();
    await h.go('ai-answers', 'AI answers');
    await h.see('Answers marked wrong');
    await h.see('Do you repair clocks?');
    await h.shot('ai-results');
    await button('Write an article').click();
    await h.see('Do you repair clocks?');
    await h.see(/Write the answer here/);
    expect(h.errors).toEqual([]);
  }, 60_000);

  it('live visitors say what they need while no relay is connected', async () => {
    await h.go('chats', 'Website chat');
    await h.see('On your website now');
    await h.see(/Only visitors who said yes/);
    expect(h.errors).toEqual([]);
  }, 60_000);
});

describe('help articles', () => {
  it('another language: AI draft, save, out of date, remove', async () => {
    await h.go(`help/${articleId}`, 'Delivery areas and costs');
    await field('Add a language').selectOption({ label: 'Spanish' });
    await button('Let the AI translate it first').click();
    await h.see(/A first translation by the AI|Check this translation/);
    await field('Translated title').fill('Zonas y costes de envío');
    await h.shot('article-language');
    await button('Save this language').click();
    await h.see(/Saved. It goes online/);
    expect(articleVersions(h.app.ctx, articleId)[0]?.title).toBe('Zonas y costes de envío');
    updateArticle(h.app.ctx, articleId, { body: 'Delivery costs $9.' });
    await h.go('help', 'Help centre');
    await h.go(`help/${articleId}`, 'Delivery areas and costs');
    await h.see('Out of date');
    await h.shot('article-out-of-date');
    await button('Edit Spanish').click();
    await field('Translated answer').fill('El envío cuesta $9.');
    await button('Save this language').click();
    await h.page.getByText('Out of date').waitFor({ state: 'hidden' });
    await button('Remove Spanish').click();
    await h.see('No other languages yet.');
    expect(h.errors).toEqual([]);
  }, 60_000);

  it('search: other words find it, and the AI looks by meaning', async () => {
    await h.go('help', 'Help centre');
    await field('Search articles').fill('shipping prices');
    await h.see('Delivery areas and costs');
    await field('Search articles').fill('bring round');
    await button('Look by meaning, with the AI').click();
    await h.page.getByRole('link', { name: 'Delivery areas and costs' }).waitFor();
    await h.shot('look-by-meaning');
    expect(h.errors).toEqual([]);
  }, 60_000);
});
