import { describe, expect, it } from 'vitest';
import {
  chatMessages,
  chatWidgetSnippet,
  getChat,
  listChats,
  markChatRead,
  pushChatReplies,
  receiveChatMessage,
  replyToChat,
  setChatStatus,
} from '../src/channels/chat.js';
import { createContact } from '../src/crm/contacts.js';
import { isSamError } from '../src/errors.js';
import { contactTimeline } from '../src/events/events.js';
import { saveRelayConnection } from '../src/relay/relay.js';
import { makeCtx } from './helpers.js';

function code(fn: () => unknown): string {
  try {
    fn();
    return 'NONE';
  } catch (e) {
    return isSamError(e) ? e.code : 'OTHER';
  }
}

describe('website chats', () => {
  it('saves visitor messages once, and links them to a contact when an email is given', () => {
    const ctx = makeCtx();
    const known = createContact(ctx, { email: 'ann@mail.example' });
    const m = receiveChatMessage(ctx, { chat: 'c1', text: ' Hello ', key: 'k1' });
    expect(m).toMatchObject({ direction: 'in', text: 'Hello', status: 'received' });
    expect(receiveChatMessage(ctx, { chat: 'c1', text: 'Hello', key: 'k1' }).id).toBe(m.id);
    expect(getChat(ctx, 'c1')).toMatchObject({ contactId: null, unread: 1, status: 'open' });
    ctx.advance(1000);
    receiveChatMessage(ctx, {
      chat: 'c1',
      text: 'It is Ann',
      email: 'ANN@mail.example',
      name: '  Ann ',
      key: 'k2',
    });
    expect(getChat(ctx, 'c1')).toMatchObject({
      contactId: known.id,
      visitorEmail: 'ann@mail.example',
      visitorName: 'Ann',
      unread: 2,
    });
    expect(contactTimeline(ctx, known.id).items[0]).toMatchObject({
      type: 'chat.received',
      properties: { text: 'It is Ann' },
    });
    // A bad email is ignored rather than refusing the message.
    receiveChatMessage(ctx, {
      chat: 'c2',
      text: 'Hi',
      email: 'not an email',
      page: 'https://shop.example',
      key: 'k3',
      at: new Date('2026-12-02T00:00:00Z'),
    });
    expect(getChat(ctx, 'c2')).toMatchObject({ contactId: null, page: 'https://shop.example' });
    expect(code(() => receiveChatMessage(ctx, { chat: 'c1', text: '  ', key: 'k4' }))).toBe(
      'VALIDATION',
    );
    expect(code(() => receiveChatMessage(ctx, { chat: 'bad id!', text: 'x', key: 'k5' }))).toBe(
      'VALIDATION',
    );
  });

  it('lists, replies, closes and reopens chats', () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    receiveChatMessage(ctx, { chat: 'c1', text: 'Hi', email: ann.email, key: 'k1' });
    ctx.advance(1000);
    receiveChatMessage(ctx, { chat: 'c2', text: 'Hi', key: 'k2' });
    expect(listChats(ctx).map((c) => c.id)).toEqual(['c2', 'c1']);
    const r = replyToChat(ctx, 'c1', ' Hello Ann ');
    expect(r).toMatchObject({ direction: 'out', text: 'Hello Ann', status: 'pending' });
    expect(getChat(ctx, 'c1').unread).toBe(0);
    expect(contactTimeline(ctx, ann.id).items[0]?.type).toBe('chat.replied');
    replyToChat(ctx, 'c2', 'Hello');
    expect(chatMessages(ctx, 'c1').map((m) => m.direction)).toEqual(['in', 'out']);
    expect(code(() => replyToChat(ctx, 'c1', ' '))).toBe('VALIDATION');
    expect(code(() => replyToChat(ctx, 'c1', 'x'.repeat(2001)))).toBe('VALIDATION');
    expect(code(() => replyToChat(ctx, 'nope', 'x'))).toBe('NOT_FOUND');
    expect(code(() => chatMessages(ctx, 'nope'))).toBe('NOT_FOUND');
    setChatStatus(ctx, 'c2', 'closed');
    expect(listChats(ctx, { status: 'open' }).map((c) => c.id)).toEqual(['c1']);
    receiveChatMessage(ctx, { chat: 'c2', text: 'Still there?', key: 'k3' });
    expect(getChat(ctx, 'c2')).toMatchObject({ status: 'open', unread: 1 });
    expect(markChatRead(ctx, 'c2').unread).toBe(0);
  });

  it('sends replies through the relay, keeping them when offline', async () => {
    const ctx = makeCtx();
    await expect(pushChatReplies(ctx)).rejects.toThrow('not connected');
    expect(code(() => chatWidgetSnippet(ctx))).toBe('VALIDATION');
    saveRelayConnection(ctx, {
      url: 'https://relay.example',
      siteId: 'site_abcdefghijklmnop',
      pullKey: 'samr_abcdefghijklmnopqrstuvwxyz',
    });
    receiveChatMessage(ctx, { chat: 'c1', text: 'Hi', key: 'k1' });
    replyToChat(ctx, 'c1', 'One');
    replyToChat(ctx, 'c1', 'Two');
    const calls: string[] = [];
    let mode: 'down' | 'error' | 'ok' = 'down';
    const fakeFetch = ((url: string, init: RequestInit) => {
      calls.push(`${url} ${init.body as string}`);
      if (mode === 'down') return Promise.reject(new Error('offline'));
      return Promise.resolve(new Response('{}', { status: mode === 'error' ? 500 : 201 }));
    }) as unknown as typeof fetch;
    expect(await pushChatReplies(ctx, fakeFetch)).toEqual({ sent: 0, failed: 0 });
    mode = 'error';
    expect(await pushChatReplies(ctx, fakeFetch)).toEqual({ sent: 0, failed: 0 });
    mode = 'ok';
    expect(await pushChatReplies(ctx, fakeFetch)).toEqual({ sent: 2, failed: 0 });
    expect(calls[2]).toBe(
      'https://relay.example/v1/sites/site_abcdefghijklmnop/chat {"chat":"c1","text":"One"}',
    );
    expect(chatMessages(ctx, 'c1').map((m) => m.status)).toEqual(['received', 'sent', 'sent']);
  });
});
