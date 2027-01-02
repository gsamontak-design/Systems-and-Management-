import Database from 'better-sqlite3';
import {
  createUser,
  relayPublicBaseUrl,
  relaySetupRequest,
  saveRelayConnection,
  saveSettings,
  type ChatModel,
  type Role,
  type User,
} from '@sam/core';
import { tempDir } from '../../core/test/helpers.js';
import type { SqlLike, SqlValue } from '../../relay/src/store.js';
import worker, { RelaySite, type Env } from '../../relay/src/worker.js';
import { startApp } from '../src/app.js';

export const PASSWORD = 'correct horse battery';
export const RELAY = 'https://relay.example';
const ADMIN = 'admin-token-that-is-long-enough-1234567890';

function memorySql(): SqlLike {
  const db = new Database(':memory:');
  return {
    exec: (query: string, ...bindings: SqlValue[]) => {
      const st = db.prepare(query);
      if (!st.reader) {
        st.run(...bindings);
        return { toArray: () => [] };
      }
      const rows = st.all(...bindings) as Record<string, SqlValue>[];
      return { toArray: () => rows };
    },
  };
}

export interface Seen {
  method: string;
  url: string;
  body: string;
}

/** The running app and a relay of its own, all in this process. `seen` is all the relay saw. */
export async function appWithRelay(
  o: { old?: boolean; newsMs?: number; chatModel?: ChatModel } = {},
) {
  const site = new RelaySite({ storage: { sql: memorySql() } });
  const env: Env = {
    ADMIN_TOKEN: ADMIN,
    SITES: { idFromName: (n) => n, get: () => ({ fetch: (r) => site.fetch(r) }) },
  };
  const seen: Seen[] = [];
  /** Anyone on the internet, the app included. */
  const net = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith(RELAY)) throw new Error(`Not in tests: ${url}`);
    seen.push({
      method: init?.method ?? 'GET',
      url,
      body: typeof init?.body === 'string' ? init.body : '',
    });
    // A relay from before all this knows none of these addresses.
    if (o.old === true && url.includes('/outside')) return new Response('{}', { status: 404 });
    return worker.fetch(new Request(url, { ...init, redirect: 'manual' }), env);
  }) as typeof fetch;
  const app = await startApp({
    workspace: tempDir(),
    port: 0,
    model: null,
    ...(o.chatModel === undefined ? {} : { chatModel: o.chatModel }),
    outside: {
      cards: () => [],
      idleMs: 5,
      ...(o.newsMs === undefined ? {} : { newsMs: o.newsMs }),
    },
    // The background work (which also asks the relay) stays out of the way.
    firstRunMs: 3_600_000,
    tickMs: 3_600_000,
    deps: { fetch: net },
    onError: () => undefined,
  });
  const { ctx, url } = app;
  let cookie = '';
  const call = async <T = unknown>(op: string, args: unknown = {}, as?: string): Promise<T> => {
    const res = await fetch(`${url}/api/${op}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SAM-Request': '1', Cookie: as ?? cookie },
      body: JSON.stringify(args),
    });
    const set = res.headers.get('set-cookie');
    if (set !== null && as === undefined) cookie = set.split(';')[0] ?? '';
    const body = (await res.json()) as { result?: T; error?: { message: string } };
    if (!res.ok) throw new Error(body.error?.message);
    return body.result as T;
  };
  await call('setup', { email: 'ann@b.example', name: 'Ann', password: PASSWORD });
  // A new business starts with the strict switch on. Most tests here are about what it refuses.
  await call('setNothingLeaves', { on: false });
  const business = {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  };
  saveSettings(ctx, business);
  const made = await worker.fetch(
    new Request(`${RELAY}/v1/sites`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify(relaySetupRequest(ctx)),
    }),
    env,
  );
  const { siteId, pullKey } = (await made.json()) as { siteId: string; pullKey: string };
  const conn = saveRelayConnection(ctx, { url: RELAY, siteId, pullKey });
  const base = relayPublicBaseUrl(conn);
  saveSettings(ctx, { ...business, publicBaseUrl: base });
  /** A colleague, and how they call the app's own screens. */
  const teammate = async (role: Role, name = 'Ben') => {
    const user: User = createUser(
      { ...ctx, actor: { kind: 'system' } as never },
      { email: `${name}@b.example`, name, role, password: PASSWORD },
    );
    const res = await fetch(`${url}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SAM-Request': '1' },
      body: JSON.stringify({ email: user.email, password: PASSWORD }),
    });
    const own = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    return {
      user,
      call: <T = unknown>(op: string, args: unknown = {}) => call<T>(op, args, own),
    };
  };
  return { app, ctx, call, net, seen, base, siteId, pullKey, teammate, site };
}
