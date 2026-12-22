import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { confirmSlackPerson, takeQuestion } from '../channels/teamTexts.js';
import { isSamError, SamError } from '../errors.js';
import { openLiveSocket, type LiveSocket } from '../security/liveSocket.js';
import { readSecret, saveSecret } from '../security/secretBox.js';
import { audit } from '../team/audit.js';
import { plainSlack } from '../util/plainSlack.js';
import { reachSettings } from './reachSettings.js';

/**
 * Asking SAM in Slack, with a Slack app the business makes for itself. SAM opens the connection
 * (Slack's "Socket Mode"), so nothing on this computer is open to the internet. Only people
 * who connected their own Slack account get answers, and only they see them.
 */
const SECRET = 'app:slack-chat';
const STATE = 'slack_chat_state';
const API = 'https://slack.com/api/';
const TIMEOUT_MS = 15_000;
const FIRST_PAUSE_MS = 5_000;
const LONGEST_PAUSE_MS = 10 * 60_000;
/** Codes one person may send in an hour. */
const MAX_GUESSES = 10;
const HELLO =
  'I don’t know you yet. In SAM, open Settings, Ask from anywhere, press “Connect my Slack” and send me the code you see.';

export interface SlackDeps {
  fetch?: typeof fetch;
  open?: typeof openLiveSocket;
}
interface Saved {
  appToken: string;
  botToken: string;
  team: string;
}

const saved = (ctx: Ctx): Saved | null => {
  const text = readSecret(ctx, SECRET);
  return text === null ? null : (JSON.parse(text) as Saved);
};

const PROBLEMS: Record<string, string> = {
  invalid_auth: 'Slack does not know this token. Copy it again',
  not_authed: 'Slack does not know this token. Copy it again',
  token_revoked: 'This token was withdrawn in Slack. Make a new one',
  account_inactive: 'This token was withdrawn in Slack. Make a new one',
  not_allowed_token_type: 'The two tokens are the wrong way round',
  missing_scope: 'The Slack app is missing a permission from the list',
  socket_mode_not_enabled: 'Turn on Socket Mode in the Slack app',
};

async function ask(
  token: string,
  method: string,
  body: Record<string, unknown>,
  deps: SlackDeps,
): Promise<Record<string, unknown>> {
  let data: unknown;
  try {
    const res = await (deps.fetch ?? fetch)(`${API}${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 429) throw new SamError('CONFLICT', 'Slack asked SAM to wait');
    data = await res.json();
  } catch (error) {
    if (isSamError(error)) throw error;
    throw new SamError('CONFLICT', 'Slack could not be reached', { cause: error });
  }
  const answer = z.looseObject({ ok: z.boolean(), error: z.string().optional() }).safeParse(data);
  if (answer.data?.ok !== true) {
    const why = answer.data?.error ?? '';
    throw new SamError('CONFLICT', PROBLEMS[why] ?? `Slack refused this (${why || 'no reason'})`);
  }
  return answer.data;
}

export interface SlackChatStatus {
  /** The workspace's name in Slack, or null without an app. */
  team: string | null;
  on: boolean;
  connected: boolean;
  problem: string | null;
}

export function slackChatStatus(ctx: Ctx): SlackChatStatus {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(STATE) as
    { value: string } | undefined;
  const state = (row === undefined ? {} : JSON.parse(row.value)) as Partial<SlackChatStatus>;
  return {
    team: saved(ctx)?.team ?? null,
    on: reachSettings(ctx).slack,
    connected: state.connected ?? false,
    problem: state.problem ?? null,
  };
}

function note(ctx: Ctx, connected: boolean, problem: string | null): void {
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    )
    .run(STATE, JSON.stringify({ connected, problem }));
}

const tokensSchema = z
  .object({
    /** From "Basic Information", for the connection. */
    appToken: z
      .string()
      .trim()
      .regex(/^xapp-[\w-]{10,300}$/, 'must be the app-level token, which starts with xapp-'),
    /** From "OAuth & Permissions", for the answers. */
    botToken: z
      .string()
      .trim()
      .regex(/^xoxb-[\w-]{10,300}$/, 'must be the bot token, which starts with xoxb-'),
  })
  .strict();

/** Keeps the tokens once Slack says both are right. It stays off until it is switched on. */
export async function saveSlackChat(
  ctx: Ctx,
  input: unknown,
  deps: SlackDeps = {},
): Promise<SlackChatStatus> {
  const v = parseInput(tokensSchema, input, 'Slack app');
  const who = await ask(v.botToken, 'auth.test', {}, deps);
  await ask(v.appToken, 'apps.connections.open', {}, deps);
  const team = typeof who.team === 'string' ? who.team.slice(0, 100) : 'Slack';
  saveSecret(ctx, SECRET, JSON.stringify({ ...v, team } satisfies Saved));
  note(ctx, false, null);
  audit(ctx, { action: 'ai_reach.slack_added', summary: `Connected a Slack app in “${team}”` });
  return slackChatStatus(ctx);
}

/** Forgets the app and everyone who was connected through it. */
export function removeSlackChat(ctx: Ctx): SlackChatStatus {
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key IN (?, ?)').run(SECRET, STATE);
    ctx.db.prepare("DELETE FROM reach_people WHERE via = 'slack'").run();
    ctx.db.prepare("DELETE FROM reach_codes WHERE via = 'slack'").run();
    audit(ctx, { action: 'ai_reach.slack_removed', summary: 'Removed the Slack app' });
  })();
  return slackChatStatus(ctx);
}

const envelopeSchema = z.object({
  type: z.string(),
  envelope_id: z.string().optional(),
  payload: z.unknown().optional(),
});
const eventSchema = z.object({
  team_id: z.string().min(1),
  event_id: z.string().min(1),
  event: z.object({
    type: z.enum(['message', 'app_mention']),
    user: z.string().min(1),
    text: z.string(),
    channel: z.string().min(1),
    channel_type: z.string().optional(),
    // What a bot wrote, or a change to an older message, is no question.
    bot_id: z.undefined().optional(),
    subtype: z.undefined().optional(),
  }),
});

const escaped = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export interface SlackChat {
  /** Makes the connection match what is switched on. Call it often. */
  sync: () => Promise<void>;
  busy: () => boolean;
  /** Sends an answer only this person sees; null while nothing is connected. */
  send: () => ((address: string, channel: string, text: string) => Promise<void>) | null;
  stop: () => void;
}

export function createSlackChat(ctx: Ctx, deps: SlackDeps = {}): SlackChat {
  const connect = deps.open ?? openLiveSocket;
  const now = () => ctx.now().getTime();
  let socket: LiveSocket | null = null;
  /** Which tokens the open connection belongs to; a late answer of an older one is dropped. */
  let using: string | null = null;
  let turn = 0;
  let failed = 0;
  let retryAt = 0;
  let stopped = false;
  /** Who was told how to connect, and when: not at every message. */
  const told = new Map<string, number>();
  /** Wrong codes someone sent since `at`, so nobody can try them all. */
  const guesses = new Map<string, { at: number; count: number }>();
  const confirms = (address: string, text: string) => {
    let g = guesses.get(address);
    if (g === undefined || now() - g.at > 3_600_000) g = { at: now(), count: 0 };
    guesses.set(address, g);
    g.count += 1;
    return g.count <= MAX_GUESSES && confirmSlackPerson(ctx, address, text);
  };

  const send = async (address: string, channel: string, text: string) => {
    const app = saved(ctx);
    if (app === null) return;
    const direct = channel.startsWith('D');
    await ask(
      app.botToken,
      direct ? 'chat.postMessage' : 'chat.postEphemeral',
      {
        channel,
        text: escaped(text),
        mrkdwn: false,
        ...(direct
          ? { unfurl_links: false, unfurl_media: false }
          : { user: address.slice(address.indexOf(':') + 1) }),
      },
      deps,
    );
  };

  const hangUp = () => {
    turn += 1;
    socket?.close();
    socket = null;
    using = null;
  };

  const wentWrong = (why: string) => {
    hangUp();
    failed += 1;
    retryAt = now() + Math.min(FIRST_PAUSE_MS * 2 ** (failed - 1), LONGEST_PAUSE_MS);
    note(ctx, false, why);
  };

  const heard = async (payload: unknown) => {
    const parsed = eventSchema.safeParse(payload);
    if (!parsed.success) return;
    const { event, team_id, event_id } = parsed.data;
    const direct = event.type === 'message';
    // In channels only what is said to SAM; the "message" of a mention would be a second copy.
    if (direct && event.channel_type !== 'im') return;
    const address = `${team_id}:${event.user}`;
    const text = plainSlack(event.text);
    if (direct && /\d{8}/.test(text) && confirms(address, text)) {
      guesses.delete(address);
      await send(address, event.channel, 'Connected. Ask me anything you may see in SAM.');
      return;
    }
    const taken = takeQuestion(ctx, {
      via: 'slack',
      address,
      channel: event.channel,
      key: event_id,
      text,
    });
    if (taken === 'unknown' && now() - (told.get(address) ?? 0) > 3_600_000) {
      told.set(address, now());
      await send(address, event.channel, HELLO);
    }
  };

  const open = async (app: Saved, key: string) => {
    using = key;
    const mine = ++turn;
    try {
      const { url } = await ask(app.appToken, 'apps.connections.open', {}, deps);
      const to = typeof url === 'string' && URL.canParse(url) ? new URL(url) : null;
      if (to?.protocol !== 'wss:' || !to.hostname.endsWith('.slack.com')) {
        throw new SamError('CONFLICT', 'Slack gave no address to connect to');
      }
      const opened = await connect(to, {
        onText: (text) => {
          if (stopped || turn !== mine) return;
          let envelope: z.infer<typeof envelopeSchema>;
          try {
            envelope = envelopeSchema.parse(JSON.parse(text));
          } catch {
            return;
          }
          // Slack sends it again when it isn't told quickly that it arrived.
          if (envelope.envelope_id !== undefined) {
            opened.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
          }
          if (envelope.type === 'disconnect') {
            // Slack does this every few hours; the next turn opens a new one.
            hangUp();
            retryAt = 0;
          } else if (envelope.type === 'hello') {
            failed = 0;
          } else if (envelope.type === 'events_api') {
            void heard(envelope.payload).catch((error: unknown) => {
              note(ctx, true, error instanceof Error ? error.message : String(error));
            });
          }
        },
        onClose: (why) => {
          if (!stopped && turn === mine) wentWrong(why);
        },
      });
      // Switched off, or stopped, meanwhile.
      if (stopped || turn !== mine) {
        opened.close();
        return;
      }
      socket = opened;
      note(ctx, true, null);
    } catch (error) {
      if (!stopped && turn === mine) {
        wentWrong(error instanceof Error ? error.message : String(error));
      }
    }
  };

  return {
    sync: async () => {
      if (stopped) return;
      const app = reachSettings(ctx).slack ? saved(ctx) : null;
      const key = app === null ? null : app.appToken + app.botToken;
      if (using !== null && using !== key) {
        hangUp();
        if (slackChatStatus(ctx).connected) note(ctx, false, null);
      }
      if (app === null || key === null) {
        failed = 0;
        retryAt = 0;
        if (slackChatStatus(ctx).connected) note(ctx, false, null);
        return;
      }
      if (using === null && retryAt <= now()) await open(app, key);
    },
    busy: () => using !== null,
    send: () => (saved(ctx) === null ? null : send),
    stop: () => {
      stopped = true;
      hangUp();
    },
  };
}
