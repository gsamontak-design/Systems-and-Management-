import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  attachFile,
  createContact,
  createFileLink,
  initWorkspace,
  publishFileLinks,
  relaySetupRequest,
  saveRelayConnection,
  saveSettings,
  turnOffFileLink,
} from '@sam/core';
import type { SqlLike, SqlValue } from '../src/store.js';
import worker, { RelaySite, type Env } from '../src/worker.js';
import { makeCtx, tempDir } from '../../core/test/helpers.js';

const ADMIN = 'admin-token-that-is-long-enough-1234567890';
const RELAY = 'https://relay.example';

function memorySql(): SqlLike {
  const db = new Database(':memory:');
  return {
    exec: (query: string, ...bindings: SqlValue[]) => {
      const st = db.prepare(query);
      const args = (bindings as unknown[]).map((b) =>
        b instanceof ArrayBuffer ? Buffer.from(b) : b,
      );
      if (!st.reader) {
        st.run(...args);
        return { toArray: () => [] };
      }
      const rows = (st.all(...args) as Record<string, unknown>[]).map((r) =>
        Object.fromEntries(
          Object.entries(r).map(([k, v]) => [k, Buffer.isBuffer(v) ? new Uint8Array(v).buffer : v]),
        ),
      );
      return { toArray: () => rows as Record<string, SqlValue>[] };
    },
  };
}

// Links last 30 days from the made-up clock, so the relay's clock stands still beside it.
beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-03T00:00:00Z') }));
afterEach(() => vi.useRealTimers());

it('hands a texted picture to the phone company, and nothing that is not a picture', async () => {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
  const site = new RelaySite({ storage: { sql: memorySql() } });
  const env: Env = {
    ADMIN_TOKEN: ADMIN,
    SITES: { idFromName: (n) => n, get: () => ({ fetch: (r) => site.fetch(r) }) },
  };
  const call = (path: string, init?: RequestInit) =>
    worker.fetch(new Request(`${RELAY}${path}`, init), env);
  const made = await call('/v1/sites', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN}` },
    body: JSON.stringify(relaySetupRequest(ctx)),
  });
  const { siteId, pullKey } = (await made.json()) as { siteId: string; pullKey: string };
  saveRelayConnection(ctx, { url: RELAY, siteId, pullKey });
  const fetchImpl = ((url: string, init?: RequestInit) =>
    worker.fetch(new Request(url, init), env)) as typeof fetch;
  const ws = initWorkspace(tempDir('relay-pictures'), { name: 'Bloom' });
  const ann = createContact(ctx, { firstName: 'Ann', phone: '+447700900100' });
  const png = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(40)]);
  const add = (name: string, data: Buffer) =>
    createFileLink(
      ctx,
      attachFile(ctx, ws, {
        recordType: 'contact',
        recordId: ann.id,
        name,
        data: data.toString('base64'),
      }).id,
    );
  const picture = add('rose.png', png);
  const page = add('page.html', Buffer.from('<script>alert(1)</script>'));
  await publishFileLinks(ctx, ws, fetchImpl);
  const token = (link: { url: string | null }) => link.url?.split('/').at(-1) ?? '';
  const got = await call(`/s/${siteId}/m/${token(picture)}`);
  expect(got.status).toBe(200);
  expect(got.headers.get('content-type')).toBe('image/png');
  expect(got.headers.get('x-content-type-options')).toBe('nosniff');
  expect(Buffer.from(await got.arrayBuffer()).equals(png)).toBe(true);
  expect((await call(`/s/${siteId}/m/${token(page)}`)).status).toBe(404);
  expect((await call(`/s/${siteId}/m/${'x'.repeat(43)}`)).status).toBe(404);
  expect((await call(`/s/${siteId}/m/${token(picture)}`, { method: 'POST' })).status).toBe(405);
  turnOffFileLink(ctx, picture.id);
  await publishFileLinks(ctx, ws, fetchImpl);
  expect((await call(`/s/${siteId}/m/${token(picture)}`)).status).toBe(404);
});
