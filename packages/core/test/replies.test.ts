import { describe, expect, it } from 'vitest';
import { receiveEmail, replyText, type IncomingEmail } from '../src/channels/replies.js';
import { suppressionReason } from '../src/channels/consent.js';
import { createContact } from '../src/crm/contacts.js';
import { contactTimeline } from '../src/events/events.js';
import { makeCtx, type TestCtx } from './helpers.js';

const base: IncomingEmail = {
  messageId: '<m@x>',
  from: 'ann@mail.example',
  subject: 'Hello',
  replyTo: [],
  text: 'Hi there',
  headers: {},
};

function setup() {
  const ctx = makeCtx();
  const ann = createContact(ctx, { email: 'ann@mail.example' });
  ctx.db
    .prepare(
      `INSERT INTO messages (id, channel, contact_id, to_address, status, created_at)
       VALUES ('msg1', 'email', ?, 'ann@mail.example', 'sent', '2026-12-01T00:00:00.000Z')`,
    )
    .run(ann.id);
  return { ctx, ann };
}

const last = (ctx: TestCtx, id: string) => contactTimeline(ctx, id).items[0];

describe('the words someone wrote', () => {
  it('keeps the reply and drops the quoted email', () => {
    expect(replyText('Yes!\r\n\r\nOn Mon, 1 Dec, Bloom wrote:\r\n> x')).toBe('Yes!');
    expect(replyText('Sure\n-----Original Message-----\nFrom: Bloom')).toBe('Sure');
    expect(replyText('Ok\n________________\nFrom: Bloom')).toBe('Ok');
    expect(replyText('Fine\nFrom: Bloom <hi@bloom.example>')).toBe('Fine');
    expect(replyText('x'.repeat(3000))).toHaveLength(2000);
  });
});

describe('email arriving in the mailbox', () => {
  it('counts each email once, even without a Message-ID', () => {
    const { ctx, ann } = setup();
    expect(receiveEmail(ctx, base)).toEqual({ action: 'replied', contactId: ann.id });
    expect(receiveEmail(ctx, base).action).toBe('duplicate');
    const noId = { ...base, messageId: null };
    expect(receiveEmail(ctx, noId).action).toBe('replied');
    expect(receiveEmail(ctx, noId).action).toBe('duplicate');
  });

  it('matches replies sent from another address by the email they answer', () => {
    const { ctx, ann } = setup();
    const r = receiveEmail(ctx, {
      ...base,
      from: 'ann.work@corp.example',
      replyTo: ['<other@x>', '<msg1@bloom.example>'],
      at: new Date('2027-01-01T00:00:00Z'), // a wrong clock: saved as now
    });
    expect(r).toEqual({ action: 'replied', contactId: ann.id });
    expect(last(ctx, ann.id)).toMatchObject({
      occurredAt: '2026-12-03T00:00:00.000Z',
      properties: { messageId: 'msg1' },
    });
    expect(receiveEmail(ctx, { ...base, messageId: '<z@x>', from: 'nobody' }).action).toBe(
      'unknown_sender',
    );
  });

  it('spots automatic replies in their many forms', () => {
    const { ctx } = setup();
    const auto = (over: Partial<IncomingEmail>, n: number) =>
      receiveEmail(ctx, { ...base, messageId: `<a${String(n)}@x>`, ...over }).action;
    expect(auto({ headers: { 'auto-submitted': 'auto-replied' } }, 1)).toBe('auto_reply');
    expect(auto({ headers: { 'auto-submitted': 'no' } }, 2)).toBe('replied');
    expect(auto({ headers: { 'x-autoreply': 'yes' } }, 3)).toBe('auto_reply');
    expect(auto({ headers: { 'x-autorespond': 'yes' } }, 4)).toBe('auto_reply');
    expect(auto({ headers: { precedence: 'bulk' } }, 5)).toBe('auto_reply');
    expect(auto({ subject: 'Automatic reply: Hello' }, 6)).toBe('auto_reply');
    expect(auto({ subject: 'Out of Office' }, 7)).toBe('auto_reply');
  });

  it('honours "unsubscribe" in the reply or the subject', () => {
    const { ctx, ann } = setup();
    expect(receiveEmail(ctx, { ...base, subject: 'unsubscribe', text: '' }).action).toBe(
      'unsubscribed',
    );
    expect(suppressionReason(ctx, 'email', ann.email ?? '')).toBe('unsubscribed');
    // Only when it is the whole first line, not part of a sentence.
    expect(
      receiveEmail(ctx, {
        ...base,
        messageId: '<n@x>',
        text: 'Please do not unsubscribe me',
      }).action,
    ).toBe('replied');
  });

  it('suppresses addresses that bounce for good, but not soft bounces', () => {
    const { ctx, ann } = setup();
    const bounce = (text: string, n: number, replyTo: string[] = []) =>
      receiveEmail(ctx, {
        ...base,
        messageId: `<b${String(n)}@x>`,
        from: 'postmaster@mx.example',
        text,
        replyTo,
      });
    // The recipient isn't in the report, so it comes from the email we sent.
    expect(bounce('Status: 4.2.2 mailbox full', 1, ['<msg1@bloom.example>'])).toEqual({
      action: 'bounced',
      contactId: ann.id,
    });
    expect(suppressionReason(ctx, 'email', 'ann@mail.example')).toBeNull();
    expect(last(ctx, ann.id)).toMatchObject({ type: 'email.bounced', properties: { hard: false } });
    // An address SAM doesn't know is still suppressed.
    expect(bounce('Final-Recipient: rfc822; gone@else.example', 2).action).toBe('bounced');
    expect(suppressionReason(ctx, 'email', 'gone@else.example')).toBe('hard_bounce');
    expect(bounce('Something went wrong', 3).action).toBe('unknown_sender');
  });
});
