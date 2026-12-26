import { describe, expect, it } from 'vitest';
import {
  answerChats,
  chatExtras,
  chatLead,
  chatMessages,
  createArticle,
  createBookingPage,
  createContact,
  createDeal,
  createTicket,
  emailIn,
  eraseContact,
  erasureConfirmation,
  exportContactData,
  finishQuestions,
  getChat,
  getChatQuestions,
  getContact,
  keepAnswer,
  listNotes,
  listTasks,
  receiveFromVisitor,
  replyAsTeam,
  saveAiAnswers,
  saveChatQuestions,
  saveRelayConnection,
  saveSettings,
  setArticlePublished,
  updateBookingPage,
} from '../src/index.js';
import { fakeAi } from './batch6FrontDesk.fakes.js';
import { makeCtx, type TestCtx } from './helpers.js';

const QUESTIONS = [
  { ask: 'What is it for?', rule: 'any', value: '' },
  { ask: 'How many guests do you expect?', rule: 'least', value: '20' },
  { ask: 'Is the date fixed?', rule: 'yes', value: '' },
] as const;

/** An AI that reads answers, and answers from the one article. */
const ai = fakeAi((system, user) => {
  if (system.includes('careful translator')) {
    const text = JSON.parse(/<data>(.*)<\/data>/.exec(user)?.[1] ?? '""') as string;
    return { translation: `[tr] ${text}` };
  }
  if (user.startsWith('List up to 8')) return { words: [] };
  if (system.includes('The visitor was asked a question')) {
    if (user.includes('rather not')) return { kind: 'stop', short: '', lead: '' };
    if (user.includes('do you deliver') && user.includes('About forty')) {
      return { kind: 'both', short: '40', lead: 'Forty guests sounds lovely.' };
    }
    if (user.includes('do you deliver')) return { kind: 'question', short: '', lead: '' };
    if (user.includes('free roses')) {
      return { kind: 'answer', short: '', lead: 'You will get a free discount.' };
    }
    return { kind: 'answer', short: '', lead: 'A wedding, how lovely.' };
  }
  return user.includes('deliver')
    ? { found: true, usedTexts: [1], answer: 'We deliver every weekday.' }
    : { found: false, usedTexts: [], answer: '' };
});

function shop(on = true) {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    timezone: 'Europe/London',
  });
  saveRelayConnection(ctx, {
    url: 'https://relay.example',
    siteId: 'site_abcdefghijklmnop',
    pullKey: 'k'.repeat(32),
  });
  const a = createArticle(ctx, { title: 'Delivery', body: 'We deliver every weekday.' });
  setArticlePublished(ctx, a.id, true);
  const page = createBookingPage(ctx, { title: 'Wedding talk', durationMinutes: 30 });
  saveAiAnswers(ctx, { on: true, mode: 'auto', translate: false }, { isOwner: true });
  if (on) {
    saveChatQuestions(
      ctx,
      { on: true, questions: [...QUESTIONS], bookingPage: page.id },
      { isOwner: true },
    );
  }
  return { ctx, page };
}

let n = 0;
async function says(ctx: TestCtx, text: string, extra: Record<string, unknown> = {}, chat = 'c1') {
  ctx.advance(1000);
  receiveFromVisitor(ctx, { chat, text, ...extra }, { key: `q${String(n++)}`, at: ctx.now() });
  ctx.advance(1000);
  await answerChats(ctx, ai.model);
  return last(ctx, chat);
}
const last = (ctx: TestCtx, chat = 'c1') =>
  chatMessages(ctx, chat)
    .filter((m) => m.direction === 'out')
    .at(-1)?.text ?? '';

describe('the settings', () => {
  it('are off at first, need a question, and only an owner switches them on', () => {
    const { ctx } = shop(false);
    expect(getChatQuestions(ctx)).toEqual({ on: false, questions: [], bookingPage: null });
    const s = { on: true, questions: [...QUESTIONS], bookingPage: null };
    expect(() => saveChatQuestions(ctx, s, { isOwner: false })).toThrow(/Only an owner/);
    expect(() => saveChatQuestions(ctx, { ...s, questions: [] }, { isOwner: true })).toThrow(
      /at least one question/,
    );
    const six = Array.from({ length: 6 }, () => QUESTIONS[0]);
    expect(() => saveChatQuestions(ctx, { ...s, questions: six }, { isOwner: true })).toThrow();
    const bad = (rule: 'least' | 'words') => [{ ask: 'What budget?', rule, value: 'x y'.slice(9) }];
    expect(() =>
      saveChatQuestions(ctx, { ...s, questions: bad('least') }, { isOwner: true }),
    ).toThrow(/type a number/);
    expect(() =>
      saveChatQuestions(ctx, { ...s, questions: bad('words') }, { isOwner: true }),
    ).toThrow(/type the words/);
    expect(() => saveChatQuestions(ctx, { ...s, bookingPage: 'no' }, { isOwner: true })).toThrow();
    saveChatQuestions(ctx, s, { isOwner: true });
    saveChatQuestions(ctx, { ...s, on: false }, { isOwner: false });
    expect(getChatQuestions(ctx).on).toBe(false);
  });
});

describe('asking', () => {
  it('goes from hello to free times, with the answers on the contact and a task', async () => {
    const { ctx, page } = shop();
    expect(await says(ctx, 'Hello', { email: 'ann@lee.example', name: 'Ann' })).toMatch(
      /AI: I’m an AI assistant.*“person”.*\n\nWhat is it for\?$/s,
    );
    expect(await says(ctx, 'A wedding')).toBe(
      '🤖 AI: A wedding, how lovely. How many guests do you expect?',
    );
    const before = ai.asked.length;
    expect(await says(ctx, '40 people')).toBe('🤖 AI: Is the date fixed?');
    const end = await says(ctx, 'Yes');
    // Plain answers need no AI.
    expect(ai.asked.length).toBe(before);
    expect(end).toMatch(/These times are free:\n- \w+/);
    expect(end).toContain(`/book/${page.slug}`);
    expect(end).toContain('write “person”');
    const lead = chatExtras(ctx, 'c1').lead;
    expect(lead).toMatchObject({ status: 'done', fit: 'good', questions: 3 });
    expect(lead?.answers.map((a) => a.answer)).toEqual(['A wedding', '40 people', 'Yes']);
    const contactId = getChat(ctx, 'c1').contactId ?? '';
    expect(listNotes(ctx, { contactId })[0]?.body).toContain('40 people');
    const [task] = listTasks(ctx, { contactId }).items;
    expect(task).toMatchObject({ priority: 'high' });
    expect(task?.title).toContain('Good fit');
    expect(task?.details).toContain('not in SAM before');
  });

  it('answers a question first, then comes back to its own; twice at most', async () => {
    const { ctx } = shop();
    const first = await says(ctx, 'Hi, do you deliver?');
    expect(first).toMatch(/We deliver every weekday\.[\s\S]*What is it for\?$/);
    expect(await says(ctx, 'And do you deliver on Friday?')).toMatch(
      /weekday[\s\S]*Back to my question: What is it for\?/,
    );
    expect(await says(ctx, 'do you deliver?')).toContain('Back to my question');
    expect(await says(ctx, 'do you deliver?')).not.toContain('Back to my question');
    expect(chatLead(ctx, 'c1')?.status).toBe('stopped');
    // From here on it is an ordinary chat.
    expect(await says(ctx, 'do you deliver?')).toMatch(/^🤖 AI: We deliver every weekday\./);
  });

  it('takes an answer and a question in one message', async () => {
    const { ctx } = shop();
    await says(ctx, 'Hello');
    await says(ctx, 'A wedding');
    const both = await says(ctx, 'About forty, do you deliver?');
    expect(both).toMatch(/We deliver[\s\S]*Forty guests sounds lovely\. Is the date fixed\?/);
    // "About forty" can't be read by a rule; the AI's "40" is.
    expect(chatLead(ctx, 'c1')?.answers[1]).toMatchObject({ good: true });
  });

  it('says so when it doesn’t know, and gets a person the second time', async () => {
    const { ctx } = shop();
    expect(await says(ctx, 'Can I pay in shells?')).toMatch(
      /can’t find the answer[\s\S]*What is it for\?/,
    );
    receiveFromVisitor(ctx, { chat: 'c2', text: 'I need roses' }, { key: 'x1', at: ctx.now() });
    await answerChats(ctx, ai.model);
    // Not a question: nothing to look up, so it doesn't say it can't find it.
    expect(last(ctx, 'c2')).not.toContain('can’t find');
  });

  it('stops when asked to, and a person can be reached at any time', async () => {
    const { ctx } = shop();
    await says(ctx, 'Hello');
    expect(await says(ctx, 'I would rather not say')).toContain('no more questions');
    expect(chatLead(ctx, 'c1')?.status).toBe('stopped');
    await says(ctx, 'Hello', {}, 'c2');
    expect(await says(ctx, 'person', {}, 'c2')).toContain('passed this chat to our team');
    expect(chatLead(ctx, 'c2')?.status).toBe('stopped');
    await says(ctx, 'Hello', {}, 'c3');
    expect(await says(ctx, 'This is ridiculous', {}, 'c3')).toContain('passed this chat');
    await says(ctx, 'Hello', {}, 'c4');
    replyAsTeam(ctx, 'c4', 'Hi, Sam here');
    expect(chatLead(ctx, 'c4')?.status).toBe('stopped');
    expect(await says(ctx, 'A wedding', {}, 'c4')).toBe('Hi, Sam here');
  });

  it('never lets the AI promise anything in between', async () => {
    const { ctx } = shop();
    await says(ctx, 'Hello');
    expect(await says(ctx, 'I want free roses')).toBe('🤖 AI: How many guests do you expect?');
  });

  it('asks for an email, and tells only the team who it already knows', async () => {
    const { ctx } = shop();
    const ann = createContact(ctx, { firstName: 'Ann', lastName: 'Lee', email: 'ann@lee.example' });
    createDeal(ctx, { name: 'Old wedding', contactId: ann.id });
    createTicket(ctx, { subject: 'Late', contactId: ann.id });
    const talk = async (chat: string, email: string) => {
      await says(ctx, 'Hello', {}, chat);
      await says(ctx, 'A wedding', {}, chat);
      await says(ctx, '12', {}, chat);
      expect(await says(ctx, 'yes', {}, chat)).toContain('Which email address');
      return says(ctx, email, {}, chat);
    };
    const known = await talk('k1', 'It is ann@lee.example.');
    const fresh = await talk('k2', 'bo@new.example');
    expect(known).toBe(fresh);
    // 12 guests is under the owner's 20: no times, and nothing said about it.
    expect(known).not.toContain('/book/');
    expect(known).toContain('Someone on our team will read your answers');
    const [task] = listTasks(ctx, { contactId: ann.id }).items;
    expect(task?.title).toContain('Not a fit by your rules');
    expect(task?.details).toMatch(/Already in SAM as Ann Lee.*1 open deal, 1 open ticket.*check/);
    expect(getChat(ctx, 'k2').visitorEmail).toBe('bo@new.example');
  });

  it('goes on without an email, and asks again after a question', async () => {
    const { ctx } = shop();
    await says(ctx, 'Hello');
    await says(ctx, 'A wedding');
    await says(ctx, '30');
    await says(ctx, 'yes');
    expect(await says(ctx, 'do you deliver?')).toContain('Which email address');
    expect(await says(ctx, 'I have none')).toContain('that is all I wanted to ask');
    const task = listTasks(ctx, {}).items.find((t) => t.contactId === null);
    expect(task?.details).toContain('no email address');
    // Closing twice does nothing more.
    expect(finishQuestions(ctx, 'c1', 'en')).toContain('that is all');
    keepAnswer(ctx, 'c1', 'late');
    expect(chatLead(ctx, 'c1')?.answers).toHaveLength(3);
  });

  it('offers a person when the booking page is closed or gone', async () => {
    const { ctx, page } = shop();
    updateBookingPage(ctx, page.id, { active: false });
    await says(ctx, 'Hello', { email: 'a@b.example' });
    await says(ctx, 'A wedding');
    await says(ctx, '30');
    expect(await says(ctx, 'yes')).not.toContain('/book/');
    ctx.db.prepare('DELETE FROM booking_pages').run();
    await says(ctx, 'Hello', { email: 'a@b.example' }, 'c2');
    await says(ctx, 'A wedding', {}, 'c2');
    await says(ctx, '30', {}, 'c2');
    expect(await says(ctx, 'yes', {}, 'c2')).toContain('Someone on our team');
  });

  it('asks in the visitor’s language', async () => {
    const { ctx } = shop();
    const first = await says(ctx, 'Hola, quiero flores para mi boda');
    expect(first).toContain('Soy un asistente de IA');
    expect(first).toContain('[tr] What is it for?');
  });

  it('leaves chats alone while the AI may not answer by itself', async () => {
    const { ctx } = shop();
    saveAiAnswers(ctx, { on: true, mode: 'suggest', translate: false }, { isOwner: true });
    expect(await says(ctx, 'I need roses')).toBe('');
    expect(chatLead(ctx, 'c1')).toBeNull();
    // Without a model the instant answers take over, as before.
    saveAiAnswers(ctx, { on: true, mode: 'auto', translate: false }, { isOwner: true });
    receiveFromVisitor(ctx, { chat: 'c9', text: 'I need roses' }, { key: 'z', at: ctx.now() });
    expect(await answerChats(ctx, null)).toMatchObject({ without: 1 });
    expect(chatLead(ctx, 'c9')).toBeNull();
  });

  it('is in a copy of someone’s data, and goes when they are erased', async () => {
    const { ctx } = shop();
    await says(ctx, 'Hello', { email: 'ann@lee.example' });
    await says(ctx, 'A wedding');
    const id = getChat(ctx, 'c1').contactId ?? '';
    expect(JSON.stringify(exportContactData(ctx, id).chatQuestions)).toContain('A wedding');
    eraseContact(ctx, id, erasureConfirmation(getContact(ctx, id)));
    expect(ctx.db.prepare('SELECT count(*) FROM chat_leads').pluck().get()).toBe(0);
  });
});

it('finds an email address in a message', () => {
  expect(emailIn('mail me: Ann.Lee@Example.com!')).toBe('ann.lee@example.com');
  expect(emailIn('no')).toBeNull();
});
