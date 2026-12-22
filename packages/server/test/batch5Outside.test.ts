import { request as plainRequest, type IncomingHttpHeaders } from 'node:http';
import { request as tlsRequest } from 'node:https';
import { networkInterfaces } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import {
  certificateFingerprint,
  confirmTwoStep,
  createCtx,
  listAudit,
  listUsers,
  openDatabase,
  startTwoStep,
} from '@sam/core';
import { totpCode, totpStep } from '../../core/src/security/totp.js';
import { tempDir } from '../../core/test/helpers.js';
import { startApp, type RunningApp } from '../src/app.js';
import { networkCards } from '../src/outside.js';

const PASSWORD = 'correct horse battery';
const FAR = 'sam.example.com';
const running: RunningApp[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((a) => a.stop()));
});

interface Got {
  status: number;
  headers: IncomingHttpHeaders;
  body: { result?: never; error?: { message: string; changed?: unknown }; [k: string]: unknown };
}

/** Sends a request with any headers, as a browser or a tunnel would. */
function send(
  url: string,
  headers: Record<string, string>,
  body: unknown = {},
  method = 'POST',
): Promise<Got & { certificate?: string }> {
  const u = new URL(url);
  const tls = u.protocol === 'https:';
  return new Promise((resolve, reject) => {
    const req = (tls ? tlsRequest : plainRequest)(
      u,
      { method, headers, agent: false, ...(tls ? { rejectUnauthorized: false } : {}) },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: text.startsWith('{') ? (JSON.parse(text) as Got['body']) : { text },
          });
        });
      },
    );
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : JSON.stringify(body));
  });
}

async function app(o: { workspace?: string } = {}) {
  const asked: string[] = [];
  const workspace = o.workspace ?? tempDir();
  const it = await startApp({
    workspace,
    port: 0,
    model: null,
    outside: { cards: () => [{ name: 'test0', address: '127.0.0.1' }], port: 0, idleMs: 5 },
    deps: {
      fetch: ((url: string) => {
        asked.push(url);
        return Promise.reject(new Error('no internet in tests'));
      }) as typeof fetch,
    },
    onError: () => undefined,
  });
  running.push(it);
  const { ctx, url } = it;
  let cookie = '';
  const host = new URL(url).host;
  const call = async (op: string, args: unknown = {}, more: Record<string, string> = {}) => {
    const r = await send(`${url}/api/${op}`, { 'x-sam-request': '1', host, cookie, ...more }, args);
    const [set] = r.headers['set-cookie'] ?? [];
    if (set !== undefined) cookie = set.split(';')[0] ?? '';
    return r;
  };
  if (o.workspace === undefined) {
    await call('setup', { email: 'ann@b.example', name: 'Ann', password: PASSWORD });
  }
  /** Turns two-step sign-in on for the owner; later codes come from `code`. */
  const twoStep = () => {
    const [user] = listUsers(ctx);
    const as = { ...ctx, actor: { kind: 'user' as const, id: user?.id ?? '', name: 'Ann' } };
    const { secret } = startTwoStep(as, user?.id ?? '');
    confirmTwoStep(as, user?.id ?? '', totpCode(secret, totpStep(new Date()) - 1));
    return () => totpCode(secret, totpStep(new Date()));
  };
  return { it, ctx, url, call, asked, workspace, twoStep };
}

/** A browser at the far end of the owner's tunnel. */
function far(url: string) {
  let cookie = '';
  const headers = {
    host: FAR,
    origin: `https://${FAR}`,
    'x-sam-request': '1',
    'x-forwarded-proto': 'https',
    'x-forwarded-for': '6.6.6.6, 203.0.113.9',
    'user-agent': 'Firefox',
  };
  return async (op: string, args: unknown = {}, more: Record<string, string> = {}) => {
    const r = await send(`${url}/api/${op}`, { ...headers, cookie, ...more }, args);
    const [set] = r.headers['set-cookie'] ?? [];
    if (set !== undefined) cookie = set.split(';')[0] ?? '';
    return { ...r, set };
  };
}

describe('while every way in is closed', () => {
  it('SAM listens on this computer only, asks the relay nothing and answers as before', async () => {
    const a = await app();
    await new Promise((r) => setTimeout(r, 100));
    expect(a.it.server.address()).toMatchObject({ address: '127.0.0.1' });
    const doors = await a.call('outsideDoors');
    expect(doors.body.result).toMatchObject({
      status: { network: null, networkProblem: null, relayReady: false },
    });
    expect(
      (doors.body.result as unknown as { doors: { open: boolean }[] }).doors.map((d) => d.open),
    ).toEqual([false, false, false, false]);
    expect(a.asked.filter((u) => u.includes('/outside'))).toEqual([]);
    // The same words and codes as before for any other host, forwarded or not.
    for (const more of [
      {},
      { 'x-forwarded-proto': 'https', 'x-forwarded-for': '1.2.3.4', origin: `https://${FAR}` },
    ]) {
      const no = await send(`${a.url}/api/needsSetup`, {
        host: FAR,
        'x-sam-request': '1',
        ...more,
      });
      expect(no.status).toBe(403);
      expect(no.body.error?.message).toBe('Open SAM at http://127.0.0.1');
      expect((await send(`${a.url}/`, { host: FAR, ...more }, undefined, 'GET')).status).toBe(404);
    }
    // And this computer itself is not asked for anything new.
    expect((await a.call('me', {}, { 'x-forwarded-for': '1.2.3.4' })).status).toBe(200);
    expect((await a.call('startPhonePairing')).body.error?.message).toContain('not switched');
  });

  it('only the owner opens one, and needs a connected relay for phones', async () => {
    const a = await app();
    expect((await a.call('openOutsideDoor', { door: 'window' })).status).toBe(400);
    const no = await a.call('openOutsideDoor', { door: 'phones' });
    expect(no.body.error?.message).toBe('Connect your online relay first');
    const { doors } = (await a.call('outsideDoors')).body.result as unknown as {
      doors: { open: boolean }[];
    };
    expect(doors.some((d) => d.open)).toBe(false);
  });
});

describe('from elsewhere, through the owner’s own tunnel', () => {
  async function opened() {
    const a = await app();
    const code = a.twoStep();
    await a.call('login', { email: 'ann@b.example', password: PASSWORD });
    expect(
      (await a.call('openOutsideDoor', { door: 'elsewhere', settings: { address: FAR } })).status,
    ).toBe(200);
    const there = far(a.url);
    return { a, there, code, credentials: { email: 'ann@b.example', password: PASSWORD } };
  }

  it('signs in with two-step only, with a cookie of its own', async () => {
    const { a, there, code, credentials } = await opened();
    expect((await there('login', credentials)).body).toEqual({ needsCode: true });
    const inside = await there('login', { ...credentials, code: code() });
    expect(inside.status).toBe(200);
    expect(inside.set).toMatch(
      /^__Host-sam_outside=[\w-]+; HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+; Secure$/,
    );
    const me = (await there('me')).body.result as unknown as { operations: string[] };
    expect(me.operations).toContain('contacts');
    expect(me.operations).not.toContain('openOutsideDoor');
    // The address is the one the tunnel saw, not one the visitor made up.
    const mine = (await a.call('outsideMine')).body.result as unknown as {
      sessions: { id: string; address: string; browser: string }[];
    };
    expect(mine.sessions).toMatchObject([{ address: '203.0.113.9', browser: 'Firefox' }]);
    // Its cookie is worth nothing on this computer or without the right name.
    const token = inside.set?.split(';')[0]?.split('=')[1] ?? '';
    expect((await a.call('me', {}, { cookie: `sam_session=${token}` })).status).toBe(401);
    expect((await there('me', {}, { cookie: `sam_session=${token}` })).status).toBe(401);
    // Ended from here: gone at the next click.
    await a.call('endOutsideSession', { id: mine.sessions[0]?.id });
    expect((await there('me')).status).toBe(401);
  });

  it('refuses other sites, other names and what stays at this computer', async () => {
    const { a, there, code, credentials } = await opened();
    await there('login', { ...credentials, code: code() });
    expect((await there('me')).status).toBe(200);
    for (const more of [
      { origin: 'https://evil.example' },
      { origin: `http://${FAR}` },
      { host: 'evil.example', origin: 'https://evil.example' },
      { 'x-forwarded-proto': 'http' },
      // Through the tunnel, but claiming to be this computer.
      { host: new URL(a.url).host, origin: a.url },
    ])
      expect((await there('me', {}, more)).status, JSON.stringify(more)).toBe(403);
    const bare = await send(`${a.url}/api/me`, {
      host: FAR,
      'x-sam-request': '1',
      'x-forwarded-proto': 'https',
    });
    expect(bare.status).toBe(403);
    for (const op of ['openOutsideDoor', 'createApiKey', 'connectAiApp', 'backupNow', 'setup'])
      expect((await there(op)).body.error?.message, op).toContain('SAM’s own computer');
    const practice = await send(`${a.url}/practice/api/me`, { host: FAR, 'x-sam-request': '1' });
    expect(practice.status).toBe(403);
    expect(
      (await send(`${a.url}/v1/contacts`, { host: FAR, 'x-forwarded-proto': 'https' }, '', 'GET'))
        .status,
    ).toBe(403);
    // Nothing big before signing in.
    expect((await far(a.url)('attachFile', { x: 'y'.repeat(20_000) })).status).toBe(413);
  });

  it('closing ends it at once, and stays closed after a restart', async () => {
    const { a, there, code, credentials } = await opened();
    await there('login', { ...credentials, code: code() });
    await a.call('closeOutsideDoor', { door: 'all' });
    expect((await there('me')).status).toBe(403);
    await a.it.stop();
    running.splice(running.indexOf(a.it), 1);
    const again = await app({ workspace: a.workspace });
    expect((await far(again.url)('needsSetup')).status).toBe(403);
  });

  it('writes every way in and failed try in the log', async () => {
    const { a, there, credentials } = await opened();
    for (let i = 0; i < 5; i++) await there('login', { ...credentials, password: 'wrong' });
    expect((await there('login', credentials)).status).toBe(429);
    const actions = listAudit(a.ctx).items.map((x) => x.action);
    expect(actions.filter((x) => x === 'outside.login_failed')).toHaveLength(5);
    expect(actions).toContain('outside.opened');
  });
});

describe('from the same network', () => {
  it('gives the screens over an encrypted connection, and nothing else', async () => {
    const a = await app();
    const code = a.twoStep();
    expect(
      (await a.call('openOutsideDoor', { door: 'network', settings: { card: 'gone' } })).status,
    ).toBe(200);
    const status = async () =>
      (await a.call('outsideDoors')).body.result as unknown as {
        status: {
          network: { addresses: string[]; fingerprint: string } | null;
          networkProblem: string | null;
        };
      };
    expect((await status()).status).toMatchObject({
      network: null,
      networkProblem: 'This computer is not on that network now.',
    });
    await a.call('openOutsideDoor', { door: 'network', settings: { card: 'test0' } });
    const { network } = (await status()).status;
    const address = network?.addresses.at(-1) ?? '';
    expect(address).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/);
    expect(network?.addresses[0]).toMatch(/^https:\/\/.+\.local:\d+$/);
    expect(network?.fingerprint).toBe(
      certificateFingerprint(
        (
          JSON.parse(
            a.ctx.db
              .prepare("SELECT value FROM workspace_meta WHERE key = 'network_certificate'")
              .pluck()
              .get() as string,
          ) as { cert: string }
        ).cert,
      ),
    );
    const headers = { origin: address, 'x-sam-request': '1' };
    const login = await send(`${address}/api/login`, headers, {
      email: 'ann@b.example',
      password: PASSWORD,
      code: code(),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers['set-cookie']?.[0]?.split(';')[0] ?? '';
    const me = (origin: string, host?: string) =>
      send(`${address}/api/me`, {
        'x-sam-request': '1',
        origin,
        cookie,
        ...(host === undefined ? {} : { host }),
      });
    expect((await me(address)).status).toBe(200);
    expect((await me('https://evil.example')).status).toBe(403);
    expect((await me('https://evil.example:1', 'evil.example:1')).status).toBe(403);
    // The parts for websites and other programs are not served here.
    for (const path of ['/v1/events', '/v1/contacts', '/practice/api/me', '/t/o/abc'])
      expect([403, 404], path).toContain((await send(`${address}${path}`, headers)).status);
    // Through the other way in, the same sign-in does not work.
    await a.call('openOutsideDoor', { door: 'elsewhere', settings: { address: FAR } });
    expect((await far(a.url)('me', {}, { cookie })).status).toBe(401);
    await a.call('closeOutsideDoor', { door: 'network' });
    await expect(me(address)).rejects.toThrow('ECONNREFUSED');
  });

  it('offers only private networks', () => {
    const v4 = (address: string, internal = false) =>
      [{ address, family: 'IPv4', internal }] as never;
    expect(
      networkCards({
        lo0: v4('127.0.0.1', true),
        en0: v4('192.168.1.20'),
        en1: v4('8.8.8.8'),
        tun0: [{ address: 'fe80::1', family: 'IPv6', internal: false }] as never,
      }),
    ).toEqual([{ name: 'en0', address: '192.168.1.20' }]);
    expect(networkCards().length).toBeLessThanOrEqual(Object.keys(networkInterfaces()).length);
  });
});

describe('two people changing the same record', () => {
  it('warns the later one, who may still save theirs', async () => {
    const a = await app();
    const c = (await a.call('createContact', { contact: { firstName: 'Zoe', lastName: 'Chef' } }))
      .body.result as unknown as { id: string; lastName: string; phone: string | null };
    const save = (patch: object, more: object = {}) =>
      a.call('updateContact', { id: c.id, patch, ...more });
    const was = { lastName: c.lastName, phone: c.phone };
    expect((await save({ lastName: 'Owner' }, { was })).status).toBe(200);
    const late = await save({ lastName: 'Cook' }, { was });
    expect(late.status).toBe(409);
    expect(late.body.error).toMatchObject({ changed: { lastName: 'Owner' } });
    // Another field, or the same change, is no clash.
    expect((await save({ phone: '+441632960001' }, { was: { phone: null } })).status).toBe(200);
    expect((await save({ lastName: 'Owner' }, { was: { lastName: 'Chef' } })).status).toBe(200);
    // Seen and meant: sent again without what it was.
    expect((await save({ lastName: 'Cook' })).status).toBe(200);
  });
});

describe('who else is here', () => {
  it('names colleagues with the same record open, for a while', async () => {
    const a = await app();
    const c = (await a.call('createContact', { contact: { firstName: 'Zoe' } })).body
      .result as unknown as { id: string };
    const look = (args: object) => a.call('recordPresence', args);
    expect((await look({ kind: 'contact', id: c.id })).body.result).toEqual([]);
    expect((await look({ kind: 'contact', id: 'nobody' })).status).toBe(404);
    expect((await look({ kind: 'spaceship', id: c.id })).status).toBe(400);
  });
});

it('a workspace from before these ways in opens with all of them closed', async () => {
  const a = await app();
  const db = openDatabase(a.ctx.db.name);
  const n = createCtx(db).db.prepare('SELECT count(*) FROM outside_doors').pluck().get();
  db.close();
  expect(n).toBe(0);
});
