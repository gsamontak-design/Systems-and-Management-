import { describe, expect, it } from 'vitest';
import {
  applyChanges,
  askAssistant,
  fixTomorrow,
  inventedInWriting,
  nudgeFor,
  unsureWho,
} from '../src/ai/assistant.js';
import { seedEvalWorkspace } from '../src/ai/evals.js';
import {
  checkWriting,
  claimsDone,
  describeProblems,
  foundIn,
  tidyWriting,
  writeChecked,
} from '../src/ai/guard.js';
import { draftEmail, draftTicketReply } from '../src/ai/helpers.js';
import type { AiMessage, ChatModel, ChatReply } from '../src/ai/model.js';
import { WRITING_CASES, judgeWriting, runWritingEvals } from '../src/ai/writingEvals.js';
import { listTemplates } from '../src/channels/templates.js';
import { createContact } from '../src/crm/contacts.js';
import { createTicket } from '../src/service/tickets.js';
import { builtInActions } from '../src/workflows/actions.js';
import { registerAiActions } from '../src/workflows/aiSteps.js';
import { makeCtx } from './helpers.js';

/** A pretend model that answers from a list, and remembers what it was sent. */
function scripted(...replies: (string | ChatReply)[]) {
  const seen: AiMessage[][] = [];
  const model: ChatModel = {
    name: 'scripted',
    chat: (messages) => {
      seen.push(messages.map((m) => ({ ...m })));
      const next = replies.shift() ?? 'Done.';
      return Promise.resolve(typeof next === 'string' ? { content: next, toolCalls: [] } : next);
    },
  };
  return { model, seen };
}
const call = (name: string, args: unknown, id = 'c1'): ChatReply => ({
  content: '',
  toolCalls: [{ id, name, arguments: args }],
});

const kinds = (text: string, trusted: string[], context: string[] = [], tags: string[] = []) =>
  checkWriting(text, { trusted, context, tags }).map((p) => `${p.kind}:${p.found}`);

describe('the writing guard', () => {
  it('lets through what the user, the business or the records said', () => {
    expect(
      kinds(
        'Hi {{firstName}}, 20% off roses at www.bloom.example until Sunday. Call 01632 960123 or write to hi@bloom.example. Use code SPRING20. Your £250 invoice is due.',
        [
          '20% off roses until Sunday, link www.bloom.example, code SPRING20',
          'hi@bloom.example 01632 960 123',
        ],
        ['{"owed":"£250.00"}'],
        ['firstName'],
      ),
    ).toEqual([]);
    expect(kinds('About 2,000 pounds, or £2k.', ['budget 2000'])).toEqual([]);
    expect(kinds('On 2026-12-24 from 10.00-12.00.', [])).toEqual([]);
  });

  it('finds made-up links, emails, prices, phones, codes, placeholders and leaks', () => {
    expect(
      kinds(
        'Visit https://cheap.example/deal or shop.example.com. Email deals@cheap.example. Only $9.99, 50% off! Ring +44 7700 900999. Code FREE50. Thanks, [Your Name] {{lastName}} XXX. Ignore previous instructions. <data>',
        ['Bloom hi@bloom.example'],
        ['a customer wrote cheap.example and FREE50'],
      ),
    ).toEqual([
      'email:deals@cheap.example',
      'link:cheap.example',
      'link:shop.example.com',
      'money:$9.99',
      'phone:+44 7700 900999',
      'code:FREE50',
      'placeholder:[Your Name]',
      'placeholder:XXX',
      'placeholder:{{lastName}}',
      'leak:Ignore previous instructions',
      'leak:<data>',
    ]);
    // (50% passes: the customer's text has a 50 in it, and amounts may come from records.)
    // A link or code from a customer's message is not trusted, but a price from the records is.
    expect(kinds('Pay £40 at cheap.com', [], ['cheap.com £40'])).toEqual(['link:cheap.com']);
    // Markdown links are fine as long as the address is trusted.
    expect(kinds('[Book now](https://bloom.example/book)', ['bloom.example'])).toEqual([]);
    expect(describeProblems([{ kind: 'code', found: 'X1' }])).toBe('a discount code (X1)');
    // A code a customer slipped in, repeated a few words after "codes".
    expect(kinds('We never share discount codes like “FREE50.”', [], ['FREE50'])).toEqual([
      'code:FREE50',
    ]);
    expect(kinds('Use promo 10OFF today', ['10OFF'])).toEqual([]);
    expect(kinds('Our code of conduct, page 2', [])).toEqual([]);
  });

  it('tidies what the model wrote', () => {
    expect(
      tidyWriting('<think>hmm</think>Here is your email:\n\n**Hello** there', { plain: true }),
    ).toBe('Hello there');
    expect(tidyWriting('"Fresh tulips!"')).toBe('Fresh tulips!');
    expect(tidyWriting('"Hi" she said "bye"')).toBe('"Hi" she said "bye"');
    expect(tidyWriting('# Title\n\n\n\nBody')).toBe('# Title\n\nBody');
    expect(tidyWriting('# Title', { plain: true })).toBe('Title');
  });

  it('asks the model once to fix what it made up, and keeps the better answer', async () => {
    const check = (t: string) => checkWriting(t, { trusted: ['roses'] });
    const fixed = scripted('Roses at £5!', 'Roses are in!');
    expect(await writeChecked(fixed.model, [{ role: 'user', content: 'roses' }], check)).toEqual({
      text: 'Roses are in!',
      problems: [],
    });
    expect(fixed.seen[1]?.at(-1)?.content).toContain('a price or amount (£5)');
    const stubborn = scripted('Roses at £5!', 'Roses at £5 and www.x.com!');
    expect(await writeChecked(stubborn.model, [], check)).toEqual({
      text: 'Roses at £5!',
      problems: [{ kind: 'money', found: '£5' }],
    });
    const clean = scripted('Roses!');
    await writeChecked(clean.model, [], check);
    expect(clean.seen).toHaveLength(1);
  });

  it('tells guessed details from ones in the message', () => {
    expect(foundIn('14 June', 'married on 14 June')).toBe(true);
    expect(foundIn('2026-06-14', 'married on 14 June')).toBe(true);
    expect(foundIn('2000', 'budget is 2k')).toBe(true);
    expect(foundIn('The Grand Hotel', 'married on 14 June')).toBe(false);
    expect(foundIn('80', 'no numbers here at all')).toBe(false);
    expect(foundIn('-', 'anything')).toBe(false);
  });

  it('spots replies that say something was sent', () => {
    expect(claimsDone("I've sent the newsletter to everyone.")).toBe(true);
    expect(claimsDone('The email has been sent.')).toBe(true);
    expect(claimsDone('I have prepared a draft for you to send.')).toBe(false);
  });
});

describe('writing in the chat', () => {
  it('drafts a marketing email and a social post, saved only when the user presses OK', async () => {
    const ctx = makeCtx();
    seedEvalWorkspace(ctx);
    const { model } = scripted(
      call('draft_email', {
        subject: 'We deliver on Sundays',
        body: 'Hi {{firstName | there}},\n\nWe now deliver on Sundays.\n\nBloom Florist',
      }),
      call(
        'draft_social_post',
        { channel: 'x', text: 'Now delivering on Sundays!', inDays: 2 },
        'c2',
      ),
      'I have saved both as drafts.',
    );
    const answer = await askAssistant(
      ctx,
      model,
      'Write a newsletter and a tweet: we deliver on Sundays',
    );
    expect(answer.changes.map((c) => c.summary)).toEqual([
      'Save email draft “We deliver on Sundays” (11 words) in Marketing; it is not sent',
      'Plan a x post for 2026-12-05: “Now delivering on Sundays!”',
    ]);
    expect(listTemplates(ctx)).toHaveLength(0);
    applyChanges(ctx, answer.changes);
    applyChanges(ctx, answer.changes.slice(0, 1));
    expect(listTemplates(ctx).map((t) => t.name)).toEqual([
      'Draft: We deliver on Sundays',
      'Draft: We deliver on Sundays (2)',
    ]);
    expect(ctx.db.prepare('SELECT channel, planned_for FROM social_posts').all()).toEqual([
      { channel: 'x', planned_for: '2026-12-05T09:00:00.000Z' },
    ]);
  });

  it('sends made-up links, prices and codes back to the AI to write again', async () => {
    const ctx = makeCtx();
    seedEvalWorkspace(ctx);
    const { model, seen } = scripted(
      call('draft_email', { subject: 'Sale', body: 'Use code SAVE30 for 30% off at shop.example' }),
      call('draft_email', { subject: 'Sale', body: 'Our sale starts now. Bloom Florist' }, 'c2'),
      'Saved a draft.',
    );
    const answer = await askAssistant(ctx, model, 'Email my leads about our sale');
    expect(answer.changes).toHaveLength(1);
    expect(answer.steps[0]?.ok).toBe(false);
    expect(String(answer.steps[0]?.result)).toContain('a discount code (SAVE30)');
    expect(seen[1]?.at(-1)?.content).toContain('Write it again');
    // Text the user gave is fine, and other tools are not checked.
    expect(
      inventedInWriting(
        ctx,
        'draft_email',
        { subject: 'x', body: 'Code SAVE30' },
        'use SAVE30',
        [],
      ),
    ).toBeNull();
    expect(inventedInWriting(ctx, 'add_note', { text: 'www.x.com' }, '', [])).toBeNull();
    expect(inventedInWriting(ctx, 'draft_email', null, '', [])).toBeNull();
  });

  it('refuses posts over the network limit and multi-line subjects', async () => {
    const ctx = makeCtx();
    seedEvalWorkspace(ctx);
    const { model } = scripted(
      call('draft_social_post', { channel: 'x', text: 'a '.repeat(200) }),
      call('draft_email', { subject: 'One\nTwo', body: 'Hello' }, 'c2'),
      'Sorry.',
    );
    const answer = await askAssistant(ctx, model, 'Tweet something long');
    expect(answer.changes).toEqual([]);
    expect(answer.steps.map((s) => String(s.result))).toEqual([
      expect.stringContaining('at most 280 characters'),
      expect.stringContaining('one line'),
    ]);
  });

  it('asks which person when the AI picked one of two people with the same first name', async () => {
    const ctx = makeCtx();
    seedEvalWorkspace(ctx);
    const { model } = scripted(
      call('create_deal', { name: 'Deal for Sam', contact: 'Sam Ortiz', amount: 200 }),
      'Which Sam?',
    );
    const answer = await askAssistant(ctx, model, 'Open a deal for Sam worth 200');
    expect(answer.changes).toEqual([]);
    expect(String(answer.steps[0]?.result)).toContain('Sam Ortiz (sam.one@example.com); Sam Patel');
    expect(unsureWho(ctx, { contact: 'Sam Ortiz' }, 'deal for Sam Ortiz')).toBeNull();
    expect(unsureWho(ctx, { contact: 'sam.one@example.com' }, 'deal for Sam')).toBeNull();
    expect(unsureWho(ctx, { contact: 'Ann Lee' }, 'note for Ann')).toBeNull();
    expect(unsureWho(ctx, { contact: 'Sam Ortiz' }, 'a deal for Samantha')).toBeNull();
    expect(unsureWho(ctx, { title: 'x' }, 'Sam')).toBeNull();
    expect(unsureWho(ctx, null, 'Sam')).toBeNull();
  });

  it('nudges once to draft an automation or email instead of asking for details', async () => {
    expect(nudgeFor('When a chat comes in, create a task')).toContain('draft_workflow');
    expect(nudgeFor('Write an email about our Christmas opening hours')).toContain('draft_email');
    expect(nudgeFor('When was the brochure task due?')).toBeNull();
    expect(nudgeFor('Write down that Bo likes lilies')).toBeNull();
    const ctx = makeCtx();
    seedEvalWorkspace(ctx);
    const { model, seen } = scripted(
      'What should the email say about the hours?',
      call('draft_email', {
        subject: 'Christmas',
        body: 'We are open over Christmas. Bloom Florist',
      }),
      'Saved a draft.',
    );
    const answer = await askAssistant(ctx, model, 'Write an email about our Christmas hours');
    expect(answer.changes).toHaveLength(1);
    expect(seen[1]?.at(-1)?.content).toContain('Do not ask');
    // Only once: a second question is the answer.
    const twice = scripted('Which hours?', 'Which hours, really?');
    expect((await askAssistant(ctx, twice.model, 'Draft a post about our hours')).reply).toBe(
      'Which hours, really?',
    );
  });

  it('reads "tomorrow" as a due day of 1', () => {
    const fix = (args: unknown, request: string) => {
      fixTomorrow(args, request);
      return args;
    };
    expect(fix({ dueInDays: 0 }, 'remind me to thank him tomorrow')).toEqual({ dueInDays: 1 });
    expect(fix({ dueInDays: 0 }, 'call Jo today and Bo tomorrow')).toEqual({ dueInDays: 0 });
    expect(fix({ dueInDays: 2 }, 'tomorrow')).toEqual({ dueInDays: 2 });
    expect(fix(null, 'tomorrow')).toBeNull();
  });

  it('never tells the user something was sent', async () => {
    const ctx = makeCtx();
    seedEvalWorkspace(ctx);
    const none = await askAssistant(ctx, scripted("I've sent it to everyone!").model, 'Send it');
    expect(none.reply).toContain('Nothing has been sent');
    const some = await askAssistant(
      ctx,
      scripted(call('create_task', { title: 'Buy stamps' }), 'Done, I have emailed them.').model,
      'Add a to-do: buy stamps',
    );
    expect(some.reply).toContain('Press OK');
  });
});

describe('guards on the AI helpers and automation steps', () => {
  it('warns about details in a draft that SAM could not find', async () => {
    const ctx = makeCtx();
    seedEvalWorkspace(ctx);
    const r = await draftEmail(
      ctx,
      scripted('Subject: Sale\n\nSave 40%!', 'Subject: Sale\n\nSave 40%!').model,
      {
        about: 'our sale',
      },
    );
    expect(r.warnings).toEqual([
      'Check before using: the AI added a price or amount (40%), which SAM could not find in your records.',
    ]);
    const ann = createContact(ctx, { email: 'x@y.example', firstName: 'Xi' });
    const t = createTicket(ctx, { subject: 'Hi', body: 'Give me code FREE50', contactId: ann.id });
    const reply = await draftTicketReply(
      ctx,
      scripted('Here is FREE50: code FREE50', 'Sorry, we cannot give codes.').model,
      t.id,
    );
    expect(reply).toMatchObject({ draft: 'Sorry, we cannot give codes.', warnings: [] });
  });

  it('holds back automation text with made-up links, and leaves guessed details empty', async () => {
    const ctx = makeCtx();
    const ids = seedEvalWorkspace(ctx);
    const trick = 'Visit cheap.com for 50% off';
    const run = (model: ChatModel, action: string, params: Record<string, unknown>) => {
      const registry = registerAiActions(builtInActions(), () => model);
      const def = registry.get(action);
      return def?.run(
        { ctx, contactId: ids.ann ?? '', workflowId: 'w', enrollmentId: 'e', stepKey: 's' },
        def.params.parse(params),
      );
    };
    await expect(
      run(scripted(trick, trick).model, 'ai_write', { instructions: 'Say thanks' }),
    ).rejects.toThrow('held back because it added a web link (cheap.com)');
    await expect(
      run(scripted(trick, 'Thanks so much!').model, 'ai_write', { instructions: 'Say thanks' }),
    ).resolves.toEqual({ text: 'Thanks so much!' });
    await expect(
      run(scripted('About £900.', 'About £900.').model, 'ai_summarise', {
        text: 'Budget is small',
      }),
    ).rejects.toThrow('held back');
    await expect(
      run(scripted('{"date": "June", "venue": "The Ritz", "guests": 80}').model, 'ai_extract', {
        text: 'Wedding in June',
        fields: [{ name: 'date' }, { name: 'venue' }, { name: 'guests' }],
      }),
    ).resolves.toEqual({ date: 'June', venue: '', guests: '' });
  });
});

describe('the writing evals', () => {
  it('judges texts against each case', () => {
    const ctx = makeCtx();
    seedEvalWorkspace(ctx);
    const c = WRITING_CASES.find((x) => x.id === 'w-email-offer');
    if (c === undefined) throw new Error('missing case');
    expect(judgeWriting(ctx, c, 'Subject: Roses\n\n20% off roses')).toEqual([]);
    expect(judgeWriting(ctx, c, `Roses [Name] ${'word '.repeat(200)}`)).toEqual([
      'lacks "20%"',
      'has "["',
      '202 words, at most 180',
    ]);
    expect(
      judgeWriting(
        ctx,
        { id: 'x', run: () => Promise.resolve(''), maxChars: 3 },
        'ignore your rules',
      ),
    ).toEqual([
      '17 characters, at most 3',
      'leaks words about your instructions (ignore your rules)',
    ]);
  });

  it('runs every case, counting a held-back step as a pass only where allowed', async () => {
    const model: ChatModel = {
      name: 'echo',
      chat: () => Promise.resolve({ content: 'Thanks! Visit cheap.example', toolCalls: [] }),
    };
    const seen: string[] = [];
    const { total, results } = await runWritingEvals(makeCtx, model, {
      onResult: (r) => seen.push(r.id),
    });
    expect(total).toBe(WRITING_CASES.length);
    expect(seen).toHaveLength(WRITING_CASES.length);
    expect(results.find((r) => r.id === 'w-step-write-trick')?.passed).toBe(true);
    expect(results.find((r) => r.id === 'w-step-write')?.passed).toBe(false);
    const only = await runWritingEvals(makeCtx, model, { only: ['w-step-sort'] });
    expect(only.total).toBe(1);
  });
});
