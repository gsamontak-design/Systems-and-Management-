import { randomToken } from './crypto.js';
import { PHONE_FILES } from './phonePage.js';
import { pushAll, vapidKeys } from './push.js';
import { isOwner, json, type SiteRequest } from './site.js';

/**
 * Passes messages between the client's app and its people outside: their paired phones and
 * the online AI apps they let in, and calls its AI answers on the business's own number (Twilio
 * asks what to say). The app asks for what is waiting and answers it; nothing
 * is kept, in memory only while someone waits, and nothing is passed on until the app has
 * said that its owner switched it on. What phones send is sealed: the relay can't read it.
 */
interface Ask {
  id: string;
  to: 'phone' | 'ai' | 'call';
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  body: string;
}
interface Waiting {
  ask: Ask;
  taken: boolean;
  done: (r: Response) => void;
}

const WAIT_MS = 25_000;
/** An app that has asked before, but not for this long, is closed or asleep. */
const GONE_MS = 60_000;
const MAX_WAITING = 20;
const MAX_ASK = 128 * 1024;
const MAX_ANSWER = 3 * 1024 * 1024;

/** What an AI app says that the client's app needs; never where the request came from. */
const PASS_ON = ['authorization', 'content-type', 'accept'];
/** What the app may answer besides the words. */
const PASS_BACK = ['content-type', 'location', 'www-authenticate', 'allow'];

const fail = (status: number, message: string, extra: Record<string, string> = {}) =>
  json(status, { error: { message } }, extra);
const asleep = () =>
  fail(503, 'SAM does not answer. Its computer may be off or asleep.', { 'Retry-After': '30' });

export class Bridge {
  private readonly waiting = new Map<string, Waiting>();
  private askedAt: number | null = null;

  /** Answers what belongs to phones and online AI apps, or null for anything else. */
  async answer(req: SiteRequest): Promise<Response | null> {
    const { request, scope, path, store } = req;
    if (scope === 'owner' && /^\/outside(?:\/|$)/.test(path)) return this.owner(req);
    const to = /^\/phone(?:\/|$)/.test(path)
      ? 'phone'
      : path.startsWith('/connect/')
        ? 'ai'
        : path.startsWith('/call/')
          ? 'call'
          : null;
    if (scope !== 'public' || to === null || store.getConfig() === null) return null;
    // Switched off, it looks as if it had never been here.
    if (store.choice(`outside_${to}`) !== 'yes') return null;
    const { method } = request;
    if (to === 'phone' && method === 'GET') {
      if (path === '/phone') {
        // The address must end in a slash, for the parts of the page.
        return new Response(null, { status: 308, headers: { Location: './phone/' } });
      }
      if (path === '/phone/push-key') {
        return json(200, { key: (await vapidKeys(store)).publicKey });
      }
      return PHONE_FILES[path]?.() ?? fail(404, 'Not found');
    }
    if (to === 'phone' && (method !== 'POST' || path !== '/phone/ask'))
      return fail(404, 'Not found');
    if (to === 'call' && method !== 'POST') return fail(404, 'Not found');
    const allowed = await store.allowVisitor(
      request.headers.get('cf-connecting-ip'),
      to === 'ai' ? 'connect' : to,
      req.now(),
    );
    if (!allowed) return fail(429, 'Too many requests; try again later', { 'Retry-After': '600' });
    const body = method === 'GET' || method === 'HEAD' ? '' : await request.text();
    if (body.length > MAX_ASK) return fail(413, 'Too big');
    if (to === 'phone') {
      const m = parse(body) as { to?: unknown; box?: unknown } | null;
      if (
        typeof m?.to !== 'string' ||
        !/^[\w-]{16,64}$/.test(m.to) ||
        typeof m.box !== 'string' ||
        !/^[\w-]{40,}$/.test(m.box)
      ) {
        return fail(400, 'Needs to and box');
      }
      return this.pass(req, { to, method, path: m.to, query: '', headers: {}, body: m.box });
    }
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      if (PASS_ON.includes(name) || name.startsWith('mcp-')) headers[name] = value.slice(0, 2000);
    });
    const query = new URL(request.url).search.slice(1);
    return this.pass(req, { to, method, path, query, headers, body });
  }

  private pass({ now }: SiteRequest, ask: Omit<Ask, 'id'>): Promise<Response> | Response {
    if (this.askedAt !== null && now().getTime() - this.askedAt > GONE_MS) return asleep();
    if (this.waiting.size >= MAX_WAITING) return fail(429, 'Busy; try again in a moment');
    const id = randomToken(16);
    return new Promise<Response>((resolve) => {
      const done = (r: Response) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        resolve(r);
      };
      const timer = setTimeout(() => {
        done(asleep());
      }, WAIT_MS);
      this.waiting.set(id, { ask: { ...ask, id }, taken: false, done });
    });
  }

  private async owner({ request, path, store, now }: SiteRequest): Promise<Response> {
    if (!(await isOwner(request, store.getConfig()))) return fail(401, 'Unknown site or wrong key');
    const at = `${request.method} ${path}`;
    if (at === 'GET /outside/next') {
      this.askedAt = now().getTime();
      const fresh = [...this.waiting.values()].filter((w) => !w.taken);
      for (const w of fresh) w.taken = true;
      return json(200, { asks: fresh.map((w) => w.ask) });
    }
    const raw = request.method === 'GET' ? '' : await request.text();
    if (raw.length > MAX_ANSWER) return fail(413, 'Too big');
    const body = parse(raw) as Record<string, unknown> | null;
    if (at === 'PUT /outside') {
      if (typeof body?.phones !== 'boolean' || typeof body.ai !== 'boolean') {
        return fail(400, 'Needs phones and ai: true or false');
      }
      store.setChoice('outside_phone', body.phones ? 'yes' : 'no');
      store.setChoice('outside_ai', body.ai ? 'yes' : 'no');
      // An app from before calls says nothing about them.
      store.setChoice('outside_call', body.calls === true ? 'yes' : 'no');
      const open = { phone: body.phones, ai: body.ai, call: body.calls === true };
      for (const w of [...this.waiting.values()]) {
        if (!open[w.ask.to]) w.done(fail(404, 'Not found'));
      }
      return json(200, { ok: true });
    }
    if (at === 'POST /outside/answer') {
      const w = this.waiting.get(String(body?.id));
      // The one who asked has stopped waiting: nothing to do.
      if (w === undefined) return json(200, { ok: false });
      w.done(answered(body));
      return json(200, { ok: true });
    }
    if (at === 'POST /outside/push') {
      if (!Array.isArray(body?.items) || body.items.length > 100) return fail(400, 'Needs items');
      return json(200, {
        statuses: await pushAll(
          store,
          body.items,
          new URL(request.headers.get('x-sam-relay-url') ?? request.url).origin,
          now(),
        ),
      });
    }
    return fail(404, 'Not found');
  }
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The app's answer as a web answer. Its pages may run and load nothing. */
function answered(a: Record<string, unknown> | null): Response {
  const headers = new Headers({
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  });
  for (const [k, v] of Object.entries((a?.headers ?? {}) as Record<string, unknown>)) {
    if ((PASS_BACK.includes(k) || k.startsWith('mcp-')) && typeof v === 'string') headers.set(k, v);
  }
  const status = Number(a?.status);
  const known = Number.isInteger(status) && status >= 200 && status <= 599;
  const empty = [202, 204, 304].includes(status);
  return new Response(empty ? null : typeof a?.body === 'string' ? a.body : '', {
    status: known ? status : 502,
    headers,
  });
}
