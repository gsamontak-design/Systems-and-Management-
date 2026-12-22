import { mkdirSync, chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCtx, fileKeyStore, getRelayConnection } from '@sam/core';
import { onlineFeatures, relayProgram } from '../src/relayCheck.js';
import { tempDir } from '../../core/test/helpers.js';
import { appWithRelay } from './batch5Relay.kit.js';

const kits: Awaited<ReturnType<typeof appWithRelay>>[] = [];
afterEach(async () => {
  await Promise.all(kits.splice(0).map((k) => k.app.stop()));
});

describe('which online features wait for the relay’s update', () => {
  it('the relay in this repo knows them all, and is asked without a key', async () => {
    const k = await appWithRelay();
    kits.push(k);
    k.seen.length = 0;
    const r = await k.call<{ features: { name: string; ready: boolean }[] }>('onlineFeatures');
    expect(r.features.length).toBeGreaterThan(15);
    expect(r.features.filter((f) => !f.ready)).toEqual([]);
    expect(k.seen.every((s) => s.method === 'GET' && s.body === '')).toBe(true);
  });

  it('names what an older relay does not know', async () => {
    const k = await appWithRelay({ old: true });
    kits.push(k);
    const r = await onlineFeatures(k.ctx, k.net);
    expect(r.features.filter((f) => !f.ready).map((f) => f.name)).toEqual([
      'SAM on your phone and online AI apps',
    ]);
    const c = getRelayConnection(k.ctx);
    expect(c).not.toBeNull();
    const broken = ((_u: string) =>
      Promise.resolve(new Response('', { status: 500 }))) as unknown as typeof fetch;
    await expect(onlineFeatures(k.ctx, broken)).rejects.toThrow('answered 500');
    const away = (() => Promise.reject(new Error('x'))) as typeof fetch;
    await expect(onlineFeatures(k.ctx, away)).rejects.toThrow('can’t be reached');
  });

  it('without a relay there is nothing to check', async () => {
    const k = await appWithRelay();
    kits.push(k);
    k.ctx.db.prepare("DELETE FROM workspace_meta WHERE key = 'relay_connection'").run();
    expect(await onlineFeatures(createCtx(k.ctx.db), k.net)).toEqual({
      connected: false,
      features: [],
    });
  });

  it('hands over the relay’s program only when it is there', async () => {
    const file = join(tempDir(), 'sam-relay.js');
    await expect(relayProgram({ relayFile: file })).rejects.toThrow('not in this copy');
    await expect(relayProgram({})).rejects.toThrow('not in this copy');
    writeFileSync(file, 'export default {}');
    expect((await relayProgram({ relayFile: file })).toString()).toBe('export default {}');
  });
});

describe('the key file of a server', () => {
  it('is made once, for SAM alone, and refused when others can read it', () => {
    const dir = join(tempDir(), 'keys');
    mkdirSync(dir);
    const store = fileKeyStore(join(dir, 'connection.key'));
    expect(store.read()).toBeNull();
    store.add('a'.repeat(64));
    expect(store.read()).toBe('a'.repeat(64));
    expect(() => {
      store.add('b');
    }).toThrow('EEXIST');
    chmodSync(join(dir, 'connection.key'), 0o644);
    expect(() => store.read()).toThrow('chmod 600');
  });
});
