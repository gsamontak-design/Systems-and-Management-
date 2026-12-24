import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DATABASE_FILE,
  initWorkspace,
  listBackups,
  migrateUp,
  migrations,
  openDatabase,
  openWorkspaceDatabase,
  readUpdate,
  whyNotThisUpdate,
} from '@sam/core';
import { makeCtx, tempDir } from '../../core/test/helpers.js';
import { startApp } from '../src/app.js';
import { createBackground } from '../src/connections.js';
import { UPDATE_HELPER } from '../src/updateHelper.js';
import {
  createUpdates,
  macUpdateParts,
  placeOf,
  readRelease,
  sayStarted,
  type Release,
} from '../src/updates.js';
import {
  ADDRESS,
  describeUpdate,
  pretendApp,
  privateKey,
  publicKey,
  ZIP,
} from './batch8Updates.kit.js';
import { owner, teammate } from './kit.js';

const ZIP_ADDRESS = 'https://updates.example/sam/SAM-2026.12.24-arm64.zip';

function setup(change: Partial<Release> = {}) {
  const ctx = makeCtx();
  const workspace = initWorkspace(tempDir('data'), { name: 'SAM' });
  const pretend = pretendApp(change);
  return { ...pretend, ctx, workspace, updates: createUpdates(ctx, workspace, pretend.parts) };
}
const online = () => {
  const s = setup({ address: ADDRESS });
  s.world.web.set(ADDRESS, () => new Response(describeUpdate()));
  s.world.web.set(ZIP_ADDRESS, () => new Response(ZIP));
  return s;
};
type Setup = ReturnType<typeof setup>;
const give = async ({ updates }: Setup, text = describeUpdate(), zip = ZIP) => {
  await updates.startFile(text);
  const half = Math.floor(zip.length / 2);
  await updates.addPart(0, zip.subarray(0, half));
  return updates.addPart(half, zip.subarray(half));
};

describe('675: the signed description', () => {
  const here = { build: '202612010900', arch: 'arm64', macOS: '15.6.1' };
  it('is believed only with the maker’s signature on exactly this text', () => {
    const text = describeUpdate();
    expect(readUpdate(text, publicKey).version).toBe('2026.12.24');
    const wrong = [
      text.replace('calmer', 'louder'),
      text.replace('"signature": "', '"signature": "AAAA'),
      'not a description',
      '{}',
    ];
    for (const t of wrong) expect(() => readUpdate(t, publicKey)).toThrow(/SAM’s maker/);
    expect(() => readUpdate(text, '')).toThrow(/SAM’s maker/);
    // Never a file at another address.
    expect(() => describeUpdate({ file: '../else.zip' })).toThrow();
  });

  it('must be newer, for this kind of Mac, and for this macOS', () => {
    const why = (change: Parameters<typeof describeUpdate>[0], at = here) =>
      whyNotThisUpdate(readUpdate(describeUpdate(change), publicKey), at);
    expect(why({})).toBeNull();
    expect(why({ build: here.build })).toMatch(/not newer/);
    expect(why({ build: '202611302359' })).toMatch(/not newer/);
    expect(why({ arch: 'x86_64' })).toMatch(/Intel chip. This Mac has an Apple chip/);
    expect(why({}, { ...here, arch: 'x86_64' })).toMatch(/This Mac has an Intel chip/);
    expect(why({ minMacOS: '16' })).toMatch(/needs macOS 16 or newer. This Mac has 15.6.1/);
    expect(why({ minMacOS: '15.6.1' })).toBeNull();
  });
});

describe('675: looking for a new version', () => {
  it('never looks without an address, also not in the background', async () => {
    const s = setup();
    const bg = createBackground(s.ctx, { model: null, workspace: s.workspace, updates: s.updates });
    await bg.runJob('updates');
    await expect(s.updates.look()).rejects.toThrow(/no place for updates yet/);
    expect(s.did.asked).toEqual([]);
    expect(await s.updates.status()).toMatchObject({
      version: '2026.12.1',
      looks: false,
      checks: true,
      place: 'ok',
      found: null,
      lastLookAt: null,
    });
  });

  it('looks once a day, says nothing about anybody, and downloads only when that is on', async () => {
    const s = online();
    const bg = createBackground(s.ctx, { model: null, workspace: s.workspace, updates: s.updates });
    await bg.runJob('updates');
    await bg.runJob('updates');
    expect(s.did.asked).toEqual([`GET ${ADDRESS} null`]);
    expect((await s.updates.status()).found).toMatchObject({
      version: '2026.12.24',
      news: ['A calmer inbox', 'Faster search'],
      downloaded: false,
      later: false,
    });
    expect((await s.updates.later()).found?.later).toBe(true);

    await s.updates.setAuto(true);
    s.ctx.advance(86_400_000);
    await s.updates.daily();
    expect(s.did.asked).toHaveLength(3);
    expect((await s.updates.status()).found?.downloaded).toBe(true);
    // It is here; nothing is installed without a click.
    expect(s.did.helper).toBeNull();
    s.ctx.advance(86_400_000);
    await s.updates.daily();
    expect(s.did.asked).toHaveLength(4);
    await s.updates.download();
    expect(s.did.asked).toHaveLength(4);
  });

  it('follows a redirect, but only to https', async () => {
    const s = online();
    const to = (where: string) => () =>
      new Response(null, { status: 302, headers: { location: where } });
    s.world.web.set(ADDRESS, to('/other.json'));
    s.world.web.set('https://updates.example/other.json', () => new Response(describeUpdate()));
    expect((await s.updates.look()).found?.version).toBe('2026.12.24');
    s.world.web.set(ADDRESS, to('http://updates.example/other.json'));
    await expect(s.updates.look()).rejects.toThrow(/not a safe one/);
    s.world.web.set(ADDRESS, to(ADDRESS));
    await expect(s.updates.look()).rejects.toThrow(/elsewhere/);
  });

  it('says plainly what is wrong, and offers nothing', async () => {
    const s = online();
    const answers: [() => Response, RegExp][] = [
      [() => new Response('no', { status: 500 }), /error \(500\)/],
      [() => new Response('x'.repeat(100_001)), /too big/],
      [() => new Response(describeUpdate().replace('calmer', 'louder')), /SAM’s maker/],
      [
        () => {
          throw new Error('ECONNRESET');
        },
        /could not reach/,
      ],
    ];
    for (const [answer, says] of answers) {
      s.world.web.set(ADDRESS, answer);
      await expect(s.updates.look()).rejects.toThrow(says);
      expect((await s.updates.status()).problem).toMatch(says);
    }
    s.world.web.set(ADDRESS, () => new Response(describeUpdate({ arch: 'x86_64' })));
    const other = await s.updates.look();
    expect(other.found).toBeNull();
    expect(other.problem).toMatch(/Intel/);
    // The same version again is no news and no problem.
    s.world.web.set(ADDRESS, () => new Response(describeUpdate({ build: '202612010900' })));
    expect(await s.updates.look()).toMatchObject({ found: null, problem: null });
    await expect(s.updates.download()).rejects.toThrow(/no new version/);
  });

  it('throws away a download that is not the one described', async () => {
    const s = online();
    await s.updates.look();
    for (const body of [Buffer.concat([ZIP, ZIP]), ZIP.subarray(5), Buffer.alloc(ZIP.length)]) {
      s.world.web.set(ZIP_ADDRESS, () => new Response(body));
      await expect(s.updates.download()).rejects.toThrow(/not the one its description/);
    }
    s.world.web.delete(ZIP_ADDRESS);
    await expect(s.updates.download()).rejects.toThrow(/could not reach/);
    expect(readdirSync(s.folder)).toEqual([]);
  });
});

describe('675: a file someone was given', () => {
  it('is checked the same way, without any address', async () => {
    const s = setup();
    expect(await give(s)).toEqual({ done: true });
    expect((await s.updates.status()).found).toMatchObject({
      version: '2026.12.24',
      downloaded: true,
    });
    expect(s.did.asked).toEqual([]);
  });

  it('is refused when it is not real, not newer or not the right zip', async () => {
    const s = setup();
    await expect(s.updates.addPart(0, ZIP)).rejects.toThrow(/Choose the two files/);
    await expect(give(s, describeUpdate({ build: '202612010900' }))).rejects.toThrow(/not newer/);
    await expect(give(s, 'x')).rejects.toThrow(/SAM’s maker/);
    await expect(give(s, describeUpdate(), Buffer.alloc(ZIP.length))).rejects.toThrow(/damaged/);
    await expect(give(s, describeUpdate(), Buffer.concat([ZIP, ZIP, ZIP]))).rejects.toThrow(
      /not the one/,
    );
    await s.updates.startFile(describeUpdate());
    await expect(s.updates.addPart(7, ZIP)).rejects.toThrow(/not the one/);
    s.world.free = 1000;
    await expect(give(s)).rejects.toThrow(/Free up 101 MB/);
    expect((await s.updates.status()).found).toBeNull();
    const none = setup({ publicKey: '' });
    await expect(give(none)).rejects.toThrow(/without the key/);
    expect((await none.updates.status()).checks).toBe(false);
  });
});

describe('675: installing', () => {
  it('backs up, checks the new app, and only then hands over to the helper', async () => {
    const s = setup();
    await expect(s.updates.install()).rejects.toThrow(/no new version ready/);
    await give(s);
    expect(await s.updates.install()).toEqual({ version: '2026.12.24' });
    expect(listBackups(s.workspace)).toHaveLength(1);
    expect(s.did.ran.slice(-3)).toEqual(['ditto', 'codesign', 'plutil']);
    expect(s.did.helper?.args).toEqual([
      s.app,
      s.folder,
      '202612241530',
      '/usr/bin/open',
      '60',
      '180',
    ]);
    expect(readFileSync(s.did.helper?.script ?? '', 'utf8')).toBe(UPDATE_HELPER);
    // SAM itself has not touched the app.
    expect(s.which()).toBe('old');
    await expect.poll(() => s.did.quits, { timeout: 10_000 }).toBe(1);
  });

  it('does not install a damaged or different app, or on a full disk', async () => {
    const s = setup();
    const refused = /damaged or is not what it says/;
    await give(s);
    s.world.free = 1;
    await expect(s.updates.install()).rejects.toThrow(/Free up/);
    s.world.free = 10_000_000_000;
    s.world.badCode = true;
    await expect(s.updates.install()).rejects.toThrow(refused);
    s.world.badCode = false;
    for (const wrong of [{ CFBundleIdentifier: 'com.else' }, { CFBundleVersion: '202612241531' }]) {
      s.ctx.advance(1000);
      await give(s);
      const right = s.world.bundle;
      s.world.bundle = { ...right, ...wrong };
      await expect(s.updates.install()).rejects.toThrow(refused);
      s.world.bundle = right;
    }
    s.ctx.advance(1000);
    await give(s);
    writeFileSync(join(s.folder, 'update.zip'), Buffer.alloc(ZIP.length));
    await expect(s.updates.install()).rejects.toThrow(refused);
    expect(s.did.helper).toBeNull();
    expect(existsSync(join(s.folder, 'new'))).toBe(false);
  });

  it('one thing at a time', async () => {
    const s = online();
    const first = s.updates.look();
    await expect(s.updates.download()).rejects.toThrow(/still busy/);
    await first;
  });
});

describe('668 and 675: where SAM is', () => {
  it('knows the disk image, a hidden folder and a folder it may not change', async () => {
    const s = setup();
    const at = (path: string) => placeOf(s.parts.app === null ? null : { ...s.parts.app, path });
    expect(await at('/private/var/folders/x/AppTranslocation/1-2/d/SAM.app')).toBe('moved');
    expect(await placeOf(null)).toBe('source');
    chmodSync(join(s.app, '..'), 0o555);
    try {
      expect(await s.updates.place()).toBe('locked');
      await expect(give(s)).rejects.toThrow(/administrator account/);
    } finally {
      chmodSync(join(s.app, '..'), 0o755);
    }
  });
  // The start of a Mac's own disk can only be read, just like a disk image.
  it.runIf(process.platform === 'darwin')('tells a disk that can only be read', async () => {
    const s = setup();
    if (s.parts.app !== null)
      expect(await placeOf({ ...s.parts.app, path: '/SAM.app' })).toBe('image');
  });

  it('reads what packaging wrote, and says it has started', async () => {
    const s = setup();
    const resources = join(s.app, 'Contents', 'Resources');
    mkdirSync(join(resources, 'app'), { recursive: true });
    expect((await macUpdateParts(resources)).app).toBeNull();
    writeFileSync(join(resources, 'app', 'release.json'), JSON.stringify(s.parts.app?.release));
    const { app, run } = await macUpdateParts(resources);
    expect(app).toEqual(s.parts.app);
    expect(await run('/bin/echo', ['hi'])).toBe('hi\n');
    await expect(run('/usr/bin/false', [])).rejects.toThrow(/did not work/);
    // Nothing is being installed: no folder is made.
    await sayStarted(app);
    await sayStarted(null);
    expect(existsSync(s.folder)).toBe(false);
    mkdirSync(s.folder);
    await sayStarted(app);
    expect(readFileSync(join(s.folder, 'answered'), 'utf8')).toBe('202612010900');
    expect(await readRelease('/nowhere')).toBeNull();
  });
});

describe('675: the helper that swaps the app', () => {
  /** Runs the real helper in a scratch folder; `opener` stands in for macOS's open. */
  function swap(opener: string, seconds: [string, string], pids: number[] = []) {
    const s = pretendApp();
    mkdirSync(join(s.folder, 'new', 'SAM.app', 'Contents'), { recursive: true });
    writeFileSync(join(s.folder, 'new', 'SAM.app', 'Contents', 'which'), 'new');
    const script = join(s.folder, 'swap.sh');
    writeFileSync(script, UPDATE_HELPER);
    const open = join(s.folder, 'open.sh');
    writeFileSync(open, `#!/bin/bash\nprintf x >>"${s.folder}/opened"\n${opener}\n`, {
      mode: 0o700,
    });
    let failed = false;
    try {
      execFileSync('/bin/bash', [
        script,
        s.app,
        s.folder,
        '42',
        open,
        ...seconds,
        ...pids.map(String),
      ]);
    } catch {
      failed = true;
    }
    const read = (f: string) =>
      existsSync(join(s.folder, f)) ? readFileSync(join(s.folder, f), 'utf8') : '';
    return { ...s, failed, result: read('result'), opened: read('opened').length };
  }
  const answers = 'printf 42 >"$(dirname "$0")/answered"';

  it('keeps the new app once it has answered', () => {
    const r = swap(answers, ['5', '20']);
    expect(r).toMatchObject({ failed: false, result: 'installed', opened: 1 });
    expect(r.which()).toBe('new');
    expect(existsSync(join(r.folder, 'old.app'))).toBe(false);
  });

  it('puts the old one back when the new one does not answer', () => {
    const r = swap('true', ['5', '1']);
    expect(r).toMatchObject({ failed: true, result: 'put-back', opened: 2 });
    expect(r.which()).toBe('old');
    expect(existsSync(join(r.folder, 'new'))).toBe(false);
  }, 30_000);

  it('changes nothing while SAM is still open', () => {
    const r = swap(answers, ['1', '1'], [process.pid]);
    expect(r).toMatchObject({ failed: true, result: 'still-open', opened: 0 });
    expect(r.which()).toBe('old');
  });

  it('leaves the old one when the new one cannot be put in place', () => {
    const s = pretendApp();
    mkdirSync(s.folder);
    writeFileSync(join(s.folder, 'swap.sh'), UPDATE_HELPER);
    expect(() =>
      execFileSync(
        '/bin/bash',
        [join(s.folder, 'swap.sh'), s.app, s.folder, '42', '/usr/bin/true', '1', '1'],
        { stdio: 'ignore' },
      ),
    ).toThrow();
    expect(s.which()).toBe('old');
    expect(readFileSync(join(s.folder, 'result'), 'utf8')).toBe('not-moved');
  });

  it.runIf(process.platform === 'darwin')(
    'stops a new app that hangs before putting the old one back',
    async () => {
      const s = pretendApp();
      const program = join(s.folder, 'new', 'SAM.app', 'Contents', 'SAM');
      mkdirSync(join(program, '..'), { recursive: true });
      // Only goes by this name while it waits: starting a copied program makes macOS warn that
      // "SAM" is damaged.
      writeFileSync(program, '');
      writeFileSync(join(s.folder, 'swap.sh'), UPDATE_HELPER);
      writeFileSync(
        join(s.folder, 'open.sh'),
        `#!/bin/bash\n[ -e "$1/Contents/SAM" ] && { (exec -a "$1/Contents/SAM" /bin/sleep 300) >/dev/null 2>&1 & echo $! >"${s.folder}/pid"; }\n`,
        { mode: 0o700 },
      );
      const helper = spawn(
        '/bin/bash',
        [join(s.folder, 'swap.sh'), s.app, s.folder, '42', join(s.folder, 'open.sh'), '1', '1'],
        { stdio: 'ignore' },
      );
      await new Promise((r) => helper.once('exit', r));
      expect(s.which()).toBe('old');
      const pid = Number(readFileSync(join(s.folder, 'pid'), 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow();
    },
    60_000,
  );
});

describe('675: the operations', () => {
  it('are the owner’s, and do the whole way from file to installing', async () => {
    const s = setup();
    const { ctx, ok, call, base } = await owner({ updates: s.updates, workspace: s.workspace });
    expect(await ok('updates')).toMatchObject({ version: '2026.12.1', found: null });
    expect(await ok('startUpdateFile', { description: describeUpdate() })).toEqual({
      bytes: ZIP.length,
    });
    expect(await ok('addUpdatePart', { at: 0, data: ZIP.toString('base64') })).toEqual({
      done: true,
    });
    expect(await ok('updateLater')).toMatchObject({ found: { later: true } });
    expect(await ok('setAutoUpdate', { on: true })).toMatchObject({ auto: true });
    expect(await ok('downloadUpdate')).toMatchObject({ found: { downloaded: true } });
    expect((await call('lookForUpdate')).status).toBe(409);
    expect(await ok('installUpdate')).toEqual({ version: '2026.12.24' });
    for (const role of ['admin', 'staff'] as const) {
      const as = await teammate(ctx, base, role);
      expect(await as('updates')).toBe(403);
      expect(await as('installUpdate')).toBe(403);
    }
    const bare = await owner();
    expect((await bare.call('updates')).status).toBe(409);
  });

  it('needsSetup says so when SAM still runs from the disk image', async () => {
    const s = setup();
    const { call } = await owner({
      updates: { ...s.updates, place: () => Promise.resolve('image') },
    });
    expect((await call('needsSetup')).body).toMatchObject({ needsSetup: false, place: 'image' });
  });
});

describe('675: data from a newer SAM', () => {
  const newer = (root: string, withBackup: boolean) => {
    const workspace = initWorkspace(root, { name: 'SAM' });
    const db = openWorkspaceDatabase(workspace);
    if (withBackup) {
      db.prepare('VACUUM INTO ?').run(
        workspace.path('backups', 'sam-auto-2026-12-24T09-30-00Z.sqlite'),
      );
    }
    db.prepare(
      "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, 'later', 'x', '2026-12-24T10:00:00.000Z')",
    ).run(migrations.length + 1);
    if (withBackup) {
      // A newer SAM's own backup is not one this SAM can use.
      db.prepare('VACUUM INTO ?').run(
        workspace.path('backups', 'sam-auto-2026-12-24T10-30-00Z.sqlite'),
      );
    }
    db.close();
    return workspace;
  };

  it('is left alone, with a plain message', async () => {
    const root = tempDir('newer');
    const workspace = newer(root, false);
    await expect(startApp({ workspace: root, port: 0, model: null })).rejects.toThrow(
      /last used by a newer SAM.*Your data is safe/,
    );
    const db = openDatabase(workspace.path(DATABASE_FILE));
    expect(() => migrateUp(db, migrations)).toThrow(/newer SAM/);
    db.close();
  });

  it('can go on with the backup made before the update, when a person says so', async () => {
    const root = tempDir('newer');
    const workspace = newer(root, true);
    let say: (url: string) => void = () => undefined;
    const waiting = new Promise<string>((r) => {
      say = r;
    });
    const starting = startApp({ workspace: root, port: 0, model: null, onLocked: say });
    const url = await waiting;
    const page = await (await fetch(url)).text();
    expect(page).toContain('Your data is from a newer SAM');
    expect(page).toContain('2026-12-24 at 09:30');
    const post = (body: string) =>
      fetch(url, { method: 'POST', body: new URLSearchParams(body) }).then((r) => r.text());
    // Another website can send a form here, but does not know the ticket.
    expect(await post('ticket=guess')).toContain('Press the button once more');
    const ticket = /value="([0-9a-f]{32})"/.exec(page)?.[1] ?? '';
    expect(await post(`ticket=${ticket}`)).toContain('Opening SAM');
    const app = await starting;
    await app.stop();
    expect(listBackups(workspace).some((b) => b.kind === 'before_restore')).toBe(true);
  });
});

interface ReleaseScript {
  makeKey: (key: string, publicFile: string, repo?: string) => void;
  makeRelease: (
    out: string,
    key: string,
    run?: (program: string, args: string[]) => string,
  ) => Promise<{ zip: string; description: string }>;
}

describe('675: the release script', () => {
  const script = async () =>
    (await import(
      new URL('../../../scripts/release-mac.ts', import.meta.url).href
    )) as ReleaseScript;

  it('makes the key once, outside the repository, and never replaces one', async () => {
    const { makeKey } = await script();
    const repo = tempDir('repo');
    const pub = join(repo, 'update-key.pub');
    writeFileSync(pub, '');
    expect(() => {
      makeKey(join(repo, 'secret', 'key.pem'), pub, repo);
    }).toThrow(/outside the repository/);
    const key = join(tempDir('home'), '.sam-release', 'key.pem');
    makeKey(key, pub, repo);
    expect(statSync(key).mode & 0o777).toBe(0o600);
    const before = [readFileSync(key, 'utf8'), readFileSync(pub, 'utf8')];
    makeKey(key, pub, repo);
    expect([readFileSync(key, 'utf8'), readFileSync(pub, 'utf8')]).toEqual(before);
    expect(() => {
      makeKey(`${key}.gone`, pub, repo);
    }).toThrow(/Put your copy of the key back/);
    writeFileSync(pub, publicKey);
    expect(() => {
      makeKey(key, pub, repo);
    }).toThrow(/not the one that belongs/);
  });

  it('describes the app so that an installed SAM takes it', async () => {
    const { makeRelease } = await script();
    const out = tempDir('dist');
    const about = join(out, 'SAM.app', 'Contents', 'Resources', 'app');
    mkdirSync(about, { recursive: true });
    const release = { version: '2026.12.24', build: '202612241530', arch: 'arm64', news: ['New'] };
    const write = (key: string) => {
      writeFileSync(join(about, 'release.json'), JSON.stringify({ ...release, publicKey: key }));
    };
    const key = join(tempDir('home'), 'key.pem');
    const run = (program: string, args: string[]) => {
      if (program.endsWith('ditto')) writeFileSync(args.at(-1) ?? '', ZIP);
      return program.endsWith('du') ? '80\tx' : '13.0\n';
    };
    write('');
    await expect(makeRelease(out, key, run)).rejects.toThrow(/no signing key yet/);
    writeFileSync(key, privateKey);
    await expect(makeRelease(out, key, run)).rejects.toThrow(/public half/);
    write(publicKey);
    const made = await makeRelease(out, key, run);
    expect(made.zip).toBe(join(out, 'SAM-2026.12.24-arm64.zip'));
    const s = setup();
    expect(await give(s, readFileSync(made.description, 'utf8'), readFileSync(made.zip))).toEqual({
      done: true,
    });
  });

  it.runIf(process.platform === 'darwin')(
    'goes the whole way with macOS’s own programs, on a tiny app',
    async () => {
      const { makeRelease } = await script();
      const out = tempDir('real');
      const contents = join(out, 'SAM.app', 'Contents');
      mkdirSync(join(contents, 'Resources', 'app'), { recursive: true });
      mkdirSync(join(contents, 'MacOS'));
      execFileSync('/bin/cp', ['/usr/bin/true', join(contents, 'MacOS', 'SAM')]);
      const plist = readFileSync(
        new URL('../../../packaging/mac/Info.plist', import.meta.url),
        'utf8',
      )
        .replace('__VERSION__', '2026.12.24')
        .replace('__BUILD__', '202612241530');
      writeFileSync(join(contents, 'Info.plist'), plist);
      writeFileSync(
        join(contents, 'Resources', 'app', 'release.json'),
        JSON.stringify({
          version: '2026.12.24',
          build: '202612241530',
          arch: 'arm64',
          publicKey,
          news: [],
        }),
      );
      execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', join(out, 'SAM.app')], {
        stdio: 'ignore',
      });
      const key = join(tempDir('home'), 'key.pem');
      writeFileSync(key, privateKey);
      const made = await makeRelease(out, key);
      const s = setup();
      const { run } = await macUpdateParts('/nowhere');
      const updates = createUpdates(s.ctx, s.workspace, {
        ...s.parts,
        run: (program, args) => (program.endsWith('sw_vers') ? s.parts.run : run)(program, args),
      });
      await give({ ...s, updates }, readFileSync(made.description, 'utf8'), readFileSync(made.zip));
      expect(await updates.install()).toEqual({ version: '2026.12.24' });
      expect(existsSync(join(s.folder, 'new', 'SAM.app', 'Contents', 'MacOS', 'SAM'))).toBe(true);
    },
  );
});
