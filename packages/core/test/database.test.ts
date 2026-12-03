import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database.js';
import { tempDir } from './helpers.js';

describe('openDatabase', () => {
  it('enables foreign keys, WAL and a busy timeout on a file database', () => {
    const file = join(tempDir('db'), 'test.sqlite');
    const db = openDatabase(file);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('busy_timeout', { simple: true })).toBe(5000);
    db.close();
    expect(existsSync(file)).toBe(true);
  });

  it('enforces foreign keys', () => {
    const db = openDatabase(':memory:');
    db.exec(`CREATE TABLE parent (id INTEGER PRIMARY KEY);
      CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id));`);
    expect(() => db.prepare('INSERT INTO child (parent_id) VALUES (99)').run()).toThrow(
      /FOREIGN KEY/,
    );
    db.close();
  });

  it('opens an existing file read-only', () => {
    const file = join(tempDir('db'), 'ro.sqlite');
    openDatabase(file).close();
    const ro = openDatabase(file, { readonly: true });
    expect(() => ro.exec('CREATE TABLE t (x)')).toThrow(/readonly/);
    ro.close();
  });

  it('fails with DB_OPEN_FAILED when the file cannot be opened', () => {
    const missing = join(tempDir('db'), 'missing.sqlite');
    expect(() => openDatabase(missing, { readonly: true })).toThrow(
      expect.objectContaining({ code: 'DB_OPEN_FAILED' }),
    );
    expect(() => openDatabase(join(tempDir('db'), 'no', 'such', 'dir', 'x.sqlite'))).toThrow(
      expect.objectContaining({ code: 'DB_OPEN_FAILED' }),
    );
  });
});
