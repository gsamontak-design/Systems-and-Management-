import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { fileState, openDatabase, lockFile, type Db } from '../db/database.js';
import { migrations } from '../db/migrations/index.js';
import { DATABASE_FILE, type Workspace } from './workspace.js';

/**
 * Copies of the workspace database in its `backups` folder. SAM makes one a day by itself
 * (keeping the newest 14) and one whenever someone asks. Restoring is staged: the chosen copy
 * is checked now and put in place the next time SAM starts, after the current data is itself
 * backed up.
 *
 * Files attached to records are copied to `backups/files` as well. A file never changes
 * after it is added (each has its own random name), so one copy serves every backup, and
 * restoring a backup puts back any of its files that were deleted since.
 */
export type BackupKind = 'automatic' | 'manual' | 'before_restore';

export interface Backup {
  name: string;
  kind: BackupKind;
  sizeBytes: number;
  createdAt: string;
}

/** How many of SAM's own daily backups are kept. Manual ones are never deleted. */
export const KEEP_AUTOMATIC_BACKUPS = 14;
const DAY_MS = 86_400_000;
const RESTORE_MARKER = 'restore-pending.json';
const PREFIX: Record<BackupKind, string> = {
  automatic: 'auto',
  manual: 'manual',
  before_restore: 'before-restore',
};
/** Only names SAM makes: no folders, no "..". */
const NAME =
  /^sam-(auto|manual|before-restore)-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z\.sqlite$/;

export const backupName = (kind: BackupKind, second: string): string =>
  `sam-${PREFIX[kind]}-${second.replaceAll(':', '-')}Z.sqlite`;

function dir(workspace: Workspace, ...parts: string[]): string {
  return workspace.path('backups', ...parts);
}

function parseName(name: string): { kind: BackupKind; createdAt: string } | null {
  const m = NAME.exec(name);
  if (m === null) return null;
  const kind = (Object.keys(PREFIX) as BackupKind[]).find((k) => PREFIX[k] === m[1]) ?? 'manual';
  return { kind, createdAt: `${m[2] ?? ''}T${m[3] ?? ''}:${m[4] ?? ''}:${m[5] ?? ''}.000Z` };
}

/** Copies an open database to `file` in one consistent step (safe while SAM is running). */
export function copyDatabase(db: Db, file: string): void {
  const partial = `${file}.partial`;
  rmSync(partial, { force: true });
  db.prepare('VACUUM INTO ?').run(partial);
  renameSync(partial, file);
}

/** Copies each file in `from` that `to` does not have yet. */
export function copyNewFiles(from: string, to: string): void {
  if (!existsSync(from)) return;
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    if (!existsSync(join(to, name))) copyFileSync(join(from, name), join(to, name));
  }
}

function writeBackup(db: Db, workspace: Workspace, kind: BackupKind, at: Date): Backup {
  const second = at.toISOString().slice(0, 19);
  const name = backupName(kind, second);
  const file = dir(workspace, name);
  if (existsSync(file)) {
    throw new SamError('CONFLICT', 'A backup was made a moment ago. Try again in a second.');
  }
  copyDatabase(db, file);
  copyNewFiles(workspace.path('files'), dir(workspace, 'files'));
  return { name, kind, sizeBytes: statSync(file).size, createdAt: `${second}.000Z` };
}

/** Backs up the database now. */
export function backupNow(ctx: Ctx, workspace: Workspace, kind: BackupKind = 'manual'): Backup {
  return writeBackup(ctx.db, workspace, kind, ctx.now());
}

/** Every backup in the workspace, newest first. */
export function listBackups(workspace: Workspace): Backup[] {
  return readdirSync(dir(workspace))
    .flatMap((name) => {
      const parsed = parseName(name);
      return parsed === null
        ? []
        : [{ name, ...parsed, sizeBytes: statSync(dir(workspace, name)).size }];
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
}

/**
 * Locks the backups from before SAM locked its data, also those somebody put in a folder of
 * their own there. A damaged one, and the files attached to records, stay as they are.
 */
export function lockBackups(workspace: Workspace): void {
  for (const name of readdirSync(dir(workspace), { recursive: true, encoding: 'utf8' })) {
    if (name.endsWith('.sqlite') && !name.startsWith('files')) lockFile(dir(workspace, name));
  }
}

/** Deletes SAM's own daily backups beyond the newest `keep`. Returns the names deleted. */
export function pruneBackups(workspace: Workspace, keep = KEEP_AUTOMATIC_BACKUPS): string[] {
  const old = listBackups(workspace)
    .filter((b) => b.kind === 'automatic')
    .slice(keep)
    .map((b) => b.name);
  for (const name of old) rmSync(dir(workspace, name));
  return old;
}

/** The daily backup: made only when the newest backup is more than a day old. */
export function autoBackup(ctx: Ctx, workspace: Workspace): Backup | null {
  const newest = listBackups(workspace)[0];
  if (newest !== undefined && ctx.now().getTime() - Date.parse(newest.createdAt) < DAY_MS) {
    return null;
  }
  const made = backupNow(ctx, workspace, 'automatic');
  pruneBackups(workspace);
  return made;
}

/** Checks a backup can be restored: a SAM database, undamaged, not from a newer SAM. */
function checkBackup(workspace: Workspace, name: string): string {
  const file = dir(workspace, name);
  if (parseName(name) === null || !existsSync(file) || !statSync(file).isFile()) {
    throw new SamError('NOT_FOUND', `There is no backup called "${name}"`);
  }
  checkCopy(file);
  return file;
}

/** Opens a copy of the database and checks it from end to end. */
export function checkCopy(file: string): void {
  let db: Db | null = null;
  try {
    db = openDatabase(file, { readonly: true });
    const ok = db.pragma('integrity_check', { simple: true });
    if (ok !== 'ok') throw new Error(String(ok));
    const row = db.prepare('SELECT max(version) AS v FROM schema_migrations').get() as {
      v: number | null;
    };
    if ((row.v ?? 0) > migrations.length) {
      throw new SamError(
        'VALIDATION',
        'That backup was made by a newer version of SAM. Update SAM first.',
      );
    }
  } catch (cause) {
    if (cause instanceof SamError && cause.code !== 'DB_OPEN_FAILED') throw cause;
    throw new SamError(
      'VALIDATION',
      fileState(file) === 'locked'
        ? 'That backup is damaged or is not a SAM backup, or it was locked on another computer'
        : 'That backup is damaged or is not a SAM backup',
      { cause },
    );
  } finally {
    db?.close();
  }
}

/** The newest backup this SAM can read, for when the data itself is from a newer one. */
export function newestReadableBackup(workspace: Workspace): Backup | null {
  return (
    listBackups(workspace).find((b) => {
      let db: Db | null = null;
      try {
        db = openDatabase(dir(workspace, b.name), { readonly: true });
        const v = db.prepare('SELECT max(version) FROM schema_migrations').pluck().get();
        return Number(v ?? 0) <= migrations.length;
      } catch {
        return false;
      } finally {
        db?.close();
      }
    }) ?? null
  );
}

/** The backup that will be put back when SAM next starts, if one was chosen. */
export function pendingRestore(workspace: Workspace): string | null {
  const marker = dir(workspace, RESTORE_MARKER);
  if (!existsSync(marker)) return null;
  return (JSON.parse(readFileSync(marker, 'utf8')) as { name: string }).name;
}

/** Checks a backup and sets it to be restored the next time SAM starts. */
export function stageRestore(
  workspace: Workspace,
  name: string,
): { name: string; message: string } {
  checkBackup(workspace, name);
  writeFileSync(dir(workspace, RESTORE_MARKER), `${JSON.stringify({ name })}\n`);
  return {
    name,
    message:
      'The backup is ready. Restart SAM to finish: your current data is backed up first, then replaced.',
  };
}

/**
 * Puts a staged backup in place, before the database is opened. The current database is
 * backed up first ("before-restore"), so nothing is lost. Returns the restored backup's name.
 */
export function applyPendingRestore(workspace: Workspace, now = new Date()): string | null {
  const name = pendingRestore(workspace);
  if (name === null) return null;
  rmSync(dir(workspace, RESTORE_MARKER));
  const source = checkBackup(workspace, name);
  const target = workspace.path(DATABASE_FILE);
  if (existsSync(target)) {
    const current = openDatabase(target);
    try {
      writeBackup(current, workspace, 'before_restore', now);
    } finally {
      current.close();
    }
  }
  for (const extra of ['-wal', '-shm']) rmSync(`${target}${extra}`, { force: true });
  copyFileSync(source, target);
  copyNewFiles(dir(workspace, 'files'), workspace.path('files'));
  return name;
}
