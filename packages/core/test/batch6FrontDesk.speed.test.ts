import { beforeEach, describe, expect, it } from 'vitest';
import {
  setDealArchived,
  askAssistant,
  askLogged,
  builtInActions,
  checkAiSpeed,
  createContact,
  createDeal,
  createTask,
  getAiSpeed,
  quickAnswer,
  toolbox,
} from '../src/index.js';
import { toolSpecs } from '../src/ai/tools.js';
import { scripted } from './batch6FrontDesk.fakes.js';
import { makeCtx, type TestCtx } from './helpers.js';

let ctx: TestCtx;
const reply = (q: string) => quickAnswer(ctx, q)?.reply ?? null;

beforeEach(() => {
  ctx = makeCtx();
  createContact(ctx, {
    firstName: 'Ann',
    lastName: 'Lee',
    email: 'ann@lee.example',
    phone: '+15555550123',
    lifecycleStage: 'customer',
  });
  createContact(ctx, { firstName: 'Bo', lastName: 'Chen', email: 'bo@chen.example' });
});

describe('questions the records answer by themselves', () => {
  it('lists what is overdue, by the many ways to ask', () => {
    expect(reply('What is overdue?')).toBe('No to-dos are overdue.');
    createTask(ctx, { title: 'Send the price list', dueAt: '2026-12-01T10:00:00.000Z' });
    createTask(ctx, { title: 'Order ribbon', dueAt: '2026-12-20T10:00:00.000Z' });
    const answer = '1 to-do overdue:\n- Send the price list (due 1 Dec 2026)';
    for (const q of [
      'What is overdue?',
      "what's overdue",
      'Hey SAM, show me the overdue tasks please',
      'Which to-dos are overdue?',
      'Is there anything overdue?',
      'List my overdue to-dos.',
    ]) {
      expect(reply(q), q).toBe(answer);
    }
    for (let i = 0; i < 25; i++) {
      createTask(ctx, { title: `T${String(i)}`, dueAt: '2026-11-01T10:00:00.000Z' });
    }
    expect(reply('What is overdue?')).toContain('These are the first 20; SAM has more.');
  });

  it('counts people and open deals', () => {
    expect(reply('How many customers do I have?')).toBe(
      'You have 1 customer (contacts at the stage “customer”).',
    );
    expect(reply('How many contacts are there?')).toBe('You have 2 contacts in SAM.');
    expect(reply('How many opportunities do we have')).toContain('0 opportunities');
    expect(reply('Which deals are open?')).toBe('No deals are open.');
    createDeal(ctx, { name: 'Lee wedding', amount: 1200, closeDate: '2027-01-15' });
    const gone = createDeal(ctx, { name: 'Old' });
    setDealArchived(ctx, gone.id, true);
    expect(reply('Which deals are open?')).toMatch(
      /^1 deal is open:\n- Lee wedding, .*1,200.*, expected to close 15 Jan 2027$/,
    );
    createDeal(ctx, { name: 'Plain' });
    expect(reply('How many open deals do I have?')).toBe('2 deals are open.');
  });

  it('finds a number or address of one certain person', () => {
    expect(reply('What is the phone number of Ann Lee?')).toBe(
      'The phone number of Ann Lee is +15555550123.',
    );
    expect(reply('What’s Ann’s email?')).toBe('The email address of Ann Lee is ann@lee.example.');
    expect(reply('Phone number for Bo Chen')).toBe('SAM has no phone number for Bo Chen.');
    createContact(ctx, { firstName: 'Ann', lastName: 'Ray' });
    // Two people it could be: the AI asks which one.
    expect(reply("What is Ann's phone number?")).toBeNull();
    expect(reply('What is the email of my biggest customer?')).toBeNull();
    expect(reply(`What is the email of ${'x'.repeat(120)}?`)).toBeNull();
  });

  it('leaves everything else to the AI', () => {
    for (const q of [
      'What is overdue for Ann?',
      'Which deals are open and overdue?',
      'How many customers did I win in May?',
      'Remind me about overdue tasks',
      'Tick off the overdue tasks',
      'How many contacts are in Paris?',
      'x'.repeat(200),
    ]) {
      expect(reply(q), q).toBeNull();
    }
  });
});

describe('Ask SAM', () => {
  it('answers those without the AI, and says so', async () => {
    const ai = scripted('From the AI');
    const a = await askAssistant(ctx, ai.model, 'How many contacts do I have?');
    expect(a.reply).toBe('You have 2 contacts in SAM.');
    expect(a.work[0]?.what).toBe('Read it straight from your records, without the AI');
    expect(ai.seen).toHaveLength(0);
    const b = await askAssistant(ctx, ai.model, 'How many contacts do I have?', { quick: false });
    expect(b.reply).toBe('From the AI');
  });

  it('sends the AI no limits that SAM checks itself, but every field', () => {
    const specs = toolSpecs([...toolbox(builtInActions()).values()]);
    const sent = JSON.stringify(specs);
    expect(sent).not.toMatch(/"(?:\$schema":|maxLength":|additionalProperties":false)/);
    expect(specs.find((s) => s.name === 'create_invoice')?.parameters).toMatchObject({
      type: 'object',
      required: ['contact', 'item'],
      properties: { price: { type: 'number' }, dueInDays: { type: 'integer' } },
    });
  });
});

it('measures the AI and remembers it, with what people really waited', async () => {
  expect(getAiSpeed(ctx)).toEqual({ last: null, asked: { count: 0, middleMs: null } });
  let t = 0;
  const v = await checkAiSpeed(ctx, scripted('', 'Hello').model, { clock: () => (t += 500) });
  expect(v.last).toMatchObject({ model: 'fake', readyMs: 500, answerMs: 500, recordsMs: 500 });
  await askLogged(ctx, ctx, scripted('Hi').model, 'Hello there');
  expect(getAiSpeed(ctx)).toMatchObject({ last: v.last, asked: { count: 1 } });
});
