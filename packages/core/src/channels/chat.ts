import type { Workspace } from '../config/workspace.js';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { normalizeEmail } from '../crm/normalize.js';
import { recordEvent } from '../events/events.js';
import { contactForEmail } from '../inbound/inbound.js';
import { getRelayConnection, relayPublicBaseUrl } from '../relay/relay.js';
import { sealedReplyFile } from './chatFiles.js';
import { addCustomerMessage, findTicketBySource } from '../service/tickets.js';

/**
 * Website chat: visitors write from the bubble on the business's site, messages arrive
 * through the relay, and replies go back the same way. A visitor who gives their email is
 * linked to (or becomes) a contact, so the chat shows on their timeline.
 */
export interface Chat {
  id: string;
  contactId: string | null;
  visitorEmail: string | null;
  visitorName: string | null;
  page: string | null;
  status: 'open' | 'closed';
  unread: number;
  createdAt: string;
  lastMessageAt: string;
}

export interface ChatMessage {
  id: string;
  chatId: string;
  direction: 'in' | 'out';
  text: string;
  status: 'received' | 'pending' | 'sent' | 'failed';
  statusReason: string | null;
  createdAt: string;
}

const MAX_TEXT = 2000;

interface ChatRow {
  id: string;
  contact_id: string | null;
  visitor_email: string | null;
  visitor_name: string | null;
  page: string | null;
  status: Chat['status'];
  unread: number;
  created_at: string;
  last_message_at: string;
}

interface MessageRow {
  id: string;
  chat_id: string;
  direction: ChatMessage['direction'];
  text: string;
  status: ChatMessage['status'];
  status_reason: string | null;
  created_at: string;
}

const toChat = (r: ChatRow): Chat => ({
  id: r.id,
  contactId: r.contact_id,
  visitorEmail: r.visitor_email,
  visitorName: r.visitor_name,
  page: r.page,
  status: r.status,
  unread: r.unread,
  createdAt: r.created_at,
  lastMessageAt: r.last_message_at,
});

const toMessage = (r: MessageRow): ChatMessage => ({
  id: r.id,
  chatId: r.chat_id,
  direction: r.direction,
  text: r.text,
  status: r.status,
  statusReason: r.status_reason,
  createdAt: r.created_at,
});

export function getChat(ctx: Ctx, id: string): Chat {
  const row = ctx.db.prepare('SELECT * FROM chats WHERE id = ?').get(id) as ChatRow | undefined;
  if (row === undefined) throw new SamError('NOT_FOUND', `Chat ${id} was not found`);
  return toChat(row);
}

export function listChats(ctx: Ctx, options: { status?: Chat['status'] } = {}): Chat[] {
  const rows = ctx.db
    .prepare(
      `SELECT * FROM chats WHERE (? IS NULL OR status = ?) ORDER BY last_message_at DESC, id LIMIT 200`,
    )
    .all(options.status ?? null, options.status ?? null) as ChatRow[];
  return rows.map(toChat);
}

export function chatMessages(ctx: Ctx, chatId: string): ChatMessage[] {
  getChat(ctx, chatId);
  const rows = ctx.db
    .prepare('SELECT * FROM chat_messages WHERE chat_id = ? ORDER BY created_at, rowid')
    .all(chatId) as MessageRow[];
  return rows.map(toMessage);
}

/** A visitor's message, as collected from the relay. Safe to repeat with the same key. */
export function receiveChatMessage(
  ctx: Ctx,
  input: {
    chat: string;
    text: string;
    email?: string | null;
    name?: string | null;
    page?: string | null;
    key: string;
    at?: Date;
  },
): ChatMessage {
  const text = input.text.trim().slice(0, MAX_TEXT);
  if (text === '' || !/^[A-Za-z0-9_-]{1,64}$/.test(input.chat)) {
    throw new SamError('VALIDATION', 'Not a valid chat message');
  }
  const at = (input.at ?? ctx.now()).toISOString();
  return ctx.db.transaction(() => {
    const done = ctx.db
      .prepare('SELECT * FROM chat_messages WHERE idempotency_key = ?')
      .get(input.key) as MessageRow | undefined;
    if (done !== undefined) return toMessage(done);
    const email = input.email == null ? null : normalizeEmail(input.email);
    const name = input.name?.trim().slice(0, 100) ?? null;
    const existing = ctx.db.prepare('SELECT * FROM chats WHERE id = ?').get(input.chat) as
      ChatRow | undefined;
    let contactId = existing?.contact_id ?? null;
    if (contactId === null && email !== null) {
      contactId = contactForEmail(
        ctx,
        email,
        name === null ? {} : { firstName: name },
        'website_chat',
      ).id;
    }
    if (existing === undefined) {
      ctx.db
        .prepare(
          `INSERT INTO chats (id, contact_id, visitor_email, visitor_name, page, status, unread, created_at, last_message_at)
           VALUES (?, ?, ?, ?, ?, 'open', 1, ?, ?)`,
        )
        .run(input.chat, contactId, email, name, input.page?.slice(0, 500) ?? null, at, at);
    } else {
      ctx.db
        .prepare(
          `UPDATE chats SET contact_id = ?, visitor_email = coalesce(visitor_email, ?),
             visitor_name = coalesce(visitor_name, ?), status = 'open', unread = unread + 1,
             last_message_at = max(last_message_at, ?) WHERE id = ?`,
        )
        .run(contactId, email, name, at, input.chat);
    }
    const id = ctx.newId();
    ctx.db
      .prepare(
        `INSERT INTO chat_messages (id, chat_id, direction, text, status, idempotency_key, created_at)
         VALUES (?, ?, 'in', ?, 'received', ?, ?)`,
      )
      .run(id, input.chat, text, input.key, at);
    // A chat that became a ticket keeps the ticket up to date.
    const ticket = findTicketBySource(ctx, `chat:${input.chat}`);
    if (ticket !== null) {
      addCustomerMessage(ctx, ticket.id, {
        body: text,
        externalId: `chat:${id}`,
        at: new Date(at),
      });
    }
    if (contactId !== null) {
      recordEvent(ctx, {
        type: 'chat.received',
        contactId,
        source: 'api',
        properties: { chatId: input.chat, messageId: id, text },
        occurredAt: at,
      });
    }
    return getMessage(ctx, id);
  })();
}

function getMessage(ctx: Ctx, id: string): ChatMessage {
  return toMessage(
    ctx.db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id) as MessageRow,
  );
}

/** Writes a reply. It goes out with the next `pushChatReplies`. */
export function replyToChat(ctx: Ctx, chatId: string, text: string): ChatMessage {
  const chat = getChat(ctx, chatId);
  const clean = text.trim();
  if (clean === '' || clean.length > MAX_TEXT) {
    throw new SamError('VALIDATION', `Replies are 1 to ${String(MAX_TEXT)} characters`);
  }
  const id = ctx.newId();
  const now = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO chat_messages (id, chat_id, direction, text, status, created_at)
         VALUES (?, ?, 'out', ?, 'pending', ?)`,
      )
      .run(id, chat.id, clean, now);
    ctx.db
      .prepare('UPDATE chats SET unread = 0, last_message_at = ? WHERE id = ?')
      .run(now, chat.id);
    if (chat.contactId !== null) {
      recordEvent(ctx, {
        type: 'chat.replied',
        contactId: chat.contactId,
        source: 'system',
        properties: { chatId: chat.id, messageId: id, text: clean },
      });
    }
  })();
  return getMessage(ctx, id);
}

export function markChatRead(ctx: Ctx, chatId: string): Chat {
  getChat(ctx, chatId);
  ctx.db.prepare('UPDATE chats SET unread = 0 WHERE id = ?').run(chatId);
  return getChat(ctx, chatId);
}

export function setChatStatus(ctx: Ctx, chatId: string, status: Chat['status']): Chat {
  getChat(ctx, chatId);
  ctx.db.prepare('UPDATE chats SET status = ? WHERE id = ?').run(status, chatId);
  return getChat(ctx, chatId);
}

/**
 * Sends waiting replies to the relay, oldest first. Stops at the first network problem
 * (they stay waiting); a chat the visitor has left marks that reply failed.
 */
export async function pushChatReplies(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
  /** Where files for visitors are read from; without it, replies with a file wait. */
  workspace?: Workspace,
): Promise<{ sent: number; failed: number }> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'The relay is not connected yet');
  const pending = ctx.db
    .prepare(
      "SELECT * FROM chat_messages WHERE status = 'pending' ORDER BY created_at, rowid LIMIT 500",
    )
    .all() as MessageRow[];
  const result = { sent: 0, failed: 0 };
  const site = `${conn.url}/v1/sites/${conn.siteId}/chat`;
  const auth = { Authorization: `Bearer ${conn.pullKey}` };
  for (const m of pending) {
    let res: Response;
    try {
      const file = sealedReplyFile(ctx, workspace, m);
      const { bytes, ...about } = file ?? {};
      res =
        file === null || bytes === undefined
          ? new Response()
          : await fetchImpl(`${site}/files/${file.id}`, {
              method: 'PUT',
              headers: { ...auth, 'Content-Type': 'application/octet-stream', 'x-chat': m.chat_id },
              body: bytes,
            });
      if (res.ok) {
        res = await fetchImpl(site, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat: m.chat_id,
            text: m.text,
            ...(file === null ? {} : { file: about }),
          }),
        });
      }
    } catch {
      break; // offline: try again later
    }
    if (res.ok) {
      ctx.db.prepare("UPDATE chat_messages SET status = 'sent' WHERE id = ?").run(m.id);
      result.sent++;
    } else if (res.status === 404 || res.status === 429) {
      const reason = res.status === 404 ? 'The visitor has left this chat' : 'This chat is full';
      ctx.db
        .prepare("UPDATE chat_messages SET status = 'failed', status_reason = ? WHERE id = ?")
        .run(reason, m.id);
      result.failed++;
    } else {
      break;
    }
  }
  return result;
}

/** The line to paste on the business's website to show the chat bubble. */
export function chatWidgetSnippet(ctx: Ctx): string {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'Connect the relay first');
  return `<script src="${relayPublicBaseUrl(conn)}/chat.js" async></script>`;
}
