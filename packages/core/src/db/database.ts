import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import Database from 'better-sqlite3';
import { SamError } from '../errors.js';
import { sha256 } from '../security/secrets.js';

export type Db = Database.Database;

export interface OpenDatabaseOptions {
  readonly?: boolean;
  /** False: no write-ahead log, for work on a copy. */
  log?: boolean;
}

/**
 * The data file and its backups are encrypted (ChaCha20-Poly1305, page by page) with a key made
 * from the one in the Keychain. It is set once when a program starts; every file opened after
 * that is opened, or made, with it.
 */
let fileKey: string | null = null;

/** `master`: the key from the Keychain. Null: new files are not locked. */
export function setFileKey(master: string | null): void {
  fileKey = master === null ? null : `raw:${sha256(`data file:${master}`)}`;
}

const PLAIN = 'SQLite format 3\0';

/**
 * Whether a database file is locked, plain, or not there yet (an empty file counts as that).
 * Never ask about a file this program has open: closing it here would drop SQLite's own locks.
 */
export function fileState(file: string): 'locked' | 'plain' | 'none' {
  if (!existsSync(file)) return 'none';
  const head = Buffer.alloc(16);
  const fd = openSync(file, 'r');
  try {
    if (readSync(fd, head) === 0) return 'none';
  } finally {
    closeSync(fd);
  }
  return head.toString('latin1') === PLAIN ? 'plain' : 'locked';
}

/** What must be the same in a copy: every table's rows and their numbers (search uses those). */
function contents(db: Db): string {
  const tables = db
    .prepare(
      `SELECT name, wr FROM pragma_table_list
       WHERE schema = 'main' AND type IN ('table', 'shadow') AND name <> 'sqlite_schema'
       ORDER BY name`,
    )
    .all() as { name: string; wr: number }[];
  return JSON.stringify(
    tables.map(({ name, wr }) => [
      name,
      db
        .prepare(
          `SELECT count(*), ${wr === 1 ? '0, 0' : 'total(rowid), max(rowid)'} FROM "${name}"`,
        )
        .raw()
        .get(),
    ]),
  );
}

/**
 * Locks a plain database file: works on a copy, checks it from end to end and then swaps it
 * in, so a crash leaves the file as it was. False when it could not be done now, such as when
 * another program has the file open. Nothing in this program may have it open.
 */
export function lockFile(file: string): boolean {
  if (fileKey === null || fileState(file) !== 'plain') return false;
  const copy = `${file}.locking`;
  let db: Db | undefined;
  let made: Db | undefined;
  try {
    rmSync(copy, { force: true });
    db = new Database(file, { timeout: 1000 });
    // Refused while anything else has the file open; also puts the log's changes into the file.
    db.pragma('locking_mode = EXCLUSIVE');
    db.pragma('journal_mode = DELETE');
    // shortcut: the whole file passes through memory, 2 GB at most; copy in parts if one gets there.
    writeFileSync(copy, db.serialize(), { mode: 0o600 });
    made = new Database(copy);
    made.pragma(`rekey = '${fileKey}'`);
    made.close();
    made = new Database(copy, { readonly: true });
    made.pragma(`key = '${fileKey}'`);
    if (
      made.pragma('integrity_check', { simple: true }) !== 'ok' ||
      contents(made) !== contents(db)
    ) {
      return false;
    }
    made.close();
    if (fileState(copy) !== 'locked') return false;
    renameSync(copy, file);
    return true;
  } catch {
    return false;
  } finally {
    made?.close();
    db?.close();
    rmSync(copy, { force: true });
  }
}

/** Takes the lock off a copy that must open on another computer. */
export function unlockCopy(file: string): void {
  if (fileState(file) !== 'locked') return;
  const db = openDatabase(file, { readonly: false, log: false });
  try {
    db.pragma("rekey = ''");
  } finally {
    db.close();
  }
}

const lockedOnes = new WeakSet<Db>();
/** Whether an open database's file is locked. */
export const isLocked = (db: Db): boolean => lockedOnes.has(db);

/** Opens the file and reads from it, so a wrong key or a damaged file fails here, not later. */
function openFile(file: string, readonly: boolean, key: string | null): Db {
  const db = new Database(file, { readonly, fileMustExist: readonly });
  try {
    if (key !== null) db.pragma(`key = '${key}'`);
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    if (key !== null) lockedOnes.add(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Opens a SQLite database with SAM's required settings: foreign keys enforced, write-ahead
 * logging for crash safety, and a busy timeout so short lock waits don't fail.
 */
export function openDatabase(file: string, options: OpenDatabaseOptions = {}): Db {
  const readonly = options.readonly ?? false;
  const key = file === ':memory:' ? null : fileKey;
  let db: Db;
  try {
    try {
      db = openFile(file, readonly, key);
    } catch (error) {
      // Not locked yet, or not with this key.
      if (key === null || (error as { code?: unknown }).code !== 'SQLITE_NOTADB') throw error;
      db = openFile(file, readonly, null);
    }
  } catch (cause) {
    throw new SamError('DB_OPEN_FAILED', `Could not open database at ${file}`, { cause });
  }
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  if (file !== ':memory:' && !readonly && options.log !== false) {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
  }
  if (db.pragma('foreign_keys', { simple: true }) !== 1) {
    db.close();
    throw new SamError('DB_OPEN_FAILED', 'SQLite foreign key enforcement could not be enabled');
  }
  return db;
}
