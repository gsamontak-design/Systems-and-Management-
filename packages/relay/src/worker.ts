import { Bridge } from './bridge.js';
import { randomToken, safeEqual } from './crypto.js';
import { MAX_UPLOAD_FORM_BYTES } from './formUpload.js';
import { HookReplies } from './hookReply.js';
import { handleSite, json, type Scope, type SiteRequest } from './site.js';
import { SiteStore, type SqlLike } from './store.js';

/**
 * SAM relay: a tiny Cloudflare Worker (free plan) that gives each client's SAM a public
 * address for email opens and clicks, unsubscribe links, website forms and webhooks. Each
 * client gets its own Durable Object with its own SQLite storage. The client's app collects
 * what arrived and keeps it on the client's own computer; the relay then forgets it.
 *
 *   /s/<site>/...                     public (see site.ts)
 *   /v1/sites/<site>/inbox|ack|config|ai|chat|help|booking|pages|popups|reviews|surveys|forms|portal|quotes|checks|helpers|withdraw|status  the client's app, with its pull key
 *   /v1/sites/<site>/documents[/<id>]  the same, for files shared by private link
 *   /v1/sites/<site>/signing[/<id>]    the same, for documents to sign
 *   /v1/sites/<site>/portal/files[/<id>], /portal/uploads/<id>  files in the customer portal
 *   /v1/sites/<site>/live, /chat/files/<id>  who is on the website now, and files in chat
 *   /v1/sites/<site>/outside[/next|/answer|/push]  phones and online AI apps (see bridge.ts)
 *   /v1/sites/<site>/hooks/next|answer  what a webhook's sender gets back (see hookReply.ts)
 *   POST /v1/sites                    Sam only, with the admin token: add a client
 */
export interface DurableObjectStubLike {
  fetch: (request: Request) => Promise<Response>;
}
export interface DurableObjectNamespaceLike {
  idFromName: (name: string) => unknown;
  get: (id: never) => DurableObjectStubLike;
}
export interface Env {
  SITES: DurableObjectNamespaceLike;
  ADMIN_TOKEN?: string;
}

const MAX_BODY = 128 * 1024;
const MAX_HELP_BODY = 3 * 1024 * 1024;
/** A 10 MB file, encrypted, with its name. */
const MAX_DOCUMENT_BODY = 10 * 1024 * 1024 + 4096;
/** A 5 MB picture or PDF in chat, with room for its encryption. */
const MAX_CHAT_FILE_BODY = 5 * 1024 * 1024 + 4096;
const SCOPE_HEADER = 'x-sam-relay-scope';
const URL_HEADER = 'x-sam-relay-url';

const isUpload = (r: Request) =>
  (r.headers.get('content-type') ?? '').includes('multipart/form-data');

async function forward(env: Env, siteId: string, scope: Scope, path: string, request: Request) {
  const declared = Number(request.headers.get('content-length') ?? '0');
  // Only the app's page and file uploads may be big; the site checks again.
  const max =
    scope === 'owner' &&
    [
      '/help',
      '/booking',
      '/pages',
      '/popups',
      '/reviews',
      '/surveys',
      '/forms',
      '/portal',
      '/quotes',
      '/checks',
      '/helpers',
      '/status',
      '/ai',
      '/outside/answer',
    ].includes(path)
      ? MAX_HELP_BODY
      : scope === 'owner' && (path.startsWith('/documents/') || path.startsWith('/portal/files/'))
        ? MAX_DOCUMENT_BODY
        : path.startsWith('/chat/files/') || /^\/(?:chat|portal)\/[^/]+\/file$/.test(path)
          ? MAX_CHAT_FILE_BODY
          : /^\/(?:f|job)\//.test(path) && isUpload(request)
            ? MAX_UPLOAD_FORM_BYTES
            : MAX_BODY;
  if (declared > max) return json(413, { error: { message: 'Too big' } });
  const headers = new Headers(request.headers);
  headers.set(SCOPE_HEADER, scope); // set here, so callers can never choose their own scope
  headers.set(URL_HEADER, request.url); // the public address, which Twilio's signature covers
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const url = new URL(request.url);
  const inner = new Request(`https://site${path}${url.search}`, {
    method: request.method,
    headers,
    ...(hasBody ? { body: await request.arrayBuffer() } : {}),
  });
  const stub = env.SITES.get(env.SITES.idFromName(siteId) as never);
  return stub.fetch(inner);
}

const SITE = '([A-Za-z0-9_-]{16,64})';
const PUBLIC = new RegExp(`^/s/${SITE}(/.*)$`);
const OWNER = new RegExp(
  `^/v1/sites/${SITE}(/(?:inbox|ack|config|live|ai|chat(?:/files/[A-Za-z0-9_-]{1,64})?|help|booking|pages|popups|reviews|surveys|forms|portal(?:/files(?:/[0-9a-f]{64})?|/uploads/[A-Za-z0-9_-]{1,64})?|quotes|checks|helpers|withdraw|status|hooks/(?:next|answer)|outside(?:/(?:next|answer|push))?|(?:documents|signing)(?:/[0-9a-f]{64})?))$`,
);

const WELL_KNOWN = new RegExp(
  `^/\\.well-known/(oauth-protected-resource|oauth-authorization-server|openid-configuration)/s/${SITE}/connect(?:/mcp)?$`,
);

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === '/health') return json(200, { ok: true });
  const pub = PUBLIC.exec(path);
  if (pub !== null) return forward(env, pub[1] ?? '', 'public', pub[2] ?? '/', request);
  // Where AI apps look first for how to sign in to an address inside a site.
  const known = WELL_KNOWN.exec(path);
  if (known !== null) {
    return forward(
      env,
      known[2] ?? '',
      'public',
      `/connect/.well-known/${known[1] ?? ''}`,
      request,
    );
  }
  const own = OWNER.exec(path);
  if (own !== null) return forward(env, own[1] ?? '', 'owner', own[2] ?? '/', request);
  if (path === '/v1/sites' && request.method === 'POST') {
    const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    const admin = env.ADMIN_TOKEN;
    if (
      admin === undefined ||
      admin.length < 32 ||
      token === undefined ||
      !safeEqual(token, admin)
    ) {
      return json(401, { error: { message: 'Not allowed' } });
    }
    const siteId = randomToken(16);
    const setup = new Request(request.url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: await request.arrayBuffer(),
    });
    return forward(env, siteId, 'admin', `/setup/${siteId}`, setup);
  }
  return json(404, { error: { message: 'Not found' } });
}

/** One client's site: its settings and inbox, in its own SQLite database. */
export class RelaySite {
  private readonly store: SiteStore;
  private readonly bridge = new Bridge();
  private readonly hooks = new HookReplies();

  /** Cloudflare also passes `env`, which a site doesn't need. */
  constructor(state: { storage: { sql: SqlLike } }) {
    this.store = new SiteStore(state.storage.sql);
  }

  async fetch(request: Request): Promise<Response> {
    const scope = request.headers.get(SCOPE_HEADER);
    if (scope !== 'public' && scope !== 'owner' && scope !== 'admin') {
      return json(400, { error: { message: 'Bad request' } });
    }
    const asked = {
      request,
      scope,
      path: new URL(request.url).pathname,
      store: this.store,
      now: () => new Date(),
      hookReply: () => this.hooks.wait(this.store.newest(), new Date()),
    } satisfies SiteRequest;
    return (
      (await this.bridge.answer(asked)) ?? (await this.hooks.owner(asked)) ?? handleSite(asked)
    );
  }
}

export default {
  fetch: (request: Request, env: Env) =>
    handleRequest(request, env).catch(() =>
      json(500, { error: { message: 'Something went wrong' } }),
    ),
};
