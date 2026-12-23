import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { contactForEmail } from '../inbound/inbound.js';
import { MAX_LIVE_MESSAGE, openLiveSocket, type LiveSocket } from '../security/liveSocket.js';
import { readSecret, saveSecret } from '../security/secretBox.js';

/**
 * Live data links: SAM keeps a connection open to an app that sends messages all the time.
 * Each message with an email address in it becomes "live.message" on that person. No more
 * than so many a minute are used, so a busy app can't start a flood of runs; the rest are
 * counted and left out.
 */
const MAX_LINKS = 10;
const FIRST_PAUSE_MS = 5_000;
const LONGEST_PAUSE_MS = 10 * 60_000;
/** A connection that lasted this long was a good one: the next pause is short again. */
const STEADY_MS = 60_000;

export interface LiveLink {
  id: string;
  name: string;
  /** Without what comes after a "?": keys are often there. */
  address: string;
  emailField: string;
  perMinute: number;
  active: boolean;
  connected: boolean;
  used: number;
  nobody: number;
  dropped: number;
  lastMessageAt: string | null;
  problem: string | null;
}

interface Row {
  id: string;
  name: string;
  url: string;
  email_field: string;
  per_minute: number;
  active: 0 | 1;
  used: number;
  nobody: number;
  dropped: number;
  connected_at: string | null;
  last_message_at: string | null;
  problem: string | null;
}

/** The whole address, the key and the first message; any of them can hold a secret. */
interface Secret {
  url: string;
  authorization?: string | undefined;
  firstMessage?: string | undefined;
}
const secretKey = (id: string) => `app:live-link:${id}`;

const fromRow = (r: Row): LiveLink => ({
  id: r.id,
  name: r.name,
  address: r.url,
  emailField: r.email_field,
  perMinute: r.per_minute,
  active: r.active === 1,
  connected: r.connected_at !== null,
  used: r.used,
  nobody: r.nobody,
  dropped: r.dropped,
  lastMessageAt: r.last_message_at,
  problem: r.problem,
});

const rows = (ctx: Ctx) => ctx.db.prepare('SELECT * FROM live_links ORDER BY name').all() as Row[];
export const listLiveLinks = (ctx: Ctx): LiveLink[] => rows(ctx).map(fromRow);

function getLiveLink(ctx: Ctx, id: string): LiveLink {
  const link = listLiveLinks(ctx).find((l) => l.id === id);
  if (link === undefined) throw notFound('Live link', id);
  return link;
}

const linkSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    /** Named so the activity log hides it: keys are often part of the address. */
    secretUrl: z
      .string()
      .trim()
      .max(2000)
      .refine((u) => {
        const url = URL.canParse(u) ? new URL(u) : null;
        return url?.protocol === 'wss:' && url.username === '' && url.password === '';
      }, 'must be an address that starts with wss://'),
    /** Sent as the Authorization header, e.g. "Bearer abc". */
    authorization: z
      .string()
      .trim()
      .max(4000)
      .regex(/^[\x20-\x7e]*$/)
      .optional(),
    /** Sent once connected, for apps that want to hear what to send. */
    firstMessage: z.string().trim().max(4000).optional(),
    /** Where the person's email is in each message, e.g. "customer.email". */
    emailField: z
      .string()
      .trim()
      .max(200)
      .regex(/^[\w-]+(\.[\w-]+)*$/, 'must be a name like email or customer.email'),
    perMinute: z.number().int().min(1).max(60).default(10),
  })
  .strict();

/** Adds a link, switched off until the person turns it on. */
export function addLiveLink(ctx: Ctx, input: unknown): LiveLink {
  const v = parseInput(linkSchema, input, 'live link');
  const all = rows(ctx);
  if (all.length >= MAX_LINKS) {
    throw new SamError('VALIDATION', `SAM can keep ${String(MAX_LINKS)} live links at most`);
  }
  if (all.some((l) => l.name.toLowerCase() === v.name.toLowerCase())) {
    throw new SamError('CONFLICT', `There is already a live link called “${v.name}”`);
  }
  const id = ctx.newId();
  const url = new URL(v.secretUrl);
  const secret: Secret = {
    url: url.href,
    authorization: v.authorization === '' ? undefined : v.authorization,
    firstMessage: v.firstMessage === '' ? undefined : v.firstMessage,
  };
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO live_links (id, name, url, email_field, per_minute, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, v.name, `wss://${url.host}`, v.emailField, v.perMinute, timestamp(ctx));
    saveSecret(ctx, secretKey(id), JSON.stringify(secret));
  })();
  return getLiveLink(ctx, id);
}

export function switchLiveLink(ctx: Ctx, id: string, on: boolean): LiveLink {
  getLiveLink(ctx, id);
  ctx.db
    .prepare('UPDATE live_links SET active = ?, problem = NULL WHERE id = ?')
    .run(on ? 1 : 0, id);
  return getLiveLink(ctx, id);
}

export function removeLiveLink(ctx: Ctx, id: string): void {
  getLiveLink(ctx, id);
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM live_links WHERE id = ?').run(id);
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(secretKey(id));
  })();
}

/** The value at "a.b.c" in a message, when it is text. */
function textAt(message: unknown, path: string): string | null {
  let value = message;
  for (const part of path.split('.')) {
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, part)) return null;
    value = (value as Record<string, unknown>)[part];
  }
  return typeof value === 'string' ? value : null;
}

/** Uses one message of a link: true when it became an event on someone. */
export function takeLiveMessage(ctx: Ctx, id: string, text: string): boolean {
  const link = getLiveLink(ctx, id);
  let used = false;
  try {
    const data = JSON.parse(text) as unknown;
    const email = textAt(data, link.emailField);
    if (email !== null) {
      ctx.db.transaction(() => {
        const contact = contactForEmail(ctx, email, {}, 'live link');
        recordEvent(ctx, {
          type: 'live.message',
          contactId: contact.id,
          source: 'api',
          properties: { link: link.name, data },
        });
      })();
      used = true;
    }
  } catch {
    // Not JSON, not a real email address, or too big for an event: counted with "nobody".
  }
  ctx.db
    .prepare(
      `UPDATE live_links SET ${used ? 'used = used + 1' : 'nobody = nobody + 1'},
         last_message_at = ? WHERE id = ?`,
    )
    .run(timestamp(ctx), id);
  return used;
}

interface Open {
  socket: LiveSocket | null;
  since: number;
  /** How often in a row it failed, and when to try again. */
  failed: number;
  retryAt: number;
  minute: number;
  inMinute: number;
}

export interface LiveLinks {
  /** Opens and closes connections so they match what is switched on. Call it often. */
  sync: () => Promise<void>;
  /** Whether a connection is open or being tried. */
  busy: () => boolean;
  stop: () => void;
}

/** Keeps the connections of every link that is switched on. */
export function createLiveLinks(ctx: Ctx, deps: { open?: typeof openLiveSocket } = {}): LiveLinks {
  const connect = deps.open ?? openLiveSocket;
  const now = () => ctx.now().getTime();
  const links = new Map<string, Open>();
  let stopped = false;
  const note = (id: string, connected: boolean, problem: string | null) => {
    ctx.db
      .prepare('UPDATE live_links SET connected_at = ?, problem = ? WHERE id = ?')
      .run(connected ? timestamp(ctx) : null, problem, id);
  };
  // Left over from when SAM last ran.
  ctx.db.prepare('UPDATE live_links SET connected_at = NULL WHERE connected_at IS NOT NULL').run();

  const drop = (id: string) => {
    const o = links.get(id);
    links.delete(id);
    o?.socket?.close();
    note(id, false, null);
  };

  const failed = (id: string, o: Open, why: string) => {
    // Switched off, or stopped, meanwhile: nothing to note.
    if (stopped || links.get(id) !== o) return;
    o.failed = o.socket !== null && now() - o.since >= STEADY_MS ? 1 : o.failed + 1;
    o.socket = null;
    o.retryAt = now() + Math.min(FIRST_PAUSE_MS * 2 ** (o.failed - 1), LONGEST_PAUSE_MS);
    note(id, false, why);
  };

  const heard = (link: Row, o: Open, text: string) => {
    if (stopped || links.get(link.id) !== o) return;
    const minute = Math.floor(now() / 60_000);
    if (o.minute !== minute) {
      o.minute = minute;
      o.inMinute = 0;
    }
    if (o.inMinute >= link.per_minute || text.length > MAX_LIVE_MESSAGE) {
      ctx.db.prepare('UPDATE live_links SET dropped = dropped + 1 WHERE id = ?').run(link.id);
      return;
    }
    o.inMinute += 1;
    if (ctx.db.prepare('SELECT 1 FROM live_links WHERE id = ?').get(link.id) !== undefined) {
      takeLiveMessage(ctx, link.id, text);
    }
  };

  const open = async (link: Row, o: Open) => {
    const saved = readSecret(ctx, secretKey(link.id));
    if (saved === null) {
      failed(link.id, o, 'Its key can not be read on this computer. Add the link again');
      return;
    }
    const secret = JSON.parse(saved) as Secret;
    try {
      const socket = await connect(
        new URL(secret.url),
        {
          onText: (text) => {
            heard(link, o, text);
          },
          onClose: (why) => {
            failed(link.id, o, why);
          },
        },
        secret.authorization === undefined
          ? {}
          : { headers: { Authorization: secret.authorization } },
      );
      if (stopped || links.get(link.id) !== o) {
        socket.close();
        return;
      }
      o.socket = socket;
      o.since = now();
      note(link.id, true, null);
      if (secret.firstMessage !== undefined) socket.send(secret.firstMessage);
    } catch (error) {
      failed(link.id, o, error instanceof Error ? error.message : String(error));
    }
  };

  return {
    sync: async () => {
      if (stopped) return;
      const on = rows(ctx).filter((r) => r.active === 1);
      for (const id of [...links.keys()]) if (!on.some((l) => l.id === id)) drop(id);
      await Promise.all(
        on.map(async (link) => {
          let o = links.get(link.id);
          if (o === undefined) {
            o = { socket: null, since: 0, failed: 0, retryAt: 0, minute: 0, inMinute: 0 };
            links.set(link.id, o);
          }
          if (o.socket === null && o.retryAt <= now()) await open(link, o);
        }),
      );
    },
    busy: () => links.size > 0,
    stop: () => {
      stopped = true;
      for (const o of links.values()) o.socket?.close();
      links.clear();
    },
  };
}
