import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { getRelayConnection, relayPublicBaseUrl } from '../relay/relay.js';
import { getBookingPage } from '../service/booking.js';
import { searchArticles } from '../service/knowledge.js';
import { getSettings } from '../settings/settings.js';
import { chatMessages, getChat, replyToChat, type ChatMessage } from './chat.js';

/**
 * The website chat helper (like HubSpot's chatbot): when it is on, a visitor's message gets
 * an instant answer with the help-centre articles that match it, and a link to book a time
 * when they ask for a meeting. It only ever sends article links, the booking link and fixed
 * words the business wrote: never text made up by the AI, so a visitor can't make it say
 * anything. It stays quiet once someone on the team has answered in the last half hour.
 */
const BOT_KEY = 'chat_bot';

const botInput = z
  .object({
    on: z.boolean(),
    /** What it says when nothing matches, e.g. "Thanks! We'll reply within the hour." */
    fallback: z.string().trim().min(1).max(500).optional(),
    /** The booking page to offer when someone asks to meet. */
    bookingPage: z.string().min(1).optional(),
  })
  .strict();
export type ChatBotSettings = z.infer<typeof botInput>;

export function getChatBot(ctx: Ctx): ChatBotSettings {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(BOT_KEY) as
    { value: string } | undefined;
  return row === undefined ? { on: false } : (JSON.parse(row.value) as ChatBotSettings);
}

export function saveChatBot(ctx: Ctx, input: ChatBotSettings): ChatBotSettings {
  const v = parseInput(botInput, input, 'chat helper');
  if (v.bookingPage !== undefined) getBookingPage(ctx, v.bookingPage);
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(BOT_KEY, JSON.stringify(v));
  return v;
}

const MEETING = /\b(book|booking|appointment|meet|meeting|call|consultation|visit|slot)\b/i;
const QUIET_MS = 30 * 60_000;
export const BOT_MARK = '🤖 ';

/** The words the helper would answer a message with, or null to stay quiet. */
export function botReply(ctx: Ctx, text: string, firstMessage: boolean): string | null {
  const bot = getChatBot(ctx);
  if (!bot.on) return null;
  const conn = getRelayConnection(ctx);
  const base = conn === null ? null : relayPublicBaseUrl(conn);
  const parts: string[] = [];
  if (bot.bookingPage !== undefined && MEETING.test(text) && base !== null) {
    try {
      const page = getBookingPage(ctx, bot.bookingPage);
      if (page.active) parts.push(`You can book a time here: ${base}/book/${page.slug}`);
    } catch (error) {
      if (!(error instanceof SamError)) throw error;
    }
  }
  const matches = searchArticles(ctx, text.slice(0, 500), { publishedOnly: true, limit: 3 });
  if (matches.length > 0) {
    parts.push(
      'These might help:\n' +
        matches
          .map((m) =>
            base === null
              ? `- ${m.article.title}`
              : `- ${m.article.title}: ${base}/help/${m.article.slug}`,
          )
          .join('\n'),
    );
  }
  if (parts.length === 0) {
    if (!firstMessage) return null;
    parts.push(
      bot.fallback ??
        `Thanks for your message! Someone from ${getSettings(ctx)?.businessName ?? 'the team'} will reply soon.`,
    );
  }
  return `${BOT_MARK}${parts.join('\n\n')}`;
}

/**
 * Answers a visitor's new message if the helper is on and nobody on the team is in the
 * conversation. Returns the reply, or null.
 */
export function answerVisitor(ctx: Ctx, message: ChatMessage): ChatMessage | null {
  if (message.direction !== 'in') return null;
  const chat = getChat(ctx, message.chatId);
  if (chat.status !== 'open') return null;
  const all = chatMessages(ctx, chat.id);
  // Already answered this message (a repeat delivery).
  const after = all.slice(all.findIndex((m) => m.id === message.id) + 1);
  if (after.some((m) => m.direction === 'out')) return null;
  const since = ctx.now().getTime() - QUIET_MS;
  const person = all.some(
    (m) =>
      m.direction === 'out' &&
      !m.text.startsWith(BOT_MARK) &&
      new Date(m.createdAt).getTime() > since,
  );
  if (person) return null;
  const first = all.filter((m) => m.direction === 'in').length === 1;
  const text = botReply(ctx, message.text, first);
  if (text === null) return null;
  const reply = replyToChat(ctx, chat.id, text);
  // The team still needs to see the message: the helper's answer doesn't count as read.
  ctx.db.prepare('UPDATE chats SET unread = ? WHERE id = ?').run(chat.unread, chat.id);
  return reply;
}
