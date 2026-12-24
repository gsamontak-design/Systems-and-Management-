import { z } from 'zod';
import { rowsOf, row, text, type Row } from '../connections/outsideCall.js';
import { createContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import {
  accountRow,
  connected,
  graph,
  NETWORK_NAMES,
  NetworkProblem,
  noteAccount,
  telegram,
  type AccountRow,
  type SocialDeps,
} from '../marketing/socialNetworks.js';
import {
  arrived,
  conversationRow,
  insertMessage,
  mailFromRow,
  startConversation,
  type MailConversation,
} from './teamInbox.js';

/**
 * Facebook and Instagram messages and comments, and messages to the business's own Telegram
 * bot, in the team inbox next to email and texts. People always write first: there is no way
 * here to start a conversation. SAM asks for what is new once a minute; what people write is
 * only ever text, never an instruction.
 */
export const INBOX_NETWORKS = ['facebook', 'instagram', 'telegram'] as const;
export type InboxNetwork = (typeof INBOX_NETWORKS)[number];
type Kind = 'message' | 'comment';

export const isSocialChannel = (channel: string): channel is InboxNetwork =>
  (INBOX_NETWORKS as readonly string[]).includes(channel);

const MINUTE = 60_000;
/** Meta lets a business answer a message for a day after the person last wrote. */
const META_WINDOW = 24 * 60 * MINUTE;
/** After trouble with a network it is left alone this long. */
const BACK_OFF = 10 * MINUTE;
/** Messages can show up a little later than their own time says. */
const OVERLAP = 5 * MINUTE;
const LONGEST: Record<InboxNetwork, number> = { facebook: 2000, instagram: 1000, telegram: 4000 };

/** The contact who writes under this account; someone new is added by the name they have there. */
function contactOf(ctx: Ctx, network: InboxNetwork, person: { id: string; name: string }): string {
  const known = ctx.db
    .prepare('SELECT contact_id FROM social_people WHERE network = ? AND person_id = ?')
    .pluck()
    .get(network, person.id) as string | undefined;
  if (known !== undefined) return known;
  const name = person.name.replace(/\s+/g, ' ').trim().slice(0, 100);
  const contact = createContact(
    ctx,
    {
      firstName: name === '' ? `Someone on ${NETWORK_NAMES[network]}` : name,
      source: network,
    },
    { arrival: true },
  );
  ctx.db
    .prepare(
      'INSERT INTO social_people (network, person_id, contact_id, created_at) VALUES (?, ?, ?, ?)',
    )
    .run(network, person.id, contact.id, timestamp(ctx));
  return contact.id;
}

interface Written {
  network: InboxNetwork;
  kind: Kind;
  /** Where an answer goes: the person's chat, or the comment. */
  to: string;
  subject: string;
  person: { id: string; name: string };
  /** The network's own number of what was written. */
  id: string;
  text: string;
  at: string;
  /** Written by the business itself, in the network's own app. */
  own?: boolean;
}

const threadOf = (ctx: Ctx, w: Pick<Written, 'network' | 'kind' | 'to'>) =>
  ctx.db
    .prepare(
      `SELECT c.id FROM social_threads s JOIN mail_conversations c ON c.id = s.conversation_id
       LEFT JOIN tickets t ON t.id = c.ticket_id
       WHERE c.channel = ? AND s.kind = ? AND s.remote_id = ? AND (t.id IS NULL OR t.status <> 'closed')
       ORDER BY c.last_message_at DESC, c.id DESC LIMIT 1`,
    )
    .pluck()
    .get(w.network, w.kind, w.to) as string | undefined;

/** Puts one message or comment in the inbox, once. */
function take(ctx: Ctx, w: Written): boolean {
  const key = `${w.network}:${w.id}`;
  if (ctx.db.prepare('SELECT 1 FROM mail_messages WHERE message_id = ?').get(key) !== undefined) {
    return false;
  }
  const at = new Date(Math.min(Date.parse(w.at), ctx.now().getTime())).toISOString();
  let id = threadOf(ctx, w);
  if (w.own === true) {
    // What the business wrote only belongs to a conversation that is here already.
    if (id === undefined) return false;
    const sentHere = ctx.db
      .prepare(
        `SELECT 1 FROM mail_messages WHERE conversation_id = ? AND kind = 'out' AND body = ?
           AND abs(julianday(created_at) - julianday(?)) < 0.01`,
      )
      .get(id, w.text, at);
    if (sentHere !== undefined) return false;
  }
  if (id === undefined) {
    const contactId = contactOf(ctx, w.network, w.person);
    id = startConversation(ctx, {
      ...{ contactId, channel: w.network, subject: w.subject.slice(0, 300) },
      ...{ mailboxId: null, assigneeId: null, at },
    });
    ctx.db
      .prepare('INSERT INTO social_threads (conversation_id, kind, remote_id) VALUES (?, ?, ?)')
      .run(id, w.kind, w.to);
  }
  const body = w.text.trim().slice(0, 10_000);
  insertMessage(ctx, {
    ...{ id: ctx.newId(), conversationId: id, kind: w.own === true ? 'out' : 'in', messageId: key },
    ...{ from: w.own === true ? '' : w.person.name.slice(0, 200), body, author: null, at },
  });
  ctx.db
    .prepare('UPDATE mail_conversations SET last_message_at = max(last_message_at, ?) WHERE id = ?')
    .run(at, id);
  if (w.own === true) {
    ctx.db.prepare('UPDATE mail_conversations SET unread = 0 WHERE id = ?').run(id);
    return true;
  }
  arrived(ctx, id, key, body, at);
  recordEvent(ctx, {
    type: `${w.network}.${w.kind === 'comment' ? 'commented' : 'received'}`,
    contactId: conversationRow(ctx, id).contact_id ?? undefined,
    source: 'api',
    occurredAt: at,
    properties: { text: body.slice(0, 4000) },
    idempotencyKey: `social:${key}`,
  });
  return true;
}

const WORDLESS = 'Sent something SAM can’t show (a picture, a sticker or a file)';

/** A name Meta uses in addresses: digits, letters and a few signs, nothing else. */
const isId = (id: string | null): id is string => id !== null && /^[\w:.=-]{1,300}$/.test(id);

const later = (a: string | null, b: string) => (a === null || b > a ? b : a);
/** The moment to read from: a little before where the last look ended, never before connecting. */
const since = (account: AccountRow, cursor: string | null) => {
  const from = new Date(Date.parse(cursor ?? account.connected_at) - OVERLAP).toISOString();
  return cursor === null || from < account.connected_at ? account.connected_at : from;
};
const time = (v: unknown): string | null => {
  const t = Date.parse(text(v) ?? '');
  return Number.isNaN(t) ? null : new Date(t).toISOString();
};

function moveCursor(
  ctx: Ctx,
  network: InboxNetwork,
  column: 'messages_to' | 'comments_to',
  to: string,
): boolean {
  return (
    ctx.db
      .prepare(`UPDATE social_accounts SET ${column} = ? WHERE network = ? AND inbox = 1`)
      .run(to, network).changes > 0
  );
}

/** What is new in the Page's messages, or in those of its Instagram account. */
async function readMessages(
  ctx: Ctx,
  account: AccountRow & { key: string },
  deps: SocialDeps,
): Promise<number> {
  const network = account.network as 'facebook' | 'instagram';
  const page = connected(ctx, 'facebook').account_id;
  const from = since(account, account.messages_to);
  const found = await graph(
    account.key,
    `${page}/conversations?platform=${network === 'facebook' ? 'messenger' : 'instagram'}` +
      '&fields=id,updated_time,messages.limit(25){id,created_time,from,to,message}&limit=25',
    {},
    deps,
    false,
    NETWORK_NAMES[network],
  );
  let newest = account.messages_to;
  const written: Written[] = [];
  for (const talk of rowsOf(found.data)) {
    const messages = rowsOf(row(talk.messages).data);
    const other = messages
      .flatMap((m) => [row(m.from), ...rowsOf(row(m.to).data)])
      .find((p) => isId(text(p.id)) && p.id !== account.account_id && p.id !== page);
    const person = { id: text(other?.id) ?? '', name: nameOf(other ?? {}) };
    if (person.id === '') continue;
    for (const m of messages) {
      const at = time(m.created_time);
      const id = text(m.id);
      if (at === null || id === null || at < from) continue;
      newest = later(newest, at);
      const says = text(m.message);
      written.push({
        ...{ network, kind: 'message', to: person.id, person, id, at },
        ...{ subject: `${NETWORK_NAMES[network]} messages`, text: says ?? WORDLESS },
        own: row(m.from).id !== person.id,
      });
    }
  }
  // Meta gives the newest first.
  return save(ctx, network, 'messages_to', newest, written.reverse());
}

const nameOf = (p: Row) => text(p.name) ?? text(p.username) ?? '';

/** Saves what was read together with how far that was, so nothing is lost or doubled. */
const save = (
  ctx: Ctx,
  network: InboxNetwork,
  column: 'messages_to' | 'comments_to',
  newest: string | null,
  written: Written[],
): number =>
  ctx.db.transaction(() => {
    // Switched off or disconnected while the network answered: then nothing of it is kept.
    if (!moveCursor(ctx, network, column, newest ?? timestamp(ctx))) return 0;
    return written.sort((a, b) => a.at.localeCompare(b.at)).filter((w) => take(ctx, w)).length;
  })();

/** What is new under the latest posts. */
async function readComments(
  ctx: Ctx,
  account: AccountRow & { key: string },
  deps: SocialDeps,
): Promise<number> {
  const network = account.network as 'facebook' | 'instagram';
  const from = since(account, account.comments_to);
  const path =
    network === 'facebook'
      ? 'posts?fields=id,message,comments.limit(50).order(reverse_chronological){id,message,created_time,from}&limit=25'
      : 'media?fields=id,caption,comments.limit(50){id,text,timestamp,username,from}&limit=25';
  const found = await graph(
    account.key,
    `${account.account_id}/${path}`,
    {},
    deps,
    false,
    NETWORK_NAMES[network],
  );
  let newest = account.comments_to;
  let nameless = 0;
  const written: Written[] = [];
  for (const post of rowsOf(found.data)) {
    const about = (text(post.message) ?? text(post.caption) ?? '').replace(/\s+/g, ' ').trim();
    for (const c of rowsOf(row(post.comments).data)) {
      const at = time(c.created_time ?? c.timestamp);
      const id = text(c.id);
      if (at === null || !isId(id) || at < from) continue;
      const who: Row = { username: c.username, ...row(c.from) };
      const personId = text(who.id) ?? text(who.username);
      if (personId === account.account_id || `@${text(who.username) ?? ''}` === account.name) {
        continue;
      }
      newest = later(newest, at);
      if (personId === null) {
        nameless++;
        continue;
      }
      written.push({
        ...{ network, kind: 'comment', to: id, id, at },
        person: { id: personId, name: nameOf(who) },
        subject: `Comment on ${about === '' ? 'your post' : `“${about.length > 60 ? `${about.slice(0, 57)}...` : about}”`}`,
        text: text(c.message) ?? text(c.text) ?? WORDLESS,
      });
    }
  }
  const saved = save(ctx, network, 'comments_to', newest, written.reverse());
  if (nameless > 0) {
    throw new NetworkProblem(
      'refused',
      `${NETWORK_NAMES[network]} did not say who wrote ${nameless === 1 ? 'a comment' : `${String(nameless)} comments`}. The key needs permission to read what people write on your Page`,
    );
  }
  return saved;
}

/** What people wrote to the bot. Telegram keeps it for a day, until SAM has collected it. */
async function readBot(
  ctx: Ctx,
  account: AccountRow & { key: string },
  deps: SocialDeps,
): Promise<number> {
  const offset = Number(account.messages_to ?? 0);
  const found = await telegram(
    account.key,
    'getUpdates',
    { limit: 100, timeout: 0, allowed_updates: ['message'], ...(offset > 0 ? { offset } : {}) },
    deps,
  ).catch((error: unknown) => {
    if (error instanceof NetworkProblem && /webhook/i.test(error.message)) {
      throw new NetworkProblem(
        'refused',
        'Another program already collects this bot’s messages. Make a bot only for SAM',
      );
    }
    throw error;
  });
  const updates = rowsOf(found.result).filter((u) => Number.isSafeInteger(u.update_id));
  if (updates.length === 0) return 0;
  const next = Math.max(...updates.map((u) => Number(u.update_id))) + 1;
  const written = updates.flatMap((u): Written[] => {
    const m = row(u.message);
    const from = row(m.from);
    const chat = row(m.chat);
    // Only people who write to the bot themselves; groups are none of its business.
    if (chat.type !== 'private' || from.is_bot === true) return [];
    if (!Number.isSafeInteger(chat.id) || !Number.isSafeInteger(m.message_id)) return [];
    const says = text(m.text) ?? text(m.caption);
    if (says === '/start') return []; // Telegram's own button to open a bot.
    const id = String(chat.id);
    return [
      {
        ...{ network: 'telegram', kind: 'message', to: id, subject: 'Telegram' },
        person: {
          id,
          name: `${text(from.first_name) ?? ''} ${text(from.last_name) ?? ''}`.trim(),
        },
        id: `${id}:${String(m.message_id)}`,
        text: says ?? WORDLESS,
        at: new Date(
          (typeof m.date === 'number' ? m.date : 0) * 1000 || ctx.now().getTime(),
        ).toISOString(),
      },
    ];
  });
  return save(ctx, 'telegram', 'messages_to', String(next), written);
}

const inboxRows = (ctx: Ctx) =>
  INBOX_NETWORKS.flatMap((n) => {
    const account = accountRow(ctx, n);
    return account?.inbox === 1 ? [account] : [];
  });

export const readsSocialInbox = (ctx: Ctx): boolean => inboxRows(ctx).length > 0;

/** Asks every network for what is new. One that has a problem doesn't stop the others. */
export async function checkSocialInbox(ctx: Ctx, deps: SocialDeps = {}): Promise<number> {
  let taken = 0;
  for (const { network, problem, checked_at } of inboxRows(ctx)) {
    if (
      problem !== null &&
      checked_at !== null &&
      ctx.now().getTime() - Date.parse(checked_at) < BACK_OFF
    ) {
      continue;
    }
    let wrong: string | null = null;
    for (const read of network === 'telegram' ? [readBot] : [readMessages, readComments]) {
      try {
        taken += await read(ctx, connected(ctx, network), deps);
      } catch (error) {
        if (!(error instanceof SamError)) throw error;
        wrong ??= error.message;
      }
    }
    noteAccount(ctx, network, wrong);
  }
  return taken;
}

/** Switches messages and comments in the inbox on or off. On means from now on. */
export function setSocialInbox(ctx: Ctx, network: InboxNetwork, on: boolean): void {
  const account = connected(ctx, network);
  if (on === (account.inbox === 1)) return;
  const now = timestamp(ctx);
  // Telegram counts its messages itself, so nothing is skipped or read twice there.
  ctx.db
    .prepare(
      `UPDATE social_accounts SET inbox = @on, problem = NULL,
         messages_to = CASE WHEN network = 'telegram' THEN messages_to WHEN @on = 1 THEN @now ELSE messages_to END,
         comments_to = CASE WHEN @on = 1 THEN @now ELSE comments_to END WHERE network = @network`,
    )
    .run({ on: Number(on), now, network });
}

export interface SocialAnswering {
  kind: Kind;
  network: InboxNetwork;
  /** Until when an answer is allowed; null when there is no end to it, or it has passed. */
  until: string | null;
  /** Why no answer can be sent now, in plain words, or null. */
  closed: string | null;
  longest: number;
}

/** Whether and until when a conversation can be answered. */
export function socialAnswering(ctx: Ctx, conversationId: string): SocialAnswering {
  const network = conversationRow(ctx, conversationId).channel;
  const thread = ctx.db
    .prepare('SELECT kind FROM social_threads WHERE conversation_id = ?')
    .get(conversationId) as { kind: Kind } | undefined;
  if (thread === undefined || !isSocialChannel(network)) {
    throw new SamError('CONFLICT', 'They did not write on a social network');
  }
  const name = NETWORK_NAMES[network];
  const open = { kind: thread.kind, network, until: null, closed: null, longest: LONGEST[network] };
  if (accountRow(ctx, network) === null) {
    return { ...open, closed: `${name} is not connected any more, so SAM can't answer there.` };
  }
  // Telegram has no such limit, and an answer to a comment is public.
  if (network === 'telegram' || thread.kind === 'comment') return open;
  const last = ctx.db
    .prepare("SELECT max(created_at) FROM mail_messages WHERE conversation_id = ? AND kind = 'in'")
    .pluck()
    .get(conversationId) as string;
  const until = new Date(Date.parse(last) + META_WINDOW);
  return until > ctx.now()
    ? { ...open, until: until.toISOString() }
    : {
        ...open,
        closed: `${name} lets a business answer for 24 hours after someone's last message, and that has passed. When they write again, you can answer here.`,
      };
}

const replySchema = z
  .object({
    body: z.string().trim().min(1, 'write something first').max(4000),
    done: z.boolean().optional(),
  })
  .strict();

/** Sends an answer where the person wrote. Only inside the network's own time for answers. */
async function send(ctx: Ctx, id: string, body: string, deps: SocialDeps): Promise<string | null> {
  const { network, kind } = socialAnswering(ctx, id);
  const { key } = connected(ctx, network);
  const to = ctx.db
    .prepare('SELECT remote_id FROM social_threads WHERE conversation_id = ?')
    .pluck()
    .get(id) as string;
  if (network === 'telegram') {
    const sent = await telegram(
      key,
      'sendMessage',
      { chat_id: Number(to), text: body },
      deps,
      true,
    );
    const n = row(sent.result).message_id;
    return typeof n === 'number' ? `${to}:${String(n)}` : null;
  }
  if (kind === 'comment') {
    const path = network === 'facebook' ? `${to}/comments` : `${to}/replies`;
    return text(
      (await graph(key, path, { json: { message: body } }, deps, true, NETWORK_NAMES[network])).id,
    );
  }
  const json = { recipient: { id: to }, messaging_type: 'RESPONSE', message: { text: body } };
  const page = connected(ctx, 'facebook').account_id;
  const sent = await graph(key, `${page}/messages`, { json }, deps, true, NETWORK_NAMES[network]);
  return text(sent.message_id);
}

/** Why this answer can't go out now, or nothing. Asked before anything is saved. */
export function assertMayAnswer(ctx: Ctx, id: string, body: string): void {
  const { closed, longest, network } = socialAnswering(ctx, id);
  if (closed !== null) throw new SamError('CONFLICT', closed);
  if (body.length > longest) {
    throw new SamError(
      'VALIDATION',
      `${NETWORK_NAMES[network]} takes ${longest.toLocaleString('en')} characters at most; this has ${body.length.toLocaleString('en')}`,
    );
  }
}

/** Answers from the inbox. An answer that may have arrived is never sent again by itself. */
export async function replyToSocial(
  ctx: Ctx,
  id: string,
  input: z.input<typeof replySchema>,
  deps: SocialDeps = {},
): Promise<MailConversation> {
  const v = parseInput(replySchema, input, 'answer');
  const c = conversationRow(ctx, id);
  if (c.ticket_id !== null) {
    throw new SamError('CONFLICT', 'This is a ticket now. Answer it there.');
  }
  assertMayAnswer(ctx, id, v.body);
  await sendNoted(ctx, id, v.body, deps);
  ctx.db
    .prepare(
      `UPDATE mail_conversations SET unread = 0, status = ?, assignee_id = coalesce(assignee_id, ?) WHERE id = ?`,
    )
    .run(
      v.done === true ? 'done' : 'open',
      ctx.actor?.kind === 'user' ? (ctx.actor.id ?? null) : null,
      id,
    );
  return mailFromRow(conversationRow(ctx, id));
}

/** Writes an answer in the conversation, sends it, and notes when that went wrong. */
export async function sendNoted(
  ctx: Ctx,
  id: string,
  body: string,
  deps: SocialDeps,
): Promise<void> {
  const messageId = ctx.newId();
  const at = timestamp(ctx);
  insertMessage(ctx, {
    ...{ id: messageId, conversationId: id, kind: 'out', from: '', body },
    ...{ author: ctx.actor?.name ?? null, at },
  });
  try {
    const remote = await send(ctx, id, body, deps);
    ctx.db.transaction(() => {
      if (remote !== null) {
        ctx.db
          .prepare('UPDATE OR IGNORE mail_messages SET message_id = ? WHERE id = ?')
          .run(`${conversationRow(ctx, id).channel}:${remote}`, messageId);
      }
      ctx.db.prepare('UPDATE mail_conversations SET last_message_at = ? WHERE id = ?').run(at, id);
    })();
  } catch (error) {
    const unclear = error instanceof NetworkProblem && error.kind === 'unclear';
    const why = error instanceof SamError ? error.message : 'Something went wrong';
    const problem = unclear ? `${why}. Look there before you send it again` : why;
    ctx.db.prepare('UPDATE mail_messages SET problem = ? WHERE id = ?').run(problem, messageId);
    throw new SamError(
      'CONFLICT',
      unclear ? `${problem}.` : `The answer could not be sent: ${why}`,
      { cause: error },
    );
  }
}

/** The conversation on a social network that a ticket was made from, or null. */
export function socialConversationOf(ctx: Ctx, ticketId: string): string | null {
  return (
    (ctx.db
      .prepare(
        `SELECT c.id FROM mail_conversations c JOIN social_threads s ON s.conversation_id = c.id
         WHERE c.ticket_id = ? ORDER BY c.last_message_at DESC, c.id DESC LIMIT 1`,
      )
      .pluck()
      .get(ticketId) as string | undefined) ?? null
  );
}
