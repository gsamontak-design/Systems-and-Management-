import { createHash, generateKeyPairSync } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { signUpdate, type SamUpdate } from '@sam/core';
import { tempDir } from '../../core/test/helpers.js';
import type { Release, UpdateParts } from '../src/updates.js';

/** A pretend SAM.app in a scratch folder, a throwaway key, and macOS programs that only pretend. */
export const { privateKey, publicKey } = (() => {
  const k = generateKeyPairSync('ed25519');
  return {
    privateKey: k.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string,
    publicKey: k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  };
})();
export const ADDRESS = 'https://updates.example/sam/SAM-arm64.json';
export const ZIP = Buffer.from('pretend zip '.repeat(1000));

export const release = (change: Partial<Release> = {}): Release => ({
  version: '2026.12.1',
  build: '202612010900',
  arch: 'arm64',
  address: '',
  publicKey,
  news: ['The first one'],
  support: '',
  ...change,
});

export const describeUpdate = (change: Partial<SamUpdate> = {}, key = privateKey) =>
  signUpdate(
    {
      version: '2026.12.24',
      build: '202612241530',
      arch: 'arm64',
      minMacOS: '13.0',
      file: 'SAM-2026.12.24-arm64.zip',
      bytes: ZIP.length,
      unpackedBytes: 50_000,
      sha256: createHash('sha256').update(ZIP).digest('hex'),
      news: ['A calmer inbox', 'Faster search'],
      ...change,
    },
    key,
  );

export function pretendApp(change: Partial<Release> = {}) {
  const home = tempDir('Applications');
  const app = join(home, 'SAM.app');
  mkdirSync(join(app, 'Contents'), { recursive: true });
  writeFileSync(join(app, 'Contents', 'which'), 'old');
  const folder = join(home, '.SAM update');
  const did = {
    ran: [] as string[],
    asked: [] as string[],
    helper: null as { script: string; args: string[] } | null,
    quits: 0,
  };
  const world = {
    /** What the internet answers, by address. */
    web: new Map<string, () => Response>(),
    free: 10_000_000_000,
    badCode: false,
    bundle: {
      CFBundleIdentifier: 'app.sam.desktop',
      CFBundleVersion: '202612241530',
      CFBundleShortVersionString: '2026.12.24',
    },
  };
  const parts: UpdateParts = {
    app: { path: app, release: release(change) },
    run: (program, args) => {
      did.ran.push(program.split('/').at(-1) ?? '');
      if (program.endsWith('sw_vers')) return Promise.resolve('15.6.1\n');
      if (program.endsWith('ditto')) {
        const to = args.at(-1) ?? '';
        cpSync(app, join(to, 'SAM.app'), { recursive: true });
        writeFileSync(join(to, 'SAM.app', 'Contents', 'which'), 'new');
      }
      if (program.endsWith('codesign') && world.badCode) return Promise.reject(new Error('bad'));
      return Promise.resolve(program.endsWith('plutil') ? JSON.stringify(world.bundle) : '');
    },
    startHelper: (script, args) => {
      did.helper = { script, args };
    },
    pids: [],
    quit: () => {
      did.quits += 1;
    },
    freeBytes: () => Promise.resolve(world.free),
    lookup: () => Promise.resolve(['93.184.216.34']),
    fetch: (url, init) => {
      const address = url instanceof Request ? url.url : url.toString();
      did.asked.push(
        `${init?.method ?? 'GET'} ${address} ${JSON.stringify(init?.headers ?? null)}`,
      );
      const answer = world.web.get(address);
      return answer === undefined
        ? Promise.reject(new Error('offline'))
        : Promise.resolve(answer());
    },
  };
  const which = () =>
    existsSync(app) ? readFileSync(join(app, 'Contents', 'which'), 'utf8') : 'gone';
  return { app, folder, parts, did, world, which };
}
