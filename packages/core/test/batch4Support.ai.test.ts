import { describe, expect, it } from 'vitest';
import {
  createArticle,
  createCompany,
  createContact,
  createTicket,
  createUser,
  dismissTicketHint,
  draftTicketArticle,
  eraseContact,
  findTicketGroups,
  getTicket,
  linkTicket,
  linkTicketGroup,
  readNextTicketMood,
  readTicketMood,
  replyToTicket,
  setArticlePublished,
  setTicketMood,
  ticketHint,
  ticketHints,
  ticketMessages,
  ticketMoodOn,
  updateTicket,
  type ChatModel,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

function fake(...answers: unknown[]) {
  const prompts: string[] = [];
  const model: ChatModel = {
    name: 'fake',
    chat: (messages) => {
      prompts.push(messages.map((m) => m.content).join('\n'));
      const a = answers.length > 1 ? answers.shift() : answers[0];
      return Promise.resolve({
        content: typeof a === 'string' ? a : JSON.stringify(a),
        toolCalls: [],
      });
    },
  };
  return { model, prompts };
}

const ticket = (ctx: ReturnType<typeof makeCtx>, subject: string, body = subject) =>
  createTicket(ctx, { subject, channel: 'email', body });

describe('how a customer seems to feel', () => {
  it('is off until turned on, and forgets everything when turned off', async () => {
    const ctx = makeCtx();
    const t = ticket(ctx, 'It broke AGAIN');
    const { model, prompts } = fake({ mood: 'angry', intent: 'problem' });
    expect(ticketMoodOn(ctx)).toBe(false);
    expect(await readNextTicketMood(ctx, model)).toBe(false);
    expect(prompts).toEqual([]);
    setTicketMood(ctx, true);
    setTicketMood(ctx, true);
    expect(await readNextTicketMood(ctx, model)).toBe(true);
    expect(ticketHint(ctx, t.id)).toEqual({ mood: 'angry', intent: 'problem', dismissed: false });
    expect(await readNextTicketMood(ctx, model)).toBe(false);
    setTicketMood(ctx, false);
    expect(ticketHint(ctx, t.id)).toBeNull();
  });

  it('is only a guess: it changes nothing on the ticket and leaves no event', async () => {
    const ctx = makeCtx();
    const t = ticket(ctx, 'It broke');
    const events = () => ctx.db.prepare('SELECT count(*) FROM events').pluck().get();
    const before = events();
    await readTicketMood(ctx, fake({ mood: 'angry', intent: 'cancel' }).model, t.id);
    expect(getTicket(ctx, t.id)).toEqual(t);
    expect(events()).toBe(before);
  });

  it('can be called wrong, until the customer writes again', async () => {
    const ctx = makeCtx();
    setTicketMood(ctx, true);
    const t = ticket(ctx, 'Hello');
    expect(() => {
      dismissTicketHint(ctx, t.id);
    }).toThrow('was not found');
    await readNextTicketMood(ctx, fake({ mood: 'upset', intent: 'other' }).model);
    expect(Object.keys(ticketHints(ctx, [t.id, 'none']))).toEqual([t.id]);
    dismissTicketHint(ctx, t.id);
    expect(ticketHints(ctx, [t.id])).toEqual({});
    replyToTicket(ctx, t.id, { body: 'We are on it', author: 'Sam' });
    expect(await readNextTicketMood(ctx, fake({}).model)).toBe(false);
    ctx.db
      .prepare(
        `INSERT INTO ticket_messages (id, ticket_id, kind, body, created_at) VALUES ('m9', ?, 'customer', 'Thanks!', ?)`,
      )
      .run(t.id, '2026-12-03T10:00:00.000Z');
    await readNextTicketMood(ctx, fake({ mood: 'calm', intent: 'thanks' }).model);
    expect(ticketHint(ctx, t.id)).toMatchObject({ mood: 'calm', dismissed: false });
  });

  it('refuses answers it does not know, and one odd message does not hold up the rest', async () => {
    const ctx = makeCtx();
    setTicketMood(ctx, true);
    ticket(ctx, 'First');
    ctx.advance(1000);
    ticket(ctx, 'Second');
    const { model } = fake({ mood: 'furious', intent: 'x' }, 'not json', {
      mood: 'calm',
      intent: 'other',
    });
    await expect(readNextTicketMood(ctx, model)).rejects.toThrow('could not use');
    await expect(readNextTicketMood(ctx, model)).rejects.toThrow('could not use');
    expect(await readNextTicketMood(ctx, model)).toBe(false);
    const quiet = createTicket(ctx, { subject: 'Ours', channel: 'manual' });
    await expect(readTicketMood(ctx, model, quiet.id)).rejects.toThrow('has not written');
  });

  it('goes when the customer is erased', async () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@x.com' });
    const t = createTicket(ctx, {
      subject: 'a',
      channel: 'email',
      contactId: ann.id,
      body: 'help',
    });
    await readTicketMood(ctx, fake({ mood: 'calm', intent: 'question' }).model, t.id);
    eraseContact(ctx, ann.id, 'ann@x.com');
    expect(ticketHint(ctx, t.id)).toBeNull();
  });
});

describe('tickets about the same problem', () => {
  it('are only proposed; a person links the ones that belong together', async () => {
    const ctx = makeCtx();
    const [a, b, c, d] = ['Page is blank', 'Blank page', 'Refund please', 'White page'].map((s) =>
      ticket(ctx, s),
    );
    if (!a || !b || !c || !d) throw new Error('no tickets');
    const { model, prompts } = fake({
      groups: [
        { about: 'Blank page', tickets: [d.number, a.number, b.number, 999, a.number] },
        { about: 'Twice', tickets: [a.number, c.number] },
      ],
    });
    const found = await findTicketGroups(ctx, model);
    expect(found.looked).toBe(4);
    expect(found.groups).toHaveLength(1);
    expect(found.groups[0]).toMatchObject({ about: 'Blank page', main: { id: a.id } });
    expect(found.groups[0]?.others.map((o) => o.id)).toEqual([b.id, d.id]);
    expect(prompts[0]).toContain('<data>');
    expect(getTicket(ctx, b.id).problemId).toBeNull();
    linkTicketGroup(ctx, a.id, [b.id, b.id]);
    expect(getTicket(ctx, b.id).problemId).toBe(a.id);
    expect(getTicket(ctx, d.id).problemId).toBeNull();
  });

  it('go under the one that has reports already, all or none', async () => {
    const ctx = makeCtx();
    const [a, b, c, d] = ['One', 'Two', 'Three', 'Four'].map((s) => ticket(ctx, s));
    if (!a || !b || !c || !d) throw new Error('no tickets');
    linkTicket(ctx, c.id, b.id);
    const { model } = fake({ groups: [{ about: 'x', tickets: [a.number, b.number] }] });
    expect((await findTicketGroups(ctx, model)).groups[0]?.main.id).toBe(b.id);
    expect(() => linkTicketGroup(ctx, b.id, [a.id, 'none'])).toThrow('was not found');
    expect(getTicket(ctx, a.id).problemId).toBeNull();
    expect(() => linkTicketGroup(ctx, b.id, [])).toThrow('Tick at least one');
  });

  it('copes with too few tickets and with an odd answer', async () => {
    const ctx = makeCtx();
    ticket(ctx, 'One');
    expect(await findTicketGroups(ctx, fake('no').model)).toEqual({ groups: [], looked: 1 });
    ticket(ctx, 'Two');
    await expect(findTicketGroups(ctx, fake('no').model)).rejects.toThrow('could not use');
  });
});

describe('a help article from a solved ticket', () => {
  function solved() {
    const ctx = makeCtx();
    createUser(ctx, {
      email: 'kim@bloom.example',
      name: 'Kim Bell',
      role: 'owner',
      password: 'correct horse battery',
    });
    const acme = createCompany(ctx, { name: 'Acme Ltd' });
    const ann = createContact(ctx, {
      firstName: 'Ann',
      lastName: 'Leroy',
      email: 'ann@acme.example',
      phone: '+44 7700 900111',
      companyId: acme.id,
    });
    const t = createTicket(ctx, {
      subject: 'Login fails for Acme Ltd',
      channel: 'email',
      contactId: ann.id,
      companyId: acme.id,
      body: 'Ann Leroy here, ann@acme.example. I can not log in.',
    });
    replyToTicket(ctx, t.id, { body: 'Hi Ann, clear your cookies. Kim', author: 'Kim' });
    replyToTicket(ctx, t.id, { body: 'Ann is difficult', author: 'Kim', internal: true });
    return { ctx, t };
  }

  it('gives the AI no customer details, and takes out any it writes', async () => {
    const { ctx, t } = solved();
    updateTicket(ctx, t.id, { status: 'solved' });
    const old = createArticle(ctx, { title: 'Login fails', body: 'Login help' });
    setArticlePublished(ctx, old.id, true);
    const { model, prompts } = fake(
      'Title: Why can I not log in?\n\nAnn Leroy of Acme Ltd could not log in.\n\n1. Clear your cookies.',
    );
    const draft = await draftTicketArticle(ctx, model, t.id);
    for (const word of ['Ann', 'Leroy', 'Acme', 'acme.example', '900111', 'Kim', 'difficult']) {
      expect(prompts[0]).not.toContain(word);
    }
    expect(prompts[0]).toContain('clear your cookies');
    expect(draft.title).toBe('Why can I not log in?');
    expect(draft.body).toBe('[…] of […] could not log in.\n\n1. Clear your cookies.');
    expect(draft.similar.map((s) => s.id)).toEqual([old.id]);
    // Nothing is saved or published by itself.
    expect(ctx.db.prepare('SELECT count(*) FROM kb_articles').pluck().get()).toBe(1);
  });

  it('copes with an answer without a title', async () => {
    const { ctx, t } = solved();
    updateTicket(ctx, t.id, { status: 'solved' });
    const draft = await draftTicketArticle(ctx, fake('Clear your cookies.').model, t.id);
    expect(draft).toMatchObject({ title: 'Login fails for […]', body: 'Clear your cookies.' });
  });

  it('waits until it is solved and someone answered', async () => {
    const { ctx, t } = solved();
    const { model } = fake('x');
    await expect(draftTicketArticle(ctx, model, t.id)).rejects.toThrow('Solve the ticket first');
    const quiet = ticket(ctx, 'Hm');
    updateTicket(ctx, quiet.id, { status: 'solved' });
    await expect(draftTicketArticle(ctx, model, quiet.id)).rejects.toThrow('Nobody answered');
    expect(ticketMessages(ctx, quiet.id)).toHaveLength(1);
  });
});
