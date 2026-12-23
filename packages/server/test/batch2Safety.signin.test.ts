import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { startApp } from '../src/app.js';
import { diskEncryption, readFileVault } from '../src/diskEncryption.js';
import { tempDir } from '../../core/test/helpers.js';
import { owner, teammate, type Answer } from './kit.js';

const PASSWORD = 'correct horse battery';
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest();
const text = (b: Buffer) => b.toString('base64url');

/** A pretend device: makes and answers with passkeys the way a browser hands them over. */
function device(kind: 'ec' | 'rsa' = 'ec') {
  const pair: { privateKey: KeyObject; publicKey: KeyObject } =
    kind === 'ec'
      ? generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      : generateKeyPairSync('rsa', { modulusLength: 2048 });
  const id = sha(pair.publicKey.export({ format: 'der', type: 'spki' })).subarray(0, 20);
  let count = 0;
  const client = (type: string, challenge: string, origin: string, more = {}) =>
    Buffer.from(JSON.stringify({ type, challenge, origin, ...more }));
  const head = (flags: number, host: string, n: number) => {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(n);
    return Buffer.concat([sha(host), Buffer.from([flags]), c]);
  };
  return {
    id: text(id),
    make(
      challenge: string,
      origin: string,
      o: { flags?: number; host?: string; type?: string; id?: Buffer } = {},
    ) {
      const size = Buffer.alloc(2);
      size.writeUInt16BE(id.length);
      return {
        id: text(o.id ?? id),
        clientData: text(client(o.type ?? 'webauthn.create', challenge, origin)),
        device: text(
          Buffer.concat([
            head(o.flags ?? 0x45, o.host ?? 'localhost', count),
            Buffer.alloc(16),
            size,
            id,
          ]),
        ),
        publicKey: text(pair.publicKey.export({ format: 'der', type: 'spki' })),
      };
    },
    answer(
      challenge: string,
      origin: string,
      o: {
        flags?: number;
        host?: string;
        type?: string;
        count?: number;
        more?: object;
        key?: KeyObject;
      } = {},
    ) {
      count = o.count ?? count + 1;
      const c = client(o.type ?? 'webauthn.get', challenge, origin, o.more);
      const d = head(o.flags ?? 0x05, o.host ?? 'localhost', count);
      return {
        id: text(id),
        clientData: text(c),
        device: text(d),
        signature: text(sign('sha256', Buffer.concat([d, sha(c)]), o.key ?? pair.privateKey)),
      };
    },
  };
}

/** The owner, with SAM open at http://localhost, where browsers allow passkeys. */
async function atLocalhost() {
  const o = await owner();
  const origin = o.base.replace('127.0.0.1', 'localhost');
  let cookie = '';
  const call = async (op: string, args: unknown = {}): Promise<Answer> => {
    const res = await fetch(`${origin}/api/${op}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SAM-Request': '1', Cookie: cookie },
      body: JSON.stringify(args),
    });
    const set = res.headers.get('set-cookie');
    if (set !== null) cookie = set.split(';')[0] ?? '';
    return { status: res.status, body: (await res.json()) as Answer['body'] };
  };
  await call('login', { email: 'sam@bloom.example', password: PASSWORD });
  const challenge = async (op: string) => {
    const b = (await call(op)).body as { challenge?: string; result?: { challenge: string } };
    return b.challenge ?? b.result?.challenge ?? '';
  };
  const add = async (d: ReturnType<typeof device>, name = 'Mac', password = PASSWORD) =>
    call('addPasskey', {
      passkey: { name, password, ...d.make(await challenge('startPasskey'), origin) },
    });
  return { ...o, origin, at: call, challenge, add };
}

describe('660: signing in with a passkey', () => {
  it.each(['ec', 'rsa'] as const)('adds one (%s), signs in with it, removes it', async (kind) => {
    const s = await atLocalhost();
    const d = device(kind);
    const added = await s.add(d);
    expect(added).toMatchObject({
      status: 200,
      body: { result: { name: 'Mac', lastUsedAt: null } },
    });
    expect((await s.add(d)).body.error?.code).toBe('CONFLICT');
    await s.at('logout');
    expect((await s.at('me')).status).toBe(401);
    const ok = await s.at(
      'passkeyLogin',
      d.answer(await s.challenge('startPasskeyLogin'), s.origin),
    );
    expect(ok.status).toBe(200);
    expect((await s.at('me')).status).toBe(200);
    const { id } = added.body.result as { id: string };
    expect((await s.at('removePasskey', { id })).status).toBe(200);
    expect((await s.at('removePasskey', { id })).status).toBe(404);
    expect((await s.at('passkeys')).body.result).toEqual([]);
    const gone = await s.at(
      'passkeyLogin',
      d.answer(await s.challenge('startPasskeyLogin'), s.origin),
    );
    expect(gone.status).toBe(401);
    // The password never stopped working.
    expect((await s.at('login', { email: 'sam@bloom.example', password: PASSWORD })).status).toBe(
      200,
    );
  });

  it('refuses every wrong answer', async () => {
    const s = await atLocalhost();
    const d = device();
    await s.add(d);
    const other = device();
    const go = async (
      change: (c: string) => unknown,
      from = 'startPasskeyLogin',
    ): Promise<number> => (await s.at('passkeyLogin', change(await s.challenge(from)))).status;
    const O = s.origin;
    expect(await go((c) => d.answer(c, 'http://localhost:1'))).toBe(401); // another program's page
    expect(await go((c) => d.answer(c, 'https://evil.example'))).toBe(401);
    expect(await go((c) => d.answer(c, O, { host: 'evil.example' }))).toBe(401);
    expect(await go((c) => d.answer(c, O, { type: 'webauthn.create' }))).toBe(401);
    expect(await go((c) => d.answer(c, O, { more: { crossOrigin: true } }))).toBe(401);
    expect(await go((c) => d.answer(c, O, { flags: 0x01 }))).toBe(401); // not unlocked
    expect(await go((c) => d.answer(c, O, { flags: 0x04 }))).toBe(401); // nobody there
    expect(await go(() => d.answer('AAAA', O))).toBe(401); // not SAM's question
    expect(await go((c) => d.answer(c, O), 'startPasskey')).toBe(401); // a question for something else
    expect(await go((c) => other.answer(c, O))).toBe(401); // not saved
    expect(await go((c) => ({ ...d.answer(c, O), signature: 'AAAA' }))).toBe(401);
    expect(await go((c) => ({ ...d.answer(c, O), clientData: 'AAAA' }))).toBe(401);
    expect(await go((c) => ({ ...d.answer(c, O), device: 'AAAA' }))).toBe(401);
    expect(await go(() => ({ id: 'x' }))).toBe(400);
    expect(await go((c) => d.answer(c, O, { count: 50 }))).toBe(200);
    expect(await go((c) => d.answer(c, O, { count: 50 }))).toBe(401); // maybe a copy
    // Each question works once, and only for five minutes.
    const c = await s.challenge('startPasskeyLogin');
    expect((await s.at('passkeyLogin', d.answer(c, O, { count: 60 }))).status).toBe(200);
    expect((await s.at('passkeyLogin', d.answer(c, O, { count: 61 }))).status).toBe(401);
    const late = await s.challenge('startPasskeyLogin');
    s.ctx.advance(6 * 60_000);
    expect((await s.at('passkeyLogin', d.answer(late, O, { count: 62 }))).status).toBe(401);
    // Opened by number instead of name, browsers would not allow it and neither does SAM.
    const byNumber = await s.call(
      'passkeyLogin',
      d.answer(await s.challenge('startPasskeyLogin'), s.base, { count: 70 }),
    );
    expect(byNumber.status).toBe(401);
  });

  it('adding one needs the password and a real answer', async () => {
    const s = await atLocalhost();
    const d = device();
    expect((await s.add(d, 'Mac', 'wrong password!')).status).toBe(403);
    const bad = async (o: Parameters<typeof d.make>[2], change = {}) =>
      (
        await s.at('addPasskey', {
          passkey: {
            name: 'Mac',
            password: PASSWORD,
            ...d.make(await s.challenge('startPasskey'), s.origin, o),
            ...change,
          },
        })
      ).status;
    expect(await bad({ flags: 0x41 })).toBe(401);
    expect(await bad({ flags: 0x05 })).toBe(401);
    expect(await bad({ host: 'evil.example' })).toBe(401);
    expect(await bad({ type: 'webauthn.get' })).toBe(401);
    expect(await bad({ id: Buffer.from('something else 1234!') })).toBe(401);
    expect(await bad({}, { publicKey: 'AAAA' })).toBe(400);
    const weak = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey;
    expect(await bad({}, { publicKey: text(weak.export({ format: 'der', type: 'spki' })) })).toBe(
      400,
    );
    for (let i = 0; i < 10; i++) await s.add(d, 'Mac', 'wrong password!');
    expect((await s.add(d)).body.error?.code).toBe('RATE_LIMITED');
    expect((await s.at('passkeys')).body.result).toEqual([]);
  }, 30_000);

  it('someone who may no longer sign in can’t use theirs', async () => {
    const s = await atLocalhost();
    const d = device();
    await s.add(d);
    s.ctx.db.prepare('UPDATE users SET disabled_at = ?').run('2026-01-01T00:00:00.000Z');
    const r = await s.at(
      'passkeyLogin',
      d.answer(await s.challenge('startPasskeyLogin'), s.origin),
    );
    expect(r.status).toBe(401);
  });
});

describe('655: connecting AI apps', () => {
  it('each person makes and stops their own; whoever manages the team sees all', async () => {
    const o = await owner({
      aiApp: { node: '/n', script: '/s' },
      workspace: { root: '/data' } as never,
    });
    const made = await o.ok<{
      key: string;
      connection: { id: string };
      setup: { claudeCode: string };
    }>('connectAiApp', { name: 'Claude' });
    expect(made.setup.claudeCode).toBe(
      `claude mcp add sam -e SAM_KEY=${made.key} -- '/n' '/s' '--workspace' '/data' '--client' 'Claude Code'`,
    );
    const list = await o.ok<object[]>('aiConnections');
    expect(list).toHaveLength(1);
    // The key is shown once and kept nowhere.
    expect(JSON.stringify(list)).not.toContain(made.key);
    expect(JSON.stringify(o.ctx.db.prepare('SELECT * FROM audit_log').all())).not.toContain(
      made.key,
    );
    const viewer = await teammate(o.ctx, o.base, 'viewer');
    expect(await viewer('stopAiConnection', { id: made.connection.id })).toBe(404);
    expect(await o.ok('stopAiConnection', { id: made.connection.id })).toHaveProperty('revokedAt');
    expect((await o.call('stopAiConnection', { id: 'none' })).status).toBe(404);
    const bare = await owner();
    expect(await bare.ok('connectAiApp', { name: 'x' })).toMatchObject({ setup: null });
  });
});

describe('652 and 657: the safety check', () => {
  const mac = (out: string) => () => Promise.resolve(out);

  it('says how the Mac’s disk is doing', async () => {
    const at = async (folder: string, out: string) =>
      (await diskEncryption(folder, mac(out))).state;
    expect(await at('/Users/sam/SAM', 'FileVault is On.')).toBe('on');
    expect(await at('/Users/sam/SAM', 'FileVault is Off.')).toBe('off');
    expect(await at('/Users/sam/SAM', 'FileVault is On.\nEncryption in progress: 12%')).toBe(
      'starting',
    );
    expect(await at('/Users/sam/SAM', 'what?')).toBe('unknown');
    expect(await at('/Volumes/My Disk /SAM', 'FileVault is On.')).toBe('external');
    // Asking the real Mac never fails, whatever it says.
    expect(typeof (await readFileVault())).toBe('string');
  });

  it('the app locks its keys when it opens, and says when it can’t', async () => {
    const start = (keyStore: () => { read: () => string | null; add: (k: string) => void }) =>
      startApp({
        workspace: tempDir('safety'),
        port: 0,
        model: null,
        tickMs: 3_600_000,
        keyStore,
        fileVault: mac('FileVault is Off.'),
      });
    const check = async (app: { url: string }) => {
      const call = (op: string, args: object, cookie = '') =>
        fetch(`${app.url}/api/${op}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-SAM-Request': '1', Cookie: cookie },
          body: JSON.stringify(args),
        });
      const setup = await call('setup', { email: 'a@b.example', name: 'A', password: PASSWORD });
      const cookie = setup.headers.get('set-cookie')?.split(';')[0] ?? '';
      return ((await (await call('safetyCheck', {}, cookie)).json()) as { result: unknown }).result;
    };
    let saved: string | null = null;
    const good = await start(() => ({
      read: () => saved,
      add: (k) => {
        saved = k;
      },
    }));
    expect(await check(good)).toMatchObject({ secrets: { encrypted: true, problem: null } });
    await good.stop();
    const refused = await start(() => ({
      read: () => {
        throw new Error('User interaction is not allowed');
      },
      add: () => undefined,
    }));
    const r = (await check(refused)) as { secrets: { encrypted: boolean; problem: string } };
    expect(r.secrets.encrypted).toBe(false);
    expect(r.secrets.problem).toBeTruthy();
    await refused.stop();
  });
});
