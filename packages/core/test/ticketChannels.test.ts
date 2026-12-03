import { describe, expect, it } from 'vitest';
import { chatMessages, receiveChatMessage, replyToChat } from '../src/channels/chat.js';
import type { EmailTransport, OutgoingEmail } from '../src/channels/email.js';
import { receiveEmail, type IncomingEmail } from '../src/channels/replies.js';
import type { OutgoingSms, SmsTransport } from '../src/channels/sms.js';
import { createContact } from '../src/crm/contacts.js';
import { isSamError } from '../src/errors.js';
import { saveSettings } from '../src/settings/settings.js';
import { answerTicket, ticketFromChat } from '../src/service/ticketChannels.js';
import { createTicket, getTicket, ticketMessages } from '../src/service/tickets.js';
import { makeCtx, type TestCtx } from './helpers.js';

function settings(ctx: TestCtx) {
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom Help',
    fromEmail: 'help@bloom.example',
    replyTo: 'support@bloom.example',
    postalAddress: '1 Market St',
  });
}

function mailbox(fail = false): EmailTransport & { sent: OutgoingEmail[] } {
  const sent: OutgoingEmail[] = [];
  return {
    sent,
    send: (e) => {
      if (fail) return Promise.reject(new Error('SMTP down'));
      sent.push(e);
      return Promise.resolve({ providerMessageId: `<${e.messageId}@bloom.example>` });
    },
  };
}

const mail = (over: Partial<IncomingEmail>): IncomingEmail => ({
  messageId: '<in1@mail.example>',
  from: 'zed@mail.example',
  subject: 'My order',
  replyTo: [],
  text: 'It has not arrived',
  headers: {},
  ...over,
});

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'NONE';
  } catch (e) {
    return isSamError(e) ? e.code : 'OTHER';
  }
}

describe('tickets from website chats', () => {
  it('keeps the chat and the ticket in step', async () => {
    const ctx = makeCtx();
    receiveChatMessage(ctx, {
      chat: 'c1',
      text: 'My flowers are wilting',
      email: 'ann@mail.example',
      key: 'k1',
    });
    ctx.advance(60_000);
    replyToChat(ctx, 'c1', 'Oh no! Since when?');
    const t = ticketFromChat(ctx, 'c1', { priority: 'high', assignee: 'Sam', tags: ['quality'] });
    expect(t).toMatchObject({
      subject: 'My flowers are wilting',
      channel: 'chat',
      priority: 'high',
    });
    expect(ticketMessages(ctx, t.id).map((m) => [m.kind, m.body])).toEqual([
      ['customer', 'My flowers are wilting'],
      ['reply', 'Oh no! Since when?'],
    ]);
    // New chat messages land on the ticket too.
    ctx.advance(60_000);
    receiveChatMessage(ctx, { chat: 'c1', text: 'Since yesterday', key: 'k2' });
    expect(ticketMessages(ctx, t.id).at(-1)).toMatchObject({
      kind: 'customer',
      body: 'Since yesterday',
    });
    // Answers go back into the chat.
    const a = await answerTicket(ctx, t.id, { body: 'We will send new ones today' });
    expect(a.sentBy).toBe('chat');
    expect(chatMessages(ctx, 'c1').at(-1)).toMatchObject({ direction: 'out', status: 'pending' });
    expect(await code(Promise.resolve().then(() => ticketFromChat(ctx, 'c1')))).toBe('CONFLICT');
    // A long first message is shortened for the subject; a chat with no visitor message too.
    receiveChatMessage(ctx, { chat: 'c2', text: 'x'.repeat(100), key: 'k3' });
    expect(ticketFromChat(ctx, 'c2').subject).toHaveLength(80);
    receiveChatMessage(ctx, { chat: 'c3', text: 'hi', key: 'k4' });
    ctx.db.prepare("DELETE FROM chat_messages WHERE chat_id = 'c3'").run();
    expect(ticketFromChat(ctx, 'c3', { subject: 'Call back' }).subject).toBe('Call back');
    receiveChatMessage(ctx, { chat: 'c4', text: 'yo', key: 'k5' });
    ctx.db.prepare("DELETE FROM chat_messages WHERE chat_id = 'c4'").run();
    expect(ticketFromChat(ctx, 'c4').subject).toBe('Website chat');
  });
});

describe('tickets by email', () => {
  it('turns new support email into tickets and threads the answers', async () => {
    const ctx = makeCtx();
    settings(ctx);
    const r = receiveEmail(ctx, mail({}), { newMailTickets: true });
    expect(r.action).toBe('replied');
    const ticket = getTicket(ctx, r.ticketId ?? '');
    expect(ticket).toMatchObject({ subject: 'My order', channel: 'email', number: 1001 });
    // The same email again does nothing.
    expect(receiveEmail(ctx, mail({}), { newMailTickets: true }).action).toBe('duplicate');

    const box = mailbox();
    const a = await answerTicket(ctx, ticket.id, { body: 'It ships **today**.' }, { email: box });
    expect(a.sentBy).toBe('email');
    expect(box.sent[0]).toMatchObject({
      to: 'zed@mail.example',
      from: { name: 'Bloom Help', address: 'help@bloom.example' },
      replyTo: 'support@bloom.example',
      subject: 'Re: My order [#1001]',
      headers: { 'In-Reply-To': '<in1@mail.example>', References: '<in1@mail.example>' },
    });
    expect(box.sent[0]?.html).toContain('<strong>today</strong>');

    // The customer's reply to that email goes on the ticket and reopens it.
    receiveEmail(
      ctx,
      mail({
        messageId: '<in2@mail.example>',
        subject: 'Re: My order [#1001]',
        replyTo: [`<${a.message.id}@bloom.example>`],
        text: 'Thanks!\n\nOn Thu, Bloom wrote:\n> It ships today',
      }),
    );
    expect(ticketMessages(ctx, ticket.id).at(-1)).toMatchObject({
      kind: 'customer',
      body: 'Thanks!',
    });
    // A fresh email with the ticket number in the subject joins it too, only from its customer.
    receiveEmail(
      ctx,
      mail({ messageId: '<in3@mail.example>', subject: 'About [#1001]', text: 'One more thing' }),
    );
    expect(ticketMessages(ctx, ticket.id).at(-1)?.body).toBe('One more thing');
    createContact(ctx, { email: 'eve@mail.example' });
    const eve = receiveEmail(
      ctx,
      mail({
        messageId: '<e1@mail.example>',
        from: 'eve@mail.example',
        subject: '[#1001]',
        text: '',
      }),
      { newMailTickets: true },
    );
    expect(eve.ticketId).not.toBe(ticket.id);
    expect(ticketMessages(ctx, eve.ticketId ?? '')[0]?.body).toBe('[#1001]');

    // The next answer threads with the customer's latest email.
    await answerTicket(ctx, ticket.id, { body: 'Noted' }, { email: box });
    expect(box.sent[1]?.headers['In-Reply-To']).toBe('<in3@mail.example>');
  });

  it('keeps the answer when sending fails, and says why', async () => {
    const ctx = makeCtx();
    const zed = createContact(ctx, { email: 'zed@mail.example' });
    const t = createTicket(ctx, { subject: 'Help', contactId: zed.id, channel: 'email' });
    expect(await code(answerTicket(ctx, t.id, { body: 'Hi' }, { email: mailbox() }))).toBe(
      'VALIDATION',
    );
    settings(ctx);
    expect(await code(answerTicket(ctx, t.id, { body: 'Hi' }, { email: mailbox(true) }))).toBe(
      'CONFLICT',
    );
    expect(ticketMessages(ctx, t.id).filter((m) => m.kind === 'reply')).toHaveLength(2);
    const row = ctx.db
      .prepare("SELECT status, status_reason FROM messages WHERE status = 'failed'")
      .get();
    expect(row).toEqual({ status: 'failed', status_reason: 'SMTP down' });
    // Without a way to send, or for a note, it is only saved.
    expect((await answerTicket(ctx, t.id, { body: 'Hi' })).sentBy).toBeNull();
    expect(
      (await answerTicket(ctx, t.id, { body: 'FYI', internal: true }, { email: mailbox() })).sentBy,
    ).toBeNull();
    const noEmail = createContact(ctx, { phone: '+447700900123' });
    const t2 = createTicket(ctx, { subject: 'Call', contactId: noEmail.id, channel: 'phone' });
    expect(await code(answerTicket(ctx, t2.id, { body: 'Hi' }, { email: mailbox() }))).toBe(
      'VALIDATION',
    );
  });
});

describe('tickets by text', () => {
  it('answers by text message', async () => {
    const ctx = makeCtx();
    settings(ctx);
    const ann = createContact(ctx, { phone: '+447700900123' });
    const t = createTicket(ctx, { subject: 'Text', contactId: ann.id, channel: 'sms' });
    const sent: OutgoingSms[] = [];
    const sms: SmsTransport = {
      send: (m) => {
        sent.push(m);
        return Promise.resolve({ providerMessageId: 'SM1' });
      },
    };
    expect((await answerTicket(ctx, t.id, { body: 'Your order is ready' }, { sms })).sentBy).toBe(
      'sms',
    );
    expect(sent[0]?.text).toBe('Your order is ready');
  });
});
