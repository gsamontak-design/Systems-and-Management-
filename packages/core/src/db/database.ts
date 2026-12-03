import Database from 'better-sqlite3';
import { SamError } from '../errors.js';

export type Db = Database.Database;

export interface OpenDatabaseOptions {
  readonly?: boolean;
}

/**
 * Opens a SQLite database with SAM's required settings: foreign keys enforced, write-ahead
 * logging for crash safety, and a busy timeout so short lock waits don't fail.
 */
export function openDatabase(file: string, options: OpenDatabaseOptions = {}): Db {
  let db: Db;
  try {
    db = new Database(file, {
      readonly: options.readonly ?? false,
      fileMustExist: options.readonly ?? false,
    });
  } catch (cause) {
    throw new SamError('DB_OPEN_FAILED', `Could not open database at ${file}`, { cause });
  }
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  if (file !== ':memory:' && options.readonly !== true) {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
  }
  if (db.pragma('foreign_keys', { simple: true }) !== 1) {
    db.close();
    throw new SamError('DB_OPEN_FAILED', 'SQLite foreign key enforcement could not be enabled');
  }
  return db;
}
