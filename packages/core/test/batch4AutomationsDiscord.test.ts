import { describe, expect, it } from 'vitest';
import { getContact } from '../src/crm/contacts.js';
import { mergeContacts } from '../src/crm/duplicates.js';
import { createContact } from '../src/crm/contacts.js';
import { eraseContact, exportContactData } from '../src/crm/privacy.js';
import {
  addDiscordChannel,
  checkDiscord,
  discordInbox,
  readsDiscord,
  removeDiscordBot,
  removeDiscordChannel,
  saveDiscordBot,
} from '../src/workflows/discordInbox.js';
import { makeCtx } from './helpers.js';

const TOKEN = 'a'.repeat(40);
const ROOM = '111111111111111111';
const ann = { id: '7', username: 'ann_b', global_name: 'Ann' };
const said = (id: string, content: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: 0,
  content,
  author: ann,
  ...extra,
});

/** A pretend Discord: `room` is what is written in the channel. */
function setup() {
  const ctx = makeCtx();
  const room: ReturnType<typeof said>[] = [];
  const asked: string[] = [];
  const state = { status: 200, broken: false };
  const deps = {
    fetch: ((input: string, init: RequestInit) => {
      asked.push(input);
      if (state.broken) return Promise.reject(new Error('offline'));
      expect((init.headers as Record<string, string>).Authorization).toBe(`Bot ${TOKEN}`);
      const url = new URL(input);
      const after = url.searchParams.get('after');
      const body = url.pathname.endsWith('/messages')
        ? (after === null
            ? room.slice(-1)
            : room.filter((m) => BigInt(m.id) > BigInt(after)).slice(0, 100)
          ).toReversed()
        : { id: ROOM, name: 'help' };
      return Promise.resolve(new Response(JSON.stringify(body), { status: state.status }));
    }) as typeof fetch,
  };
  const events = () =>
    ctx.db
      .prepare("SELECT contact_id, properties FROM events WHERE type = 'discord.message'")
      .all() as { contact_id: string; properties: string }[];
  const ready = async () => {
    await saveDiscordBot(ctx, TOKEN, deps);
    await addDiscordChannel(ctx, `https://discord.com/channels/222222222222222222/${ROOM}`, deps);
    room.push(said('100', 'Old news'));
    await checkDiscord(ctx, deps);
  };
  return { ctx, room, asked, state, deps, events, ready };
}

describe('Discord messages', () => {
  it('reads only what people write from now on, each message once', async () => {
    const { ctx, room, deps, events, ready } = setup();
    await ready();
    expect(events()).toEqual([]);
    room.push(
      said('99999', 'Is it open?'),
      said('100001', 'I am a bot', { author: { ...ann, id: '8', bot: true } }),
      said('100002', 'From a hook', { webhook_id: '5' }),
      said('100003', 'joined', { type: 7 }),
      said('100004', 'Yes?', { type: 19 }),
      said('100005', '', { sticker_items: [{}] }),
    );
    await checkDiscord(ctx, deps);
    await checkDiscord(ctx, deps);
    const got = events();
    expect(got.map((e) => (JSON.parse(e.properties) as { text: string }).text)).toEqual([
      'Is it open?',
      'Yes?',
    ]);
    expect(new Set(got.map((e) => e.contact_id)).size).toBe(1);
    const contact = getContact(ctx, got[0]?.contact_id ?? '');
    expect(contact).toMatchObject({ firstName: 'Ann', source: 'discord' });
    expect(discordInbox(ctx).channels).toMatchObject([{ name: 'help', problem: null }]);
    // Merging keeps the Discord name with whoever stays; erasing forgets it.
    const other = createContact(ctx, { firstName: 'Ann', email: 'ann@mail.example' });
    mergeContacts(ctx, other.id, contact.id);
    room.push(said('200000', 'Again'));
    await checkDiscord(ctx, deps);
    expect(events().at(-1)?.contact_id).toBe(other.id);
    expect(exportContactData(ctx, other.id).discordNames).toMatchObject([{ discord_id: '7' }]);
    eraseContact(ctx, other.id, 'ann@mail.example');
    expect(ctx.db.prepare('SELECT * FROM discord_people').all()).toEqual([]);
  });

  it('says what is wrong in plain words and carries on later', async () => {
    const { ctx, room, state, deps, asked, events, ready } = setup();
    await ready();
    const problem = () => discordInbox(ctx).channels[0]?.problem;
    room.push(said('101', ''));
    await checkDiscord(ctx, deps);
    expect(problem()).toContain('Message Content Intent');
    for (const [status, words] of [
      [401, 'bot token'],
      [403, 'may not read'],
      [429, 'wait'],
      [500, 'status 500'],
    ] as const) {
      state.status = status;
      await checkDiscord(ctx, deps);
      expect(problem()).toContain(words);
    }
    state.status = 200;
    state.broken = true;
    await checkDiscord(ctx, deps);
    expect(problem()).toBe('Discord could not be reached');
    state.broken = false;
    room.push(said('102', 'Hello'));
    await checkDiscord(ctx, deps);
    expect(problem()).toBeNull();
    expect(events()).toHaveLength(1);
    // With a wrong token the other channels aren't asked too.
    ctx.db
      .prepare("INSERT INTO discord_channels (id, name, created_at) VALUES ('9', 'z', '')")
      .run();
    state.status = 401;
    asked.length = 0;
    await checkDiscord(ctx, deps);
    expect(asked).toHaveLength(1);
  });

  it('refuses what it can not use, never shows the token and forgets on request', async () => {
    const { ctx, state, deps, ready } = setup();
    await expect(saveDiscordBot(ctx, 'short', deps)).rejects.toThrow(/bot token/);
    await expect(addDiscordChannel(ctx, ROOM, deps)).rejects.toThrow(/Connect your Discord bot/);
    await checkDiscord(ctx, deps);
    state.status = 401;
    await expect(saveDiscordBot(ctx, TOKEN, deps)).rejects.toThrow(/does not know/);
    expect(discordInbox(ctx).connected).toBe(false);
    state.status = 200;
    await ready();
    expect(readsDiscord(ctx)).toBe(true);
    expect(JSON.stringify(discordInbox(ctx))).not.toContain(TOKEN);
    await expect(addDiscordChannel(ctx, ROOM, deps)).rejects.toThrow(/already/);
    await expect(addDiscordChannel(ctx, 'https://evil.test/1', deps)).rejects.toThrow(/link/);
    expect(() => removeDiscordChannel(ctx, 'x')).toThrow();
    expect(removeDiscordChannel(ctx, ROOM).channels).toEqual([]);
    expect(removeDiscordBot(ctx)).toEqual({ connected: false, channels: [] });
    expect(readsDiscord(ctx)).toBe(false);
  });
});
