import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createContact,
  getContact,
  getSubscription,
  listAddonKeys,
  setUserDisabled,
} from '@sam/core';
import { expect, it } from 'vitest';
import { tempDir } from '../../core/test/helpers.js';
import { startApp } from '../src/app.js';
import { owner, teammate } from './kit.js';

const ADDON = `chrome-extension://${'abcdefghijklmnop'.repeat(2)}`;
const OTHER = `chrome-extension://${'ponmlkjihgfedcba'.repeat(2)}`;

/** As the browser sends it; fetch won't let a test choose Host or Origin. */
function post(
  base: string,
  key: string,
  body: unknown,
  headers: Record<string, string> = {},
  method = 'POST',
): Promise<{ status: number; headers: Record<string, unknown>; body: Record<string, unknown> }> {
  return new Promise((done, fail) => {
    const req = request(
      `${base}/add-on/person`,
      { method, headers: { origin: ADDON, authorization: `Bearer ${key}`, ...headers } },
      (res) => {
        let text = '';
        res.on('data', (d: Buffer) => (text += d.toString()));
        res.on('end', () => {
          done({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: JSON.parse(text) as Record<string, unknown>,
          });
        });
      },
    );
    req.on('error', fail);
    req.end(method === 'POST' ? JSON.stringify(body) : undefined);
  });
}

it('saves a person once, fills in what is missing, and signs nobody up', async () => {
  const { ctx, ok, base } = await owner();
  const { key } = await ok<{ key: string }>('makeAddonKey', { name: 'Chrome' });
  const ann = { firstName: 'Ann', lastName: '', email: 'ann@page.example', company: 'Page Ltd' };
  const first = await post(base, key, { ...ann, note: 'Found on https://page.example/team' });
  expect(first).toMatchObject({ status: 201, body: { known: false } });
  const id = String(first.body.id);
  expect(getContact(ctx, id)).toMatchObject({ firstName: 'Ann', source: 'browser add-on' });
  expect(getSubscription(ctx, id, 'email')).toBeNull();
  const again = await post(base, key, { ...ann, firstName: 'Anna', lastName: 'Lee', phone: '' });
  expect(again).toMatchObject({ status: 200, body: { id, known: true } });
  expect(getContact(ctx, id)).toMatchObject({ firstName: 'Ann', lastName: 'Lee' });
  expect(ctx.db.prepare('SELECT count(*) FROM companies').pluck().get()).toBe(1);
  expect(ctx.db.prepare('SELECT body FROM notes WHERE contact_id = ?').pluck().all(id)).toEqual([
    'Found on https://page.example/team',
  ]);
  expect((await post(base, key, { note: 'nobody' })).status).toBe(400);
  expect((await post(base, key, { ...ann, ownerId: 'x' })).status).toBe(400);
  expect((await post(base, key, {}, {}, 'GET')).status).toBe(405);
});

it('lets in only the add-on it was paired with, on this computer', async () => {
  const { ctx, ok, base } = await owner();
  const { key } = await ok<{ key: string }>('makeAddonKey', { name: 'Chrome' });
  const bo = { email: 'bo@page.example' };
  const refused = async (headers: Record<string, string>, k = key) => {
    const r = await post(base, k, bo, headers);
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
    return r.status;
  };
  // Another website, a page SAM serves, a made-up name for this computer, no origin at all.
  expect(await refused({ origin: 'https://evil.example' })).toBe(403);
  expect(await refused({ origin: base })).toBe(403);
  expect(await refused({ origin: 'null' })).toBe(403);
  expect(await refused({ origin: `${ADDON}.evil.example` })).toBe(403);
  expect(await refused({ host: 'evil.example' })).toBe(403);
  expect(await refused({}, 'wrong')).toBe(401);
  // A website asks the browser first; there is no yes to be had.
  const asks = await post(base, key, null, { origin: 'https://evil.example' }, 'OPTIONS');
  expect(asks.status).toBe(405);
  expect(asks.headers['access-control-allow-origin']).toBeUndefined();
  expect((await post(base, key, bo)).status).toBe(201);
  expect(await refused({ origin: OTHER })).toBe(401);
  // It opens nothing else.
  const v1 = await fetch(`${base}/v1/contacts`, { headers: { authorization: `Bearer ${key}` } });
  expect(v1.status).toBe(401);
  // Only a mark of the key is kept.
  expect(JSON.stringify(ctx.db.prepare('SELECT * FROM addon_keys').all())).not.toContain(key);
  const [saved] = await ok<{ id: string }[]>('addonKeys');
  await ok('stopAddonKey', { id: saved?.id });
  expect(await refused({})).toBe(401);
});

it('does no more than its person may', async () => {
  const { ctx, ok, base } = await owner();
  const staff = await teammate(ctx, base, 'staff');
  expect(await staff('makeAddonKey', { name: 'Edge' })).toBe(200);
  const viewer = await teammate(ctx, base, 'viewer');
  expect(await viewer('makeAddonKey', { name: 'Edge' })).toBe(403);
  const me = await ok<{ user: Parameters<typeof listAddonKeys>[1] }>('me');
  const [theirs] = listAddonKeys(ctx, me.user);
  expect(theirs).toMatchObject({ name: 'Edge', lastUsedAt: null });
  // Not the owner's: staff can't see or stop it.
  await ok('makeAddonKey', { name: 'Mine' });
  const mine = listAddonKeys(ctx, me.user).find((k) => k.name === 'Mine');
  expect(await staff('stopAddonKey', { id: mine?.id })).toBe(404);
  // Someone who sees only their own people, and may not see this one.
  const { key } = await ok<{ key: string }>('makeAddonKey', { name: 'x' });
  ctx.db.prepare('UPDATE addon_keys SET user_id = ? WHERE name = ?').run(theirs?.userId, 'x');
  const hidden = createContact(ctx, { email: 'hidden@page.example' });
  ctx.db.prepare('UPDATE users SET sees = ? WHERE id = ?').run('own', theirs?.userId);
  const clash = await post(base, key, { email: 'hidden@page.example', lastName: 'New' });
  expect(clash.status).toBe(409);
  expect(getContact(ctx, hidden.id).lastName).toBeNull();
  expect((await post(base, key, { email: 'new@page.example', note: 'hi' })).status).toBe(201);
  setUserDisabled(ctx, theirs?.userId ?? '', true);
  expect((await post(base, key, { email: 'late@page.example' })).status).toBe(401);
});

it('gives the add-on as a zip, and the practice copy forgets the keys', async () => {
  const dir = tempDir('addon');
  const app = await startApp({
    workspace: join(dir, 'ws'),
    port: 0,
    model: 'x',
    tickMs: 3_600_000,
    webDir: fileURLToPath(new URL('../../web/public', import.meta.url)),
  });
  try {
    let cookie = '';
    const call = async (path: string, args: unknown) => {
      const res = await fetch(`${app.url}${path}`, {
        method: 'POST',
        headers: { 'x-sam-request': '1', cookie },
        body: JSON.stringify(args),
      });
      cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      return res;
    };
    await call('/api/setup', {
      email: 'o@example.com',
      name: 'O',
      password: 'correct horse battery',
    });
    const bytes = Buffer.from(await (await call('/api/addonFiles', {})).arrayBuffer());
    mkdirSync(join(dir, 'out'));
    writeFileSync(join(dir, 'a.zip'), bytes);
    execFileSync('unzip', ['-q', join(dir, 'a.zip'), '-d', join(dir, 'out')]);
    const listed = execFileSync('ls', [join(dir, 'out/save-to-sam')])
      .toString()
      .split('\n');
    expect(listed).toEqual(
      expect.arrayContaining(['manifest.json', 'popup.html', 'popup.js', 'read.js']),
    );
    await call('/api/makeAddonKey', { name: 'Chrome' });
    await call('/api/startPractice', {});
    const copy = (await (await call('/practice/api/addonKeys', {})).json()) as { result: unknown };
    expect(copy.result).toEqual([]);
    expect((await call('/practice/api/makeAddonKey', { name: 'x' })).status).toBe(409);
  } finally {
    await app.stop();
  }
});

it('adds and removes starter packs, for people who may change settings', async () => {
  const { ctx, ok, base } = await owner();
  const packs = await ok<{ id: string; items: unknown[] }[]>('starterPacks');
  const n = packs.find((p) => p.id === 'studio')?.items.length;
  expect(await ok('addStarterPack', { id: 'studio' })).toEqual({ added: n });
  const staff = await teammate(ctx, base, 'staff');
  for (const op of ['starterPacks', 'addStarterPack', 'removeStarterPack'])
    expect(await staff(op, { id: 'studio' })).toBe(403);
  // The pack's pipeline is the only one here, so it stays.
  expect(await ok('removeStarterPack', { id: 'studio' })).toMatchObject({ removed: (n ?? 0) - 1 });
});
