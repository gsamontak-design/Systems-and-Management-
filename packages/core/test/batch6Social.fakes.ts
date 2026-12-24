import type { SocialDeps } from '../src/marketing/socialNetworks.js';
import { connectSocial } from '../src/marketing/socialNetworks.js';
import type { Ctx } from '../src/crm/context.js';

export interface Asked {
  method: string;
  url: string;
  headers: Headers;
  body: unknown;
}
export type Answer = { status?: number; body?: unknown } | 'offline';

/** Networks that only exist in this test: the first rule that fits the address answers. */
export function fakeNet(rules: Record<string, Answer | ((a: Asked) => Answer)>) {
  const asked: Asked[] = [];
  const reply = (input: string | URL | Request, init: RequestInit): Response => {
    const url = input instanceof Request ? input.url : String(input);
    const raw = init.body;
    let body: unknown = raw;
    if (typeof raw === 'string') {
      try {
        body = JSON.parse(raw);
      } catch {
        // Not data: kept as it is.
      }
    }
    const a: Asked = {
      method: init.method ?? 'GET',
      url,
      headers: new Headers(init.headers),
      body,
    };
    asked.push(a);
    const rule = Object.entries(rules).find(([part]) => {
      const [method = '', path] = part.split(' ');
      return path === undefined ? url.includes(part) : a.method === method && url.includes(path);
    })?.[1];
    if (rule === undefined) throw new Error(`Nobody answers ${a.method} ${url}`);
    const answer = typeof rule === 'function' ? rule(a) : rule;
    if (answer === 'offline') throw new TypeError('fetch failed');
    const { status = 200, body: out = {} } = answer;
    return out instanceof Uint8Array
      ? new Response(new Uint8Array(out), { status, headers: { 'Content-Type': 'image/jpeg' } })
      : new Response(typeof out === 'string' ? out : JSON.stringify(out), { status });
  };
  const net = ((input, init = {}) =>
    new Promise((done) => {
      done(reply(input, init));
    })) as typeof fetch;
  const deps: SocialDeps = {
    fetch: net,
    lookup: () => Promise.resolve(['93.184.216.34']),
    wait: () => Promise.resolve(),
  };
  return {
    fetch: net,
    asked,
    deps,
    rules,
    to: (part: string) => asked.filter((a) => a.url.includes(part)),
  };
}

export const BSKY = {
  createSession: { body: { accessJwt: 'jwt', did: 'did:plc:bloom', handle: 'bloom.bsky.social' } },
};
export const MASTODON = {
  verify_credentials: { body: { id: '7', username: 'bloom' } },
};
export const PAGE = {
  'me?fields=': {
    body: {
      id: '100',
      name: 'Bloom Flowers',
      category: 'Florist',
      instagram_business_account: { id: '200', username: 'bloom' },
    },
  },
};
export const BOT = {
  getMe: { body: { ok: true, result: { id: 9, is_bot: true, username: 'bloom_bot' } } },
};
export const BOT_KEY = `12345678:${'k'.repeat(35)}`;

export const connect = {
  bluesky: (ctx: Ctx, deps: SocialDeps) =>
    connectSocial(
      ctx,
      'bluesky',
      { handle: '@Bloom.bsky.social', password: 'abcd-efgh-ijkl-mnop' },
      deps,
    ),
  mastodon: (ctx: Ctx, deps: SocialDeps) =>
    connectSocial(ctx, 'mastodon', { server: 'mastodon.example', token: 'masto-key' }, deps),
  facebook: (ctx: Ctx, deps: SocialDeps) =>
    connectSocial(ctx, 'facebook', { token: 'page-key' }, deps),
  telegram: (ctx: Ctx, deps: SocialDeps) =>
    connectSocial(ctx, 'telegram', { token: BOT_KEY }, deps),
};

export const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 1)]);
export const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(40, 1),
]);
