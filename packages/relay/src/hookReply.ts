import { isOwner, json, type SiteRequest } from './site.js';
import type { InboxItem } from './store.js';

/**
 * Lets the client's app choose what a webhook's sender gets back. Only while the app is asking
 * for new webhooks (its owner switched that on and an automation replies): the post is written
 * down as always, handed over at once, and its sender waits a few seconds for the app. Without
 * an answer it gets the usual one. In memory only: nothing about it is kept.
 */
const WAIT_MS = 8000;
/** How long the app's question stays open before it asks again. */
const HOLD_MS = 25_000;
/** An app that hasn't asked again for this long is closed or asleep. */
const GONE_MS = 3000;
const MAX_WAITING = 20;
const MAX_REPLY = 64 * 1024;

const fail = (status: number, message: string) => json(status, { error: { message } });

export class HookReplies {
  private readonly senders = new Map<number, (r: Response | null) => void>();
  private fresh: InboxItem[] = [];
  /** The app's open question, if it is asking right now. */
  private give: (() => void) | null = null;
  private lastAsked: number | null = null;

  /** The answer for the webhook that just became `item`, or null for the usual one. */
  wait(item: InboxItem | undefined, now: Date): Promise<Response | null> {
    const there =
      this.give !== null || (this.lastAsked !== null && now.getTime() - this.lastAsked <= GONE_MS);
    if (item === undefined || !there || this.senders.size >= MAX_WAITING) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const done = (r: Response | null) => {
        clearTimeout(timer);
        this.senders.delete(item.id);
        this.fresh = this.fresh.filter((i) => i.id !== item.id);
        resolve(r);
      };
      const timer = setTimeout(() => {
        // Nobody came back for it: the computer may have fallen asleep, so the next don't wait.
        if (this.give === null) this.lastAsked = null;
        done(null);
      }, WAIT_MS);
      this.senders.set(item.id, done);
      this.fresh.push(item);
      this.give?.();
    });
  }

  /** The app's side, or null for any other address. */
  async owner({ request, path, scope, store, now }: SiteRequest): Promise<Response | null> {
    if (scope !== 'owner' || !/^\/hooks\/(?:next|answer)$/.test(path)) return null;
    if (!(await isOwner(request, store.getConfig()))) return fail(401, 'Unknown site or wrong key');
    if (request.method === 'GET' && path === '/hooks/next') {
      // Only looking whether this relay can do it.
      if (new URL(request.url).searchParams.get('hold') === 'no') return json(200, { items: [] });
      // A newer question takes the place of an older one.
      this.give?.();
      if (this.fresh.length === 0) {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            if (this.give === done) this.give = null;
            resolve();
          };
          const timer = setTimeout(done, HOLD_MS);
          this.give = done;
        });
      }
      this.lastAsked = now().getTime();
      const items = this.fresh;
      this.fresh = [];
      return json(200, { items });
    }
    if (request.method === 'POST' && path === '/hooks/answer') {
      const raw = await request.text();
      if (raw.length > MAX_REPLY) return fail(413, 'Too big');
      const a = answerIn(raw);
      if (a === null) return fail(400, 'Needs id and reply');
      this.senders.get(a.id)?.(a.reply);
      return json(200, { ok: true });
    }
    return fail(404, 'Not found');
  }
}

function answerIn(raw: string): { id: number; reply: Response | null } | null {
  let a: { id?: unknown; reply?: unknown } | null;
  try {
    a = JSON.parse(raw) as typeof a;
  } catch {
    return null;
  }
  if (typeof a?.id !== 'number') return null;
  if (a.reply === null) return { id: a.id, reply: null };
  const r = a.reply as { status?: unknown; type?: unknown; body?: unknown } | undefined;
  const status = Number(r?.status);
  // Never a redirect, and never a page a browser would run.
  if (
    !Number.isInteger(status) ||
    status < 200 ||
    status > 599 ||
    (status >= 300 && status < 400) ||
    status === 204 ||
    status === 205 ||
    typeof r?.body !== 'string'
  ) {
    return null;
  }
  return {
    id: a.id,
    reply: new Response(r.body, {
      status,
      headers: {
        'Content-Type':
          r.type === 'text' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      },
    }),
  };
}
