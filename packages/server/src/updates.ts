import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  access,
  appendFile,
  constants,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  backupNow,
  isSamError,
  pruneBackups,
  publicFetch,
  readUpdate,
  SamError,
  whyNotThisUpdate,
  type Ctx,
  type PublicFetchDeps,
  type SamUpdate,
  type Workspace,
} from '@sam/core';
import { UPDATE_HELPER } from './updateHelper.js';

/**
 * New versions of SAM: looking for one, fetching it, or taking one from a file, and putting it in
 * place. Nothing is believed before the maker's signature fits, and nothing is installed without
 * a click. Everything it writes goes into one folder beside the app; the business's data is only
 * read, for the backup made first.
 *
 * The app may be on another drive, so files are opened with fs/promises (macOS may ask first).
 */

/** What packaging put inside the app (Resources/app/release.json). */
const releaseSchema = z.object({
  version: z.string(),
  build: z.string(),
  arch: z.string(),
  /** Where the newest version's description is. Empty: nowhere yet, so SAM never looks. */
  address: z.string(),
  /** Proves an update is real. Empty: this copy can't check one, so it takes none. */
  publicKey: z.string(),
  news: z.array(z.string()),
  /** Where "Get help" writes to. Empty: SAM's maker gave no address yet. */
  support: z.string().default(''),
});
export type Release = z.output<typeof releaseSchema>;

/** "image": still in the disk image. "moved": macOS runs it from a hidden folder of its own. */
export type AppPlace = 'ok' | 'source' | 'image' | 'moved' | 'locked';

export interface UpdateParts extends PublicFetchDeps {
  /** SAM.app's own address and what is in its release.json; null when run from source code. */
  app: { path: string; release: Release } | null;
  /** Runs one of macOS's own programs and gives what it said. */
  run: (program: string, args: string[]) => Promise<string>;
  /** Starts the helper so that it lives on when SAM closes. */
  startHelper: (script: string, args: string[]) => void;
  /** The programs that must have closed before the app is swapped. */
  pids: number[];
  /** Asks SAM's window to close. */
  quit: () => void;
  /** Room on the disk (tests). */
  freeBytes?: (folder: string) => Promise<number>;
}

export interface UpdateStatus {
  version: string | null;
  build: string | null;
  news: string[];
  place: AppPlace;
  /** This copy knows where to look for new versions. */
  looks: boolean;
  /** This copy can check that an update is real. */
  checks: boolean;
  auto: boolean;
  lastLookAt: string | null;
  problem: string | null;
  found: {
    version: string;
    build: string;
    news: string[];
    bytes: number;
    downloaded: boolean;
    later: boolean;
  } | null;
  working: { what: 'looking' | 'downloading' | 'installing'; percent: number | null } | null;
  /** How the last installing went. */
  last: { how: 'installed' | 'put-back' | 'not-moved' | 'still-open'; version: string } | null;
}

export interface Updates {
  status: () => Promise<UpdateStatus>;
  place: () => Promise<AppPlace>;
  /** Looks for a new version now. */
  look: () => Promise<UpdateStatus>;
  /** The background's turn: looks at most once a day. */
  daily: () => Promise<void>;
  looks: boolean;
  download: () => Promise<UpdateStatus>;
  setAuto: (on: boolean) => Promise<UpdateStatus>;
  later: () => Promise<UpdateStatus>;
  /** A description somebody was given; its zip follows in pieces. */
  startFile: (description: string) => Promise<{ bytes: number }>;
  addPart: (at: number, data: Buffer) => Promise<{ done: boolean }>;
  install: () => Promise<{ version: string }>;
}

const DAY_MS = 86_400_000;
const KEY = 'updates';
const BUNDLE_ID = 'app.sam.desktop';
const FOLDER = '.SAM update';

const folderOf = (app: string) => join(dirname(app), FOLDER);

export async function readRelease(file: string): Promise<Release | null> {
  try {
    return releaseSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    return null;
  }
}

/** The new SAM says that it has started, so the helper keeps it (see updateHelper.ts). */
export async function sayStarted(app: UpdateParts['app']): Promise<void> {
  if (app === null) return;
  // No folder: nothing was being installed.
  await writeFile(join(folderOf(app.path), 'answered'), app.release.build).catch(() => undefined);
}

export async function placeOf(app: UpdateParts['app']): Promise<AppPlace> {
  if (app === null) return 'source';
  if (app.path.includes('/AppTranslocation/')) return 'moved';
  try {
    await access(dirname(app.path), constants.W_OK);
    await access(app.path, constants.W_OK);
    return 'ok';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EROFS' ? 'image' : 'locked';
  }
}

/** What to do by hand, by where SAM is. */
const BY_HAND: Record<Exclude<AppPlace, 'ok'>, string> = {
  source: 'This SAM runs from its source code, so it is updated there.',
  image:
    'SAM is still running from the disk image. Quit SAM, drag it to Applications, and open it there.',
  moved:
    'macOS is running SAM from a temporary place. Quit SAM, move it to Applications in Finder, and open it there.',
  locked:
    'This Mac account may not change the folder SAM is in. Ask someone with an administrator account: quit SAM, then drag the new SAM to Applications and choose Replace.',
};

const conflict = (message: string) => new SamError('CONFLICT', message);

interface Stored {
  auto: boolean;
  lastLookAt: string | null;
  problem: string | null;
  /** The newest description SAM found, as it came: it is checked again each time. */
  found: string | null;
  /** The build the owner said "Later" to. */
  later: string | null;
}

export function createUpdates(ctx: Ctx, workspace: Workspace, parts: UpdateParts): Updates {
  const { app } = parts;
  const release = app?.release ?? null;
  const folder = app === null ? '' : folderOf(app.path);
  const zip = join(folder, 'update.zip');
  const partial = join(folder, 'update.part');
  let working: UpdateStatus['working'] = null;
  let given: { text: string; update: SamUpdate } | null = null;
  let macOS: Promise<string> | null = null;

  const stored = (): Stored => {
    const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
      { value: string } | undefined;
    return {
      auto: false,
      lastLookAt: null,
      problem: null,
      found: null,
      later: null,
      ...(row === undefined ? {} : (JSON.parse(row.value) as Partial<Stored>)),
    };
  };
  const store = (change: Partial<Stored>) => {
    ctx.db
      .prepare(
        'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(KEY, JSON.stringify({ ...stored(), ...change }));
  };

  /** Reads a description: real, and why it is not for here (null when it is). */
  const judge = async (text: string) => {
    if (release === null) throw conflict(BY_HAND.source);
    if (release.publicKey === '') {
      throw conflict(
        'This copy of SAM was made without the key that proves an update is real, so it takes none. Install the new SAM by hand.',
      );
    }
    const update = readUpdate(text, release.publicKey);
    macOS ??= parts.run('/usr/bin/sw_vers', ['-productVersion']).then((v) => v.trim());
    const here = { build: release.build, arch: release.arch, macOS: await macOS };
    return { update, wrong: whyNotThisUpdate(update, here) };
  };

  const mustBeOk = async () => {
    const place = await placeOf(app);
    if (place !== 'ok') throw conflict(BY_HAND[place]);
  };

  const roomFor = async (bytes: number) => {
    const free =
      parts.freeBytes === undefined
        ? await statfs(dirname(folder)).then((s) => s.bavail * s.bsize)
        : await parts.freeBytes(dirname(folder));
    // A little over, so the disk is never filled to the last byte.
    const need = bytes + 100_000_000;
    if (free < need) {
      throw conflict(
        `There is not enough room on the disk. Free up ${String(Math.ceil((need - free) / 1_000_000))} MB and try again.`,
      );
    }
  };

  /** The update to offer: a downloaded one, or the one that was found. */
  const newest = async () => {
    const onDisk =
      app === null ? null : await readFile(join(folder, 'update.json'), 'utf8').catch(() => null);
    let best: { text: string; update: SamUpdate; downloaded: boolean } | null = null;
    for (const [text, downloaded] of [
      [onDisk, true],
      [stored().found, false],
    ] as const) {
      if (text === null) continue;
      try {
        const { update, wrong } = await judge(text);
        if (wrong !== null || (best !== null && update.build <= best.update.build)) continue;
        const size = downloaded ? await stat(zip).then((s) => s.size) : null;
        if (size === null || size === update.bytes) best = { text, update, downloaded };
      } catch {
        // Not one to offer.
      }
    }
    return best;
  };

  const last = async (): Promise<UpdateStatus['last']> => {
    if (app === null) return null;
    try {
      const how = await readFile(join(folder, 'result'), 'utf8');
      const version = await readFile(join(folder, 'version'), 'utf8');
      return { how: how as NonNullable<UpdateStatus['last']>['how'], version };
    } catch {
      return null;
    }
  };

  const status = async (): Promise<UpdateStatus> => {
    const s = stored();
    const best = await newest();
    return {
      version: release?.version ?? null,
      build: release?.build ?? null,
      news: release?.news ?? [],
      place: await placeOf(app),
      looks: (release?.address ?? '') !== '',
      checks: (release?.publicKey ?? '') !== '',
      auto: s.auto,
      lastLookAt: s.lastLookAt,
      problem: s.problem,
      found:
        best === null
          ? null
          : {
              version: best.update.version,
              build: best.update.build,
              news: best.update.news,
              bytes: best.update.bytes,
              downloaded: best.downloaded,
              later: s.later === best.update.build,
            },
      working,
      last: await last(),
    };
  };

  /** One thing at a time. */
  const busy = async <T>(
    what: NonNullable<UpdateStatus['working']>['what'],
    work: () => Promise<T>,
  ) => {
    if (working !== null) throw conflict('SAM is still busy with an update. Wait a moment.');
    working = { what, percent: null };
    try {
      return await work();
    } finally {
      working = null;
    }
  };

  /** A plain request with nothing about anybody in it. Follows redirects, https only. */
  const get = async (address: URL, timeoutMs: number) => {
    let url = address;
    for (let i = 0; i < 6; i += 1) {
      if (url.protocol !== 'https:') {
        throw conflict('The address for updates is not a safe one (https), so SAM left it alone.');
      }
      const res = await publicFetch(url, { signal: AbortSignal.timeout(timeoutMs) }, parts);
      const next = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && next !== null) {
        await res.body?.cancel();
        url = new URL(next, url);
        continue;
      }
      if (!res.ok || res.body === null) {
        await res.body?.cancel();
        throw conflict(`The place for updates answered with an error (${String(res.status)}).`);
      }
      // Read in pieces; the web's own types leave out that it can be.
      return res.body as unknown as AsyncIterable<Uint8Array>;
    }
    throw conflict('The place for updates keeps sending SAM elsewhere.');
  };

  const plain = (error: unknown): SamError =>
    isSamError(error)
      ? error
      : conflict('SAM could not reach the place for updates. It tries again tomorrow.');

  const lookNow = async () => {
    const address = release?.address ?? '';
    if (address === '') throw conflict('There is no place for updates yet.');
    try {
      const body = await get(new URL(address), 30_000);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of body) {
        size += chunk.length;
        if (size > 100_000) throw conflict('What came back is too big to be about an update.');
        chunks.push(Buffer.from(chunk));
      }
      const text = Buffer.concat(chunks).toString('utf8');
      const { update, wrong } = await judge(text);
      // The one you have, or an older one, is simply no news.
      const old = release !== null && update.build <= release.build;
      store({
        lastLookAt: ctx.now().toISOString(),
        problem: old ? null : wrong,
        found: wrong === null ? text : null,
      });
    } catch (error) {
      const said = plain(error);
      store({ lastLookAt: ctx.now().toISOString(), problem: said.message });
      throw said;
    }
  };

  /** Starts with an empty folder for this update. */
  const makeReady = async (update: SamUpdate) => {
    await mustBeOk();
    await roomFor(update.bytes + update.unpackedBytes);
    await mkdir(folder, { recursive: true });
    for (const f of [partial, zip, join(folder, 'update.json')]) await rm(f, { force: true });
  };

  const fingerprint = async (file: string) => {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
    return hash.digest('hex');
  };

  /** The whole file is there: it must be exactly the one described. */
  const finish = async (text: string, update: SamUpdate) => {
    if (
      (await stat(partial)).size !== update.bytes ||
      (await fingerprint(partial)) !== update.sha256
    ) {
      await rm(partial, { force: true });
      throw new SamError(
        'VALIDATION',
        'The file is not the one its description is about, or it is damaged. Nothing was installed.',
      );
    }
    await rename(partial, zip);
    await writeFile(join(folder, 'update.json'), text);
  };

  const downloadNow = async () => {
    const best = await newest();
    if (best === null) throw conflict('There is no new version to download.');
    if (best.downloaded) return;
    const { update } = best;
    await makeReady(update);
    try {
      const body = await get(new URL(update.file, release?.address), 3_600_000);
      const file = await open(partial, 'w');
      try {
        let size = 0;
        for await (const chunk of body) {
          size += chunk.length;
          if (size > update.bytes) break;
          await file.write(chunk);
          working = { what: 'downloading', percent: Math.floor((size / update.bytes) * 100) };
        }
      } finally {
        await file.close();
      }
    } catch (error) {
      await rm(partial, { force: true });
      throw plain(error);
    }
    await finish(best.text, update);
  };

  const installNow = async () => {
    const best = await newest();
    if (best?.downloaded !== true || app === null) {
      throw conflict('There is no new version ready to install.');
    }
    const { update } = best;
    await mustBeOk();
    await roomFor(update.unpackedBytes);
    backupNow(ctx, workspace, 'automatic');
    pruneBackups(workspace);
    const unpacked = join(folder, 'new');
    await rm(unpacked, { recursive: true, force: true });
    try {
      if ((await fingerprint(zip)) !== update.sha256) throw new Error('changed on the disk');
      await parts.run('/usr/bin/ditto', ['-x', '-k', zip, unpacked]);
      const fresh = join(unpacked, 'SAM.app');
      await parts.run('/usr/bin/codesign', ['--verify', '--deep', '--strict', fresh]);
      const about = z
        .object({
          CFBundleIdentifier: z.literal(BUNDLE_ID),
          CFBundleVersion: z.literal(update.build),
          CFBundleShortVersionString: z.literal(update.version),
        })
        .safeParse(
          JSON.parse(
            await parts.run('/usr/bin/plutil', [
              ...['-convert', 'json', '-o', '-'],
              join(fresh, 'Contents', 'Info.plist'),
            ]),
          ),
        );
      if (!about.success) throw new Error('another app');
    } catch {
      await rm(unpacked, { recursive: true, force: true });
      await rm(zip, { force: true });
      throw new SamError(
        'VALIDATION',
        'The new SAM is damaged or is not what it says it is, so it was not installed. You still have the SAM you had. Get the update again.',
      );
    }
    for (const f of ['answered', 'result']) await rm(join(folder, f), { force: true });
    await writeFile(join(folder, 'version'), update.version);
    // If it is put back, SAM does not push the same one again.
    store({ later: update.build });
    const script = join(folder, 'swap.sh');
    await writeFile(script, UPDATE_HELPER, { mode: 0o700 });
    parts.startHelper(script, [
      ...[app.path, folder, update.build, '/usr/bin/open', '60', '180'],
      ...parts.pids.map(String),
    ]);
    // After the screen has its answer.
    setTimeout(parts.quit, 1000).unref();
    return { version: update.version };
  };

  return {
    status,
    place: () => placeOf(app),
    looks: (release?.address ?? '') !== '',
    look: async () => {
      await busy('looking', lookNow);
      return status();
    },
    daily: async () => {
      const { lastLookAt } = stored();
      if (lastLookAt !== null && ctx.now().getTime() - Date.parse(lastLookAt) < DAY_MS) return;
      await busy('looking', lookNow);
      if (!stored().auto || (await newest())?.downloaded !== false) return;
      if ((await placeOf(app)) === 'ok') await busy('downloading', downloadNow);
    },
    download: async () => {
      await busy('downloading', downloadNow);
      return status();
    },
    setAuto: (on) => {
      store({ auto: on });
      return status();
    },
    later: async () => {
      store({ later: (await newest())?.update.build ?? null });
      return status();
    },
    startFile: async (text) => {
      const { update, wrong } = await judge(text);
      if (wrong !== null) throw new SamError('VALIDATION', wrong);
      await busy('downloading', () => makeReady(update));
      await writeFile(partial, '');
      given = { text, update };
      return { bytes: update.bytes };
    },
    addPart: async (at, data) => {
      const now = given;
      if (now === null) throw conflict('Choose the two files again.');
      return busy('downloading', async () => {
        const { size } = await stat(partial);
        const total = size + data.length;
        if (at !== size || total > now.update.bytes) {
          given = null;
          throw new SamError(
            'VALIDATION',
            'The zip file is not the one its description is about. Nothing was installed.',
          );
        }
        await appendFile(partial, data);
        if (total < now.update.bytes) return { done: false };
        given = null;
        await finish(now.text, now.update);
        store({ later: null });
        return { done: true };
      });
    },
    install: () => busy('installing', installNow),
  };
}

/** The real programs; `resources` is SAM.app's Contents/Resources folder. */
export async function macUpdateParts(resources: string): Promise<UpdateParts> {
  const release = await readRelease(join(resources, 'app', 'release.json'));
  return {
    app: release === null ? null : { path: dirname(dirname(resources)), release },
    run: (program, args) =>
      new Promise((resolve, reject) => {
        execFile(program, args, { timeout: 600_000 }, (error, stdout) => {
          if (error === null) resolve(stdout);
          else reject(new Error(`${program} did not work`));
        });
      }),
    startHelper: (script, args) => {
      spawn('/bin/bash', [script, ...args], { detached: true, stdio: 'ignore', cwd: '/' }).unref();
    },
    // SAM's server, and the window that started it.
    pids: [process.pid, process.ppid],
    // The window (packaging/mac/SAM.swift) waits for this line.
    quit: () => {
      process.stdout.write('SAM is closing to update\n');
    },
  };
}
