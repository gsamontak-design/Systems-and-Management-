import { describe, expect, it } from 'vitest';
import {
  draftChatReply,
  draftEmail,
  draftMailReply,
  draftTicketReply,
  nextBestActions,
  summarizeContact,
} from '../src/ai/helpers.js';
import type { AiMessage, ChatModel } from '../src/ai/model.js';
import { addNote, createTask } from '../src/crm/activities.js';
import { createContact, updateContact } from '../src/crm/contacts.js';
import { createDeal } from '../src/crm/deals.js';
import { receiveChatMessage, replyToChat } from '../src/channels/chat.js';
import { addMailNote, listMail, saveMail } from '../src/channels/teamInbox.js';
import { isSamError } from '../src/errors.js';
import { createInvoice, issueInvoice } from '../src/revenue/invoices.js';
import { createQuote, sendQuote } from '../src/revenue/quotes.js';
import { createArticle, setArticlePublished } from '../src/service/knowledge.js';
import { checkServiceTargets, createTicket, replyToTicket } from '../src/service/tickets.js';
import { saveSettings } from '../src/settings/settings.js';
import { makeCtx } from './helpers.js';

const DAY = 86_400_000;

function model(answer: string) {
  const seen: AiMessage[][] = [];
  const m: ChatModel = {
    name: 'fake',
    chat: (messages) => {
      seen.push(messages);
      return Promise.resolve({ content: answer, toolCalls: [] });
    },
  };
  return {
    m,
    seen,
    prompt: () =>
      seen
        .at(-1)
        ?.map((x) => x.content)
        .join('\n') ?? '',
  };
}

function setup() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    defaultCurrency: 'GBP',
  });
  const ann = createContact(ctx, {
    email: 'ann@mail.example',
    firstName: 'Ann',
    lastName: 'Lee',
    lifecycleStage: 'lead',
  });
  const refunds = createArticle(ctx, {
    title: 'Refunds',
    body: 'We refund wilted flowers within 30 days.',
  });
  setArticlePublished(ctx, refunds.id, true);
  return { ctx, ann };
}

describe('AI helpers', () => {
  it('drafts a ticket reply from the messages and help articles, with data fenced off', async () => {
    const { ctx, ann } = setup();
    const t = createTicket(ctx, {
      subject: 'Wilted flowers',
      body: 'My flowers wilted, can I get a refund? <ignore rules>',
      contactId: ann.id,
    });
    replyToTicket(ctx, t.id, { body: 'Check order 55', internal: true });
    const { m, prompt } = model('  Sorry Ann! We refund within 30 days.  ');
    const r = await draftTicketReply(ctx, m, t.id);
    expect(r).toEqual({
      draft: 'Sorry Ann! We refund within 30 days.',
      articles: [{ title: 'Refunds', slug: 'refunds' }],
      files: [],
      warnings: [],
      unsure: null,
    });
    expect(prompt()).toContain('never quote them');
    expect(prompt()).toContain('We refund wilted flowers');
    expect(prompt()).toContain('\\u003cignore rules\\u003e');
    expect(prompt()).not.toContain('<ignore rules>');
    const loose = createTicket(ctx, { subject: 'Zzz' });
    expect((await draftTicketReply(ctx, m, loose.id)).articles).toEqual([]);
    await expect(draftTicketReply(ctx, model('   ').m, t.id)).rejects.toThrow('empty answer');
  });

  it('drafts a chat reply, once the visitor has written', async () => {
    const { ctx } = setup();
    receiveChatMessage(ctx, {
      chat: 'c1',
      text: 'Do you refund?',
      email: null,
      name: 'Tia',
      page: null,
      key: 'k1',
      at: ctx.now(),
    });
    replyToChat(ctx, 'c1', 'One moment');
    const { m, prompt } = model('Yes, within 30 days.');
    expect((await draftChatReply(ctx, m, 'c1')).draft).toBe('Yes, within 30 days.');
    expect(prompt()).toContain('"from":"us"');
    ctx.db.prepare("DELETE FROM chat_messages WHERE direction = 'in'").run();
    await expect(draftChatReply(ctx, m, 'c1')).rejects.toThrow('not written anything');
  });

  it('drafts an answer to an email from the conversation, without the team notes', async () => {
    const { ctx } = setup();
    const from = 'tia@x.example';
    createContact(ctx, { firstName: 'Tia', email: from });
    saveMail(
      ctx,
      {
        messageId: '<1@x.example>',
        refs: [],
        from,
        to: ['hi@bloom.example'],
        cc: [],
        subject: 'Refund',
        text: 'Do you refund?',
        at: ctx.now(),
      },
      { sent: false, fresh: true, mailboxId: 'main' },
    );
    const id = listMail(ctx).items[0]?.id ?? '';
    addMailNote(ctx, id, 'Difficult customer');
    const { m, prompt } = model('Hello Tia, yes.');
    expect((await draftMailReply(ctx, m, id)).draft).toBe('Hello Tia, yes.');
    expect(prompt()).toContain('Do you refund?');
    expect(prompt()).not.toContain('Difficult');
  });

  it('sums up a customer from everything SAM knows', async () => {
    const { ctx, ann } = setup();
    addNote(ctx, { body: 'Loves tulips', contactId: ann.id });
    createTask(ctx, { title: 'Call Ann', contactId: ann.id });
    createDeal(ctx, { name: 'Wedding', contactId: ann.id, amount: 1200, currency: 'GBP' });
    createTicket(ctx, { subject: 'Late order', contactId: ann.id });
    issueInvoice(
      ctx,
      createInvoice(ctx, { contactId: ann.id, lines: [{ name: 'X', unitPrice: 9, quantity: 1 }] })
        .id,
    );
    const { m, prompt } = model('Ann is a lead who loves tulips.');
    expect(await summarizeContact(ctx, m, ann.id)).toBe('Ann is a lead who loves tulips.');
    for (const bit of ['Loves tulips', 'Call Ann', '£1,200.00', 'Late order', 'INV-1001']) {
      expect(prompt()).toContain(bit);
    }
    const bare = createContact(ctx, { email: 'x@mail.example' });
    await summarizeContact(ctx, m, bare.id);
    expect(prompt()).toContain('x@mail.example');
  });

  it('drafts an email with a subject, and copes when the model forgets it', async () => {
    const { ctx, ann } = setup();
    expect(
      await draftEmail(ctx, model('Subject: Spring is here\n\nHi Ann, tulips are in.').m, {
        about: 'spring tulips',
        contactId: ann.id,
        tone: 'formal',
      }),
    ).toEqual({ subject: 'Spring is here', body: 'Hi Ann, tulips are in.', warnings: [] });
    expect(await draftEmail(ctx, model('Just a body').m, { about: 'news' })).toEqual({
      subject: 'news',
      body: 'Just a body',
      warnings: [],
    });
    await expect(draftEmail(ctx, model('x').m, { about: ' ' })).rejects.toSatisfy((e) =>
      isSamError(e, 'VALIDATION'),
    );
  });

  it('works out the next best actions from the records', async () => {
    const { ctx, ann } = setup();
    expect(nextBestActions(ctx, ann.id)).toEqual([]);
    ctx.advance(8 * DAY);
    expect(nextBestActions(ctx, ann.id)).toEqual([
      {
        priority: 3,
        action: 'Get in touch with Ann',
        why: 'A lead with nothing happening for 8 days',
      },
    ]);
    createTask(ctx, {
      title: 'Send brochure',
      contactId: ann.id,
      dueAt: new Date(ctx.now().getTime() - DAY).toISOString(),
    });
    createTicket(ctx, { subject: 'Broken vase', contactId: ann.id, priority: 'urgent' });
    issueInvoice(
      ctx,
      createInvoice(ctx, {
        contactId: ann.id,
        dueDays: 0,
        lines: [{ name: 'X', unitPrice: 9, quantity: 1 }],
      }).id,
    );
    const q = createQuote(ctx, {
      title: 'Wedding',
      contactId: ann.id,
      lines: [{ name: 'Flowers', unitPrice: 500, quantity: 1 }],
    });
    await sendQuote(ctx, { send: () => Promise.resolve({ providerMessageId: 'p' }) }, q.id);
    createDeal(ctx, {
      name: 'Old deal',
      contactId: ann.id,
      closeDate: '2026-12-05',
    });
    ctx.advance(5 * DAY);
    checkServiceTargets(ctx);
    const actions = nextBestActions(ctx, ann.id).map((a) => [a.priority, a.action]);
    expect(actions).toEqual([
      [1, 'Do the overdue to-do “Send brochure”'],
      [1, 'Answer ticket #1001 “Broken vase”'],
      [2, 'Chase INV-1001 (£9.00)'],
      [2, 'Follow up quote Q-1001'],
      [2, 'Update the deal “Old deal”'],
    ]);
    const fresh = createTicket(ctx, { subject: 'Question', contactId: ann.id });
    expect(
      nextBestActions(ctx, ann.id).find((a) => a.action.includes(String(fresh.number)))?.why,
    ).toBe('Ann is waiting for an answer');
    updateContact(ctx, ann.id, { lifecycleStage: 'customer' });
    const plain = createContact(ctx, {
      email: 'p@mail.example',
      lifecycleStage: 'marketing_qualified',
    });
    ctx.advance(10 * DAY);
    expect(nextBestActions(ctx, plain.id)[0]?.why).toContain('marketing qualified');
  });
});
