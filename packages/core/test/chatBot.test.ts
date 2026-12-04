import { describe, expect, it } from 'vitest';
import { chatMessages, getChat, receiveChatMessage, replyToChat } from '../src/channels/chat.js';
import { answerVisitor, botReply, getChatBot, saveChatBot } from '../src/channels/chatBot.js';
import { saveRelayConnection } from '../src/relay/relay.js';
import { createBookingPage, updateBookingPage } from '../src/service/booking.js';
import { createArticle, setArticlePublished } from '../src/service/knowledge.js';
import { saveSettings } from '../src/settings/settings.js';
import { makeCtx } from './helpers.js';

function setup() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
  const art = createArticle(ctx, { title: 'Sunday delivery', body: 'We deliver on Sundays.' });
  setArticlePublished(ctx, art.id, true);
  createArticle(ctx, { title: 'Secret draft', body: 'Sundays are secret.' });
  const page = createBookingPage(ctx, { title: 'Intro call', durationMinutes: 30 });
  let n = 0;
  const say = (text: string, chat = 'chat_one') => {
    n += 1;
    return receiveChatMessage(ctx, { chat, text, key: `k${String(n)}`, email: 'vic@x.example' });
  };
  return { ctx, page, say };
}

describe('instant answers in website chat', () => {
  it('stays off until turned on', () => {
    const { ctx, say } = setup();
    expect(getChatBot(ctx)).toEqual({ on: false });
    expect(answerVisitor(ctx, say('Do you deliver on Sundays?'))).toBeNull();
  });

  it('answers with matching articles and a booking link, then lets people take over', () => {
    const { ctx, page, say } = setup();
    expect(() => saveChatBot(ctx, { on: true, bookingPage: 'nope' })).toThrow();
    saveChatBot(ctx, { on: true, bookingPage: page.id });
    // Without the relay there are no links, just titles.
    expect(botReply(ctx, 'Do you deliver on Sundays?', false)).toBe(
      '🤖 These might help:\n- Sunday delivery',
    );
    saveRelayConnection(ctx, {
      url: 'https://relay.example',
      siteId: 'site_abcdefghijklmnop',
      pullKey: 'samr_abcdefghijklmnopqrstuvwxyz',
    });
    const first = say('Hi, do you deliver on Sundays?');
    const reply = answerVisitor(ctx, first);
    expect(reply?.text).toBe(
      '🤖 These might help:\n- Sunday delivery: https://relay.example/s/site_abcdefghijklmnop/help/sunday-delivery',
    );
    // A repeat of the same message isn't answered twice; the chat still shows as new.
    expect(answerVisitor(ctx, first)).toBeNull();
    expect(getChat(ctx, 'chat_one').unread).toBe(1);
    expect(answerVisitor(ctx, say('Can I book a call?'))?.text).toBe(
      '🤖 You can book a time here: https://relay.example/s/site_abcdefghijklmnop/book/intro-call',
    );
    // Nothing matches and it isn't their first message: it stays quiet.
    expect(answerVisitor(ctx, say('ok'))).toBeNull();
    // Once a person answers, the helper stays out of it for half an hour.
    replyToChat(ctx, 'chat_one', 'Hi Vic, Anna here');
    expect(answerVisitor(ctx, say('Sundays?'))).toBeNull();
    ctx.advance(31 * 60_000);
    expect(answerVisitor(ctx, say('Sundays?'))?.text).toContain('Sunday delivery');
    expect(answerVisitor(ctx, replyToChat(ctx, 'chat_one', 'x'))).toBeNull();
    expect(chatMessages(ctx, 'chat_one').filter((m) => m.text.startsWith('🤖'))).toHaveLength(3);
  });

  it('says the business’s own words when nothing matches a first message', () => {
    const { ctx, page, say } = setup();
    saveChatBot(ctx, { on: true });
    expect(answerVisitor(ctx, say('hello'))?.text).toBe(
      '🤖 Thanks for your message! Someone from Bloom will reply soon.',
    );
    saveChatBot(ctx, { on: true, fallback: 'We reply within the hour.', bookingPage: page.id });
    expect(answerVisitor(ctx, say('hello', 'chat_two'))?.text).toBe('🤖 We reply within the hour.');
    // A booking page that was switched off isn't offered.
    updateBookingPage(ctx, page.id, { active: false });
    saveRelayConnection(ctx, {
      url: 'https://relay.example',
      siteId: 'site_abcdefghijklmnop',
      pullKey: 'samr_abcdefghijklmnopqrstuvwxyz',
    });
    expect(botReply(ctx, 'book a call', false)).toBeNull();
    ctx.db.prepare('DELETE FROM booking_pages').run();
    expect(botReply(ctx, 'book a call', false)).toBeNull();
    // Closed chats are left alone.
    const m = say('hello', 'chat_three');
    ctx.db.prepare("UPDATE chats SET status = 'closed' WHERE id = 'chat_three'").run();
    expect(answerVisitor(ctx, m)).toBeNull();
  });
});
