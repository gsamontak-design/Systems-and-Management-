import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { unlockCopy } from '../db/database.js';
import { parseInput } from '../crm/validation.js';
import { readSecret, saveSecret } from '../security/secretBox.js';
import { audit } from '../team/audit.js';
import { backupName, checkCopy, copyDatabase, copyNewFiles, stageRestore } from './backups.js';
import type { Workspace } from './workspace.js';

/**
 * A safe copy of everything in another place: an external drive, or a folder that a service
 * such as iCloud Drive or Dropbox keeps in sync. If this Mac is lost or breaks, SAM can be
 * put back from it on another one.
 *
 * Every copy is read back from where it was put and opened, so "last good copy" means one
 * that can really be restored. With a passphrase, the copy and the files in it are encrypted
 * (AES-256-GCM, key from scrypt); the passphrase itself is never kept.
 */
const KEY = 'away_backup';
const SECRET = 'away_backup_key';
const FOLDER = 'SAM safe copies';
const KEEP = 14;
const DAY_MS = 86_400_000;
const EVERY_DAYS = { day: 1, week: 7 } as const;

const COPY = /^sam-copy-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z\.sqlite(\.locked)?$/;
const MAGIC = Buffer.from('SAMLOCK1');
const SALT = 16;
const IV = 12;
const TAG = 16;
const EXTRA = MAGIC.length + SALT + IV + TAG;

interface Stored {
  folder: string;
  every: keyof typeof EVERY_DAYS;
  locked: boolean;
  /** When a copy was last made and checked. */
  lastGoodAt: string | null;
  lastTryAt: string | null;
  lastError: string | null;
}

export interface AwayBackupStatus extends Stored {
  /** The folder can't be reached now: the drive is unplugged, or it was moved. */
  missing: boolean;
  /** The last good copy is older than it should be, or there is none. */
  old: boolean;
  /** The folder is on the same disk as SAM, so it does not help if that disk breaks. */
  sameDisk: boolean;
}

function stored(ctx: Ctx): Stored | null {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row === undefined ? null : (JSON.parse(row.value) as Stored);
}

function store(ctx: Ctx, value: Stored): void {
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(value));
}

const CLOUD = /\/(?:CloudStorage|Mobile Documents|Dropbox|OneDrive|Google Drive)(?:\/|$)/;

export function awayBackupStatus(ctx: Ctx, workspace: Workspace): AwayBackupStatus | null {
  const s = stored(ctx);
  if (s === null) return null;
  const missing = !existsSync(s.folder);
  // A day's grace: this Mac may have been asleep when the copy was due.
  const oldAfter = (EVERY_DAYS[s.every] + 1) * DAY_MS;
  return {
    ...s,
    missing,
    old: s.lastGoodAt === null || ctx.now().getTime() - Date.parse(s.lastGoodAt) > oldAfter,
    sameDisk:
      !missing && !CLOUD.test(s.folder) && statSync(s.folder).dev === statSync(workspace.root).dev,
  };
}

const input = z
  .object({
    folder: z.string().trim().min(1).max(1000),
    every: z.enum(['day', 'week']),
    /** Text sets a passphrase, null means not encrypted, left out keeps what there is. */
    passphrase: z.string().min(8, 'use at least 8 characters').max(500).nullable().optional(),
  })
  .strict();
export type AwayBackupInput = z.input<typeof input>;

function checkFolder(raw: string, workspace: Workspace): string {
  if (!isAbsolute(raw)) {
    throw new SamError('VALIDATION', 'Give the whole address of the folder, starting with /');
  }
  const folder = resolve(raw);
  if (!existsSync(folder) || !statSync(folder).isDirectory()) {
    throw new SamError(
      'VALIDATION',
      `SAM can't find the folder ${folder}. Is the drive plugged in?`,
    );
  }
  const inside = relative(workspace.root, folder);
  if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) {
    throw new SamError('VALIDATION', "Choose a folder outside SAM's own folder");
  }
  try {
    accessSync(folder, constants.W_OK);
  } catch (cause) {
    throw new SamError('VALIDATION', `SAM is not allowed to save in ${folder}`, { cause });
  }
  return folder;
}

/** Sets where copies go and how often; null stops them (the copies there stay). */
export function saveAwayBackup(
  ctx: Ctx,
  workspace: Workspace,
  given: AwayBackupInput | null,
): AwayBackupStatus | null {
  const forget = () => ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(SECRET);
  if (given === null) {
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(KEY);
    forget();
    audit(ctx, { action: 'away_backup.off', summary: 'Stopped the copies in another place' });
    return null;
  }
  const v = parseInput(input, given, 'safe copy');
  const folder = checkFolder(v.folder, workspace);
  const before = stored(ctx);
  ctx.db.transaction(() => {
    if (v.passphrase === null) forget();
    else if (v.passphrase !== undefined) {
      const salt = randomBytes(SALT);
      saveSecret(
        ctx,
        SECRET,
        `${salt.toString('hex')}:${deriveKey(v.passphrase, salt).toString('hex')}`,
      );
    }
    const same = before?.folder === folder && v.passphrase === undefined;
    store(ctx, {
      folder,
      every: v.every,
      locked: v.passphrase === undefined ? before?.locked === true : v.passphrase !== null,
      lastGoodAt: same ? before.lastGoodAt : null,
      lastTryAt: null,
      lastError: null,
    });
    audit(ctx, {
      action: 'away_backup.saved',
      summary: `Copies in another place go to ${folder} every ${v.every}`,
    });
  })();
  return awayBackupStatus(ctx, workspace);
}

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase.normalize('NFKC'), salt, 32, {
    N: 2 ** 16,
    r: 8,
    p: 1,
    maxmem: 128 * 1024 * 1024,
  });
}

interface LockKey {
  salt: Buffer;
  key: Buffer;
}

function lockKey(ctx: Ctx): LockKey {
  const [salt, key] = (readSecret(ctx, SECRET) ?? '').split(':');
  // Never quietly falls back to a copy anyone could read.
  if (salt === undefined || key === undefined) {
    throw new SamError('CONFLICT', 'SAM no longer has the passphrase on this Mac. Type it again.');
  }
  return { salt: Buffer.from(salt, 'hex'), key: Buffer.from(key, 'hex') };
}

// shortcut: a file is locked in memory in one go (up to 2 GB); stream it when databases get there.
function lock(bytes: Buffer, { salt, key }: LockKey): Buffer {
  const iv = randomBytes(IV);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([
    MAGIC,
    salt,
    iv,
    cipher.update(bytes),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

function unlock(bytes: Buffer, keyFor: (salt: Buffer) => Buffer): Buffer {
  if (bytes.length < EXTRA || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new SamError('VALIDATION', 'That copy is damaged');
  }
  const ivAt = MAGIC.length + SALT;
  const key = keyFor(bytes.subarray(MAGIC.length, ivAt));
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(ivAt, ivAt + IV));
  decipher.setAuthTag(bytes.subarray(-TAG));
  try {
    return Buffer.concat([decipher.update(bytes.subarray(ivAt + IV, -TAG)), decipher.final()]);
  } catch (cause) {
    throw new SamError('VALIDATION', 'That passphrase does not open this copy, or it is damaged', {
      cause,
    });
  }
}

function writeWhole(file: string, bytes: Buffer): void {
  writeFileSync(`${file}.partial`, bytes);
  renameSync(`${file}.partial`, file);
}

/** Copies the attached files that are not there yet. They never change once added. */
function copyFiles(from: string, to: string, key: LockKey | null): void {
  if (key === null) {
    copyNewFiles(from, to);
    return;
  }
  if (!existsSync(from)) return;
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const target = join(to, `${name}.locked`);
    if (!existsSync(target)) writeWhole(target, lock(readFileSync(join(from, name)), key));
  }
}

const FILE_TABLES = ['files', 'template_files', 'chat_files', 'expense_receipts', 'call_sounds'];

/** Every attached file the database knows, that SAM still has, must be in the copy, whole. */
function checkFiles(ctx: Ctx, workspace: Workspace, to: string, locked: boolean): void {
  for (const table of FILE_TABLES) {
    const rows = ctx.db
      .prepare(`SELECT name, stored_as FROM ${table} WHERE stored_as IS NOT NULL`)
      .all() as {
      name: string;
      stored_as: string;
    }[];
    for (const r of rows) {
      const own = workspace.path('files', r.stored_as);
      if (!existsSync(own)) continue;
      const copy = join(to, locked ? `${r.stored_as}.locked` : r.stored_as);
      const want = statSync(own).size + (locked ? EXTRA : 0);
      if (!existsSync(copy) || statSync(copy).size !== want) {
        rmSync(copy, { force: true });
        throw new SamError(
          'CONFLICT',
          `The file “${r.name}” did not arrive whole. SAM tries again.`,
        );
      }
    }
  }
}

function makeCopy(ctx: Ctx, workspace: Workspace, s: Stored): void {
  // Checked first, so an unplugged drive never gets a folder of the same name on this Mac.
  if (!existsSync(s.folder)) {
    throw new SamError(
      'CONFLICT',
      `SAM can't find ${s.folder}. Plug the drive in, or choose again.`,
    );
  }
  const key = s.locked ? lockKey(ctx) : null;
  const to = join(s.folder, FOLDER);
  mkdirSync(join(to, 'files'), { recursive: true });
  const second = ctx.now().toISOString().slice(0, 19).replaceAll(':', '-');
  const target = join(to, `sam-copy-${second}Z.sqlite${key === null ? '' : '.locked'}`);
  const scratch = mkdtempSync(workspace.path('backups', 'away-'));
  try {
    const made = join(scratch, 'made.sqlite');
    copyDatabase(ctx.db, made);
    // A copy for another place must open on another Mac: only its own passphrase locks it.
    unlockCopy(made);
    const bytes = readFileSync(made);
    writeWhole(target, key === null ? bytes : lock(bytes, key));
    copyFiles(workspace.path('files'), join(to, 'files'), key);
    // The proof: read it back from there, open it, and check it from end to end.
    const back = readFileSync(target);
    const opened = join(scratch, 'back.sqlite');
    writeFileSync(opened, key === null ? back : unlock(back, () => key.key));
    checkCopy(opened);
    checkFiles(ctx, workspace, join(to, 'files'), key !== null);
  } catch (error) {
    rmSync(target, { force: true });
    throw error;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  for (const old of namesIn(to).slice(KEEP)) rmSync(join(to, old));
}

const namesIn = (folder: string): string[] =>
  readdirSync(folder)
    .filter((n) => COPY.test(n))
    .sort()
    .reverse();

/** Makes a copy now and checks it. What went wrong is kept, so the screens can warn. */
export function copyAwayNow(ctx: Ctx, workspace: Workspace): AwayBackupStatus | null {
  const s = stored(ctx);
  if (s === null) throw new SamError('CONFLICT', 'Choose where the copies go first');
  const at = ctx.now().toISOString();
  try {
    makeCopy(ctx, workspace, s);
    store(ctx, { ...s, lastGoodAt: at, lastTryAt: at, lastError: null });
  } catch (cause) {
    const error =
      cause instanceof SamError
        ? cause
        : new SamError('CONFLICT', `The copy could not be saved in ${s.folder}. Is it full?`, {
            cause,
          });
    store(ctx, { ...s, lastTryAt: at, lastError: error.message });
    throw error;
  }
  return awayBackupStatus(ctx, workspace);
}

/** The scheduled copy: made when the last good one is a day (or a week) old. */
export function copyAwayIfDue(ctx: Ctx, workspace: Workspace): AwayBackupStatus | null {
  const s = stored(ctx);
  const due = s === null ? 0 : EVERY_DAYS[s.every] * DAY_MS;
  if (s === null) return null;
  if (s.lastGoodAt !== null && ctx.now().getTime() - Date.parse(s.lastGoodAt) < due) return null;
  return copyAwayNow(ctx, workspace);
}

export interface AwayCopy {
  name: string;
  madeAt: string;
  sizeBytes: number;
  locked: boolean;
}

const copiesFolder = (folder: string) =>
  basename(folder) === FOLDER ? folder : join(folder, FOLDER);

/** The copies in a folder, newest first, e.g. on a new Mac. */
export function listAwayCopies(folder: string): AwayCopy[] {
  const from = copiesFolder(folder);
  if (!isAbsolute(folder) || !existsSync(from)) {
    throw new SamError('NOT_FOUND', `There are no copies made by SAM in ${folder}`);
  }
  return namesIn(from).map((name) => {
    const [, day = '', h = '', m = '', s = '', locked] = COPY.exec(name) ?? [];
    return {
      name,
      madeAt: `${day}T${h}:${m}:${s}.000Z`,
      sizeBytes: statSync(join(from, name)).size,
      locked: locked !== undefined,
    };
  });
}

/**
 * Brings a copy back: it joins this workspace's own backups and is set to be restored when
 * SAM next starts (which backs up what is here first).
 */
export function bringBackCopy(
  workspace: Workspace,
  given: { folder: string; name: string; passphrase?: string | undefined },
): { name: string; message: string } {
  const copy = listAwayCopies(given.folder).find((c) => c.name === given.name);
  if (copy === undefined) throw new SamError('NOT_FOUND', 'That copy is no longer there');
  if (copy.locked && (given.passphrase ?? '') === '') {
    throw new SamError('VALIDATION', 'Type the passphrase for this copy');
  }
  const from = copiesFolder(given.folder);
  const keys = new Map<string, Buffer>();
  const keyFor = (salt: Buffer) => {
    const id = salt.toString('hex');
    const key = keys.get(id) ?? deriveKey(given.passphrase ?? '', salt);
    keys.set(id, key);
    return key;
  };
  const name = backupName('manual', copy.madeAt.slice(0, 19));
  const target = workspace.path('backups', name);
  const bytes = readFileSync(join(from, copy.name));
  writeWhole(target, copy.locked ? unlock(bytes, keyFor) : bytes);
  const files = join(from, 'files');
  const to = workspace.path('backups', 'files');
  mkdirSync(to, { recursive: true });
  for (const file of existsSync(files) ? readdirSync(files) : []) {
    const locked = file.endsWith('.locked');
    const own = join(to, locked ? file.slice(0, -'.locked'.length) : file);
    if (existsSync(own) || file.endsWith('.partial') || (locked && !copy.locked)) continue;
    if (locked) writeWhole(own, unlock(readFileSync(join(files, file)), keyFor));
    else copyFileSync(join(files, file), own);
  }
  return stageRestore(workspace, name);
}

/** Likely places on this Mac: other drives, and folders that a service keeps in sync. */
export function placesForCopies(
  home: string,
  volumes = '/Volumes',
): { label: string; folder: string }[] {
  const inside = (folder: string) => {
    try {
      return readdirSync(folder, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  const iCloud = join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs');
  return [
    // The Mac's own disk shows up there as a link, not a folder.
    ...inside(volumes)
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => ({ label: `Drive: ${d.name.trim()}`, folder: join(volumes, d.name) })),
    ...(existsSync(iCloud) ? [{ label: 'iCloud Drive', folder: iCloud }] : []),
    ...inside(join(home, 'Library', 'CloudStorage'))
      .filter((d) => d.isDirectory())
      .map((d) => ({
        label: `Synced folder: ${d.name}`,
        folder: join(home, 'Library', 'CloudStorage', d.name),
      })),
    ...(existsSync(join(home, 'Dropbox'))
      ? [{ label: 'Dropbox', folder: join(home, 'Dropbox') }]
      : []),
  ];
}
