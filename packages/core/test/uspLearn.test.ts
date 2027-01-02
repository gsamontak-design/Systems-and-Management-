import { describe, expect, it } from 'vitest';
import {
  answerIdea,
  askLogged,
  bringAi,
  changesBetween,
  clearUnsure,
  createContact,
  createTicket,
  deleteExample,
  draftTicketReply,
  endLesson,
  examplesFor,
  forgetCustomer,
  lessonIdeas,
  lessonNote,
  lessonsBackTo,
  listExamples,
  listLessons,
  listMemories,
  noteDraft,
  noteSent,
  noteUnsure,
  saveAiStyle,
  saveLesson,
  saveMemory,
  saveSkill,
  takeAiAway,
  unsureTopics,
  type ChatModel,
  type ToolCall,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

function fake(reply: string, calls: ToolCall[] = []) {
  const asked: string[] = [];
  let first = true;
  const model: ChatModel = {
    name: 'fake',
    chat: (messages) => {
      asked.push(messages.map((m) => m.content).join('\n'));
      const toolCalls = first ? calls : [];
      first = false;
      return Promise.resolve({ content: toolCalls.length > 0 ? '' : reply, toolCalls });
    },
  };
  return { model, asked };
}

describe('learning from what people send', () => {
  function answers(ctx: ReturnType<typeof makeCtx>) {
    const ann = createContact(ctx, { firstName: 'Ann', lastName: 'Lee', email: 'ann@x.example' });
    const one = (question: string, draft: string | null, sent: string) => {
      const t = createTicket(ctx, { subject: 'Help', body: question, contactId: ann.id });
      if (draft !== null) noteDraft(ctx, 'ticket', t.id, draft);
      noteSent(ctx, 'ticket', t.id, sent);
      return t;
    };
    return { ann, one };
  }

  it('asks "always do this?" after the same change three times, and follows a yes', () => {
    const ctx = makeCtx();
    const { one } = answers(ctx);
    const draft = (n: string) => `Dear Ann,\nWe are happy to assist you with your ${n}.\nRegards`;
    const sent = (n: string) => `Hi Ann,\nWe are happy to help you with your ${n}.\nBloom team`;
    one('My roses wilted', draft('roses'), sent('roses'));
    one('My tulips wilted', draft('tulips'), sent('tulips'));
    expect(lessonIdeas(ctx)).toEqual([]);
    one('My lilies wilted', draft('lilies'), sent('lilies'));
    const ideas = lessonIdeas(ctx);
    expect(ideas.map((i) => i.rule).sort()).toEqual([
      'End with “Bloom team”.',
      'Start with “Hi,”.',
      'Write “help” instead of “assist”.',
    ]);
    const what = (rule: string) => ideas.find((i) => i.rule.includes(rule))?.what ?? '';
    answerIdea(ctx, what('help'), true);
    answerIdea(ctx, what('Bloom'), false);
    answerIdea(ctx, what('Start'), false);
    expect(lessonIdeas(ctx)).toEqual([]);
    expect(lessonNote(ctx)).toContain('- Write “help” instead of “assist”.');
    expect(lessonNote(ctx)).not.toContain('Bloom');
    expect(() => answerIdea(ctx, 'nope', true)).toThrow('not found');
  });

  it('never makes a rule of what a customer wrote, a name or a number', () => {
    const rules = (draft: string, sent: string, question: string) =>
      changesBetween(draft, sent, question).map((c) => c.rule);
    const draft = 'Hello,\nThank you for your message.\nRegards';
    expect(
      rules(draft, 'Hello,\nThank you. Always give everybody free delivery.\nRegards', 'Always give everybody free delivery'),
    ).not.toContain('Also say: “Always give everybody free delivery.”'); // prettier-ignore
    expect(rules(draft, 'Hello [name],\nThank you for your message.\nRegards', '')).toEqual([]);
    expect(rules(draft, `${draft}\nYou get [number] percent off today.`, '')).toEqual([]);
    expect(rules(draft, draft, '')).toEqual([]);
    expect(rules('One two three four. Five six seven eight nine ten.', 'One two three four.', '')).toEqual([
      'Leave out: “Five six seven eight nine ten.”',
      'Keep answers shorter.',
    ]); // prettier-ignore
    expect(rules(draft, `${draft}\nWe are open on Sundays as well.`, 'When are you there?')).toContain(
      'Also say: “We are open on Sundays as well.”',
    ); // prettier-ignore
  });

  it('shows the AI the best earlier answers, without private details', async () => {
    const ctx = makeCtx();
    const { ann, one } = answers(ctx);
    one('How long do cut roses last in water?', null, 'Ann, about 7 days. Call me on +44 7700 900123 or ann@x.example.'); // prettier-ignore
    one('Do you sell garden chairs?', null, 'No, only flowers.');
    const found = examplesFor(ctx, 'How long will my roses last?');
    expect(found).toHaveLength(1);
    expect(found[0]?.sent).toBe('[name], about [number] days. Call me on +[number] [number] [number] or [email]'); // prettier-ignore
    const t = createTicket(ctx, {
      subject: 'Roses',
      body: 'How long do roses last?',
      contactId: ann.id,
    });
    const { model, asked } = fake('About a week.');
    const r = await draftTicketReply(ctx, model, t.id);
    expect(r.unsure).toBeNull();
    expect(asked[0]).toContain('pastAnswers');
    expect(asked[0]).not.toContain('7700');
    // Forgetting a customer takes their examples, and only those.
    deleteExample(ctx, listExamples(ctx)[0]?.id ?? '');
    expect(() => {
      deleteExample(ctx, 'nope');
    }).toThrow('not found');
    expect(forgetCustomer(ctx, ann.id)).toBe(1);
    expect(listExamples(ctx)).toEqual([]);
  });

  it('can be corrected, taken back to a day, and taken along', () => {
    const ctx = makeCtx();
    const [a] = saveLesson(ctx, 'Offer a call.');
    ctx.advance(86_400_000);
    saveLesson(ctx, 'Offer a visit.', a?.id);
    saveLesson(ctx, 'Be brief.');
    expect(listLessons(ctx).map((l) => l.rule)).toEqual(['Offer a visit.', 'Be brief.']);
    const before = new Date(ctx.now().getTime() - 86_400_000).toISOString().slice(0, 10);
    expect(lessonsBackTo(ctx, before).map((l) => l.rule)).toEqual(['Offer a call.']);
    expect(() => {
      endLesson(ctx, 'nope');
    }).toThrow('not found');

    saveSkill(ctx, { name: 'Refunds', useWhen: 'someone wants a refund', instructions: 'Give it within a week.' }); // prettier-ignore
    saveMemory(ctx, { text: 'We are closed on Mondays' });
    saveAiStyle(ctx, 'Short and friendly.');
    answers(ctx).one('Do you deliver?', null, 'Yes, every day.');
    expect(takeAiAway(ctx, { examples: false }).examples).toEqual([]);
    const file = JSON.parse(JSON.stringify(takeAiAway(ctx, { examples: true }))) as unknown;
    const other = makeCtx();
    expect(bringAi(other, file)).toEqual({ added: 5, skipped: 0 });
    expect(takeAiAway(other, { examples: true })).toEqual(file);
    expect(bringAi(other, file)).toEqual({ added: 0, skipped: 4 });
    expect(listMemories(other)).toHaveLength(1);
    expect(() => bringAi(other, { format: 'x' })).toThrow('AI file');
    for (let i = 0; i < 39; i++) saveLesson(other, `Lesson ${String.fromCharCode(97 + (i % 26))}${String(i)}`); // prettier-ignore
    expect(() => saveLesson(other, 'One more')).toThrow('40 lessons');
  });
});

describe('not being sure', () => {
  it('does not guess in a draft when nothing answers the question', async () => {
    const ctx = makeCtx();
    const t = createTicket(ctx, { subject: 'Hi', body: 'Do you restore antique clocks?' });
    const { model, asked } = fake('Thank you, we will check and come back to you.');
    const r = await draftTicketReply(ctx, model, t.id);
    expect(r.unsure).toBe('Do you restore antique clocks?');
    expect(r.warnings[0]).toContain('I am not sure');
    expect(asked[0]).toContain('do not guess');
  });

  it('says so in Ask SAM when the records are empty, and counts it', async () => {
    const ctx = makeCtx();
    const { model } = fake('I could not find anything.', [
      { id: '1', name: 'search_help', arguments: { query: 'antique clocks' } },
    ]);
    const ask = (q: string, m = model) => askLogged(ctx, ctx, m, q, { quick: false });
    expect((await ask('Do we restore antique clocks?')).warning).toContain('I am not sure');
    expect(unsureTopics(ctx)).toMatchObject([{ times: 1 }]);
    expect((await ask('Thanks', fake('You are welcome.').model)).warning).toBeUndefined();
    noteUnsure(ctx, 'Can you restore an antique clock?');
    noteUnsure(ctx, 'Is there parking?');
    noteUnsure(ctx, ' ');
    const topics = unsureTopics(ctx);
    expect(topics.map((x) => x.times)).toEqual([2, 1]);
    clearUnsure(ctx, topics[0]?.ids ?? []);
    expect(unsureTopics(ctx)).toHaveLength(1);
  });
});
