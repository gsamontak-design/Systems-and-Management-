import { z } from 'zod';
import { createContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { readSecret, saveSecret } from '../security/secretBox.js';

/**
 * Automations that start from a Discord message. The owner's own bot reads only the channels
 * they choose, from now on, never what was written before. Each message becomes
 * "discord.message" on the contact of whoever wrote it. The words are a stranger's: only ever
 * text for the steps, never an instruction.
 */
const TOKEN = 'app:discord-bot';
const API = 'https://discord.com/api/v10';
const MAX_CHANNELS = 20;
/** The most messages read from a channel at a time; the rest follow at the next check. */
const PER_CHECK = 100;
const TIMEOUT_MS = 15_000;

export interface DiscordDeps {
  fetch?: typeof fetch;
}

export interface DiscordChannel {
  id: string;
  name: string;
  checkedAt: string | null;
  problem: string | null;
}

interface Row {
  id: string;
  name: string;
  last_message_id: string | null;
  checked_at: string | null;
  problem: string | null;
}

const channelRows = (ctx: Ctx) =>
  ctx.db.prepare('SELECT * FROM discord_channels ORDER BY name, id').all() as Row[];

export interface DiscordInbox {
  connected: boolean;
  channels: DiscordChannel[];
}

export function discordInbox(ctx: Ctx): DiscordInbox {
  return {
    connected: readSecret(ctx, TOKEN) !== null,
    channels: channelRows(ctx).map((r) => ({
      id: r.id,
      name: r.name,
      checkedAt: r.checked_at,
      problem: r.problem,
    })),
  };
}

const PROBLEMS: Record<number, string> = {
  401: 'Discord does not know this bot token. Copy a new one and connect the bot again',
  403: 'The bot may not read this channel. Give it “View Channel” and “Read Message History” there',
  404: 'Discord has no such channel, or the bot is not on that server',
  429: 'Discord asked SAM to wait. It tries again by itself',
};

async function ask(token: string, path: string, deps: DiscordDeps): Promise<unknown> {
  const res = await (deps.fetch ?? fetch)(`${API}${path}`, {
    headers: { Authorization: `Bot ${token}`, 'User-Agent': 'DiscordBot (SAM, 1)' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new SamError(
      'CONFLICT',
      PROBLEMS[res.status] ?? `Discord answered with status ${String(res.status)}`,
    );
  }
  return res.json();
}

const tokenSchema = z
  .string()
  .trim()
  .regex(/^[\w.-]{30,200}$/, 'must be the bot token from Discord');

/** Connects the owner's bot, once Discord says the token is right. */
export async function saveDiscordBot(
  ctx: Ctx,
  token: unknown,
  deps: DiscordDeps = {},
): Promise<DiscordInbox> {
  const v = parseInput(tokenSchema, token, 'bot token');
  await ask(v, '/users/@me', deps);
  saveSecret(ctx, TOKEN, v);
  return discordInbox(ctx);
}

/** Forgets the bot and its channels. Contacts and what they wrote stay. */
export function removeDiscordBot(ctx: Ctx): DiscordInbox {
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(TOKEN);
    ctx.db.prepare('DELETE FROM discord_channels').run();
  })();
  return discordInbox(ctx);
}

/** Starts reading a channel, given its link or its id. */
export async function addDiscordChannel(
  ctx: Ctx,
  where: string,
  deps: DiscordDeps = {},
): Promise<DiscordInbox> {
  const id = /^(?:https:\/\/(?:\w+\.)?discord\.com\/channels\/\d+\/)?(\d{15,22})\/?$/.exec(
    where.trim(),
  )?.[1];
  if (id === undefined) {
    throw new SamError(
      'VALIDATION',
      'Paste the link of the channel: in Discord, right-click it and choose “Copy Link”',
    );
  }
  const token = readSecret(ctx, TOKEN);
  if (token === null) throw new SamError('CONFLICT', 'Connect your Discord bot first');
  if (channelRows(ctx).some((c) => c.id === id)) {
    throw new SamError('CONFLICT', 'SAM reads this channel already');
  }
  if (channelRows(ctx).length >= MAX_CHANNELS) {
    throw new SamError('VALIDATION', `SAM can read ${String(MAX_CHANNELS)} channels at most`);
  }
  const channel = parseInput(
    z.object({ name: z.string() }),
    await ask(token, `/channels/${id}`, deps),
    'channel',
  );
  ctx.db
    .prepare('INSERT INTO discord_channels (id, name, created_at) VALUES (?, ?, ?)')
    .run(id, channel.name.slice(0, 100), timestamp(ctx));
  return discordInbox(ctx);
}

export function removeDiscordChannel(ctx: Ctx, id: string): DiscordInbox {
  if (ctx.db.prepare('DELETE FROM discord_channels WHERE id = ?').run(id).changes === 0) {
    throw notFound('Channel', id);
  }
  return discordInbox(ctx);
}

export const readsDiscord = (ctx: Ctx): boolean =>
  ctx.db.prepare('SELECT 1 FROM discord_channels').get() !== undefined &&
  readSecret(ctx, TOKEN) !== null;

const messagesSchema = z.array(
  z.object({
    id: z.string().regex(/^\d{1,22}$/),
    type: z.number(),
    content: z.string(),
    webhook_id: z.string().optional(),
    sticker_items: z.array(z.unknown()).optional(),
    author: z.object({
      id: z.string().min(1).max(30),
      username: z.string(),
      global_name: z.string().nullish(),
      bot: z.boolean().optional(),
    }),
  }),
);
type Message = z.output<typeof messagesSchema>[number];

/** An ordinary message (0) or an answer to one (19), written by a person. */
const byPerson = (m: Message) =>
  (m.type === 0 || m.type === 19) && m.author.bot !== true && m.webhook_id === undefined;

/** The contact who writes under this Discord name; a new one is added by that name. */
function contactOf(ctx: Ctx, author: Message['author']): string {
  const known = ctx.db
    .prepare('SELECT contact_id FROM discord_people WHERE discord_id = ?')
    .pluck()
    .get(author.id) as string | undefined;
  if (known !== undefined) return known;
  const name = (author.global_name ?? author.username).trim().slice(0, 100);
  const contact = createContact(
    ctx,
    { firstName: name === '' ? 'Someone on Discord' : name, source: 'discord' },
    { arrival: true },
  );
  ctx.db
    .prepare('INSERT INTO discord_people (discord_id, contact_id, created_at) VALUES (?, ?, ?)')
    .run(author.id, contact.id, timestamp(ctx));
  return contact.id;
}

/** Reads what is new in one channel. The first time it only notes where the channel is now. */
async function readChannel(
  ctx: Ctx,
  token: string,
  channel: Row,
  deps: DiscordDeps,
): Promise<string | null> {
  const last = channel.last_message_id;
  const query = last === null ? 'limit=1' : `limit=${String(PER_CHECK)}&after=${last}`;
  const found = messagesSchema.safeParse(
    await ask(token, `/channels/${channel.id}/messages?${query}`, deps),
  );
  if (!found.success) throw new SamError('CONFLICT', 'Discord sent an answer SAM does not know');
  const byAge = (a: Message, b: Message) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1);
  const messages = found.data.sort(byAge);
  const people = last === null ? [] : messages.filter(byPerson);
  const newest = messages.at(-1)?.id ?? last ?? '0';
  return ctx.db.transaction(() => {
    // The channel was taken out while Discord answered: then nothing of it is kept.
    const still = ctx.db
      .prepare('UPDATE discord_channels SET last_message_id = ? WHERE id = ?')
      .run(newest, channel.id);
    if (still.changes === 0) return null;
    for (const m of people) {
      if (m.content.trim() === '') continue;
      recordEvent(ctx, {
        type: 'discord.message',
        contactId: contactOf(ctx, m.author),
        source: 'api',
        properties: {
          text: m.content.slice(0, 4000),
          author: m.author.global_name ?? m.author.username,
          channel: channel.name,
        },
        idempotencyKey: `discord:${m.id}`,
      });
    }
    const wordless = people.filter((m) => m.sticker_items === undefined);
    return wordless.length > 0 && wordless.every((m) => m.content === '')
      ? 'Messages arrive without their words. Switch on “Message Content Intent” for the bot in Discord'
      : null;
  })();
}

/** Reads every chosen channel. What goes wrong is noted on the channel. */
export async function checkDiscord(ctx: Ctx, deps: DiscordDeps = {}): Promise<void> {
  const token = readSecret(ctx, TOKEN);
  if (token === null) return;
  for (const channel of channelRows(ctx)) {
    let problem: string | null;
    try {
      problem = await readChannel(ctx, token, channel, deps);
    } catch (error) {
      problem = error instanceof SamError ? error.message : 'Discord could not be reached';
    }
    ctx.db
      .prepare('UPDATE discord_channels SET checked_at = ?, problem = ? WHERE id = ?')
      .run(timestamp(ctx), problem, channel.id);
    // The token is wrong or Discord is busy: asking for the other channels makes it worse.
    if (problem === PROBLEMS[401] || problem === PROBLEMS[429]) return;
  }
}
