import { describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../src/db/database.js';
import {
  checksum,
  migrateDown,
  migrateUp,
  migrationStatus,
  validateMigrations,
  type Migration,
} from '../src/db/migrate.js';
import { migrations as shipped } from '../src/db/migrations/index.js';
import { isSamError, type SamError } from '../src/errors.js';

const mA: Migration = {
  version: 1,
  name: 'a',
  up: 'CREATE TABLE a (id INTEGER PRIMARY KEY);',
  down: 'DROP TABLE a;',
};
const mB: Migration = {
  version: 2,
  name: 'b',
  up: 'CREATE TABLE b (id INTEGER PRIMARY KEY);',
  down: 'DROP TABLE b;',
};
const mC: Migration = {
  version: 3,
  name: 'c',
  up: 'ALTER TABLE a ADD COLUMN note TEXT;',
  down: 'ALTER TABLE a DROP COLUMN note;',
};
const sample: Migration[] = [mA, mB, mC];

function expectSamError(fn: () => unknown, code: string, messagePart: string): void {
  try {
    fn();
  } catch (error) {
    expect(isSamError(error)).toBe(true);
    expect((error as SamError).code).toBe(code);
    expect((error as SamError).message).toContain(messagePart);
    return;
  }
  expect.unreachable('expected an error');
}

function tables(db: Db): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
      name: string;
    }[]
  ).map((r) => r.name);
}

const fixedNow = () => new Date('2026-12-03T00:00:00.000Z');

describe('validateMigrations', () => {
  it('accepts the shipped migrations', () => {
    expect(() => {
      validateMigrations(shipped);
    }).not.toThrow();
  });

  it.each([
    ['a gap in versions', [mA, mC]],
    ['not starting at 1', [mB]],
    ['a bad name', [{ ...mA, name: 'Bad Name' }]],
    ['empty up SQL', [{ ...mA, up: '  ' }]],
    ['empty down SQL', [{ ...mA, down: '' }]],
  ])('rejects %s', (_label, list) => {
    expect(() => {
      validateMigrations(list);
    }).toThrow(expect.objectContaining({ code: 'MIGRATION_INVALID' }));
  });
});

describe('migrateUp / migrateDown', () => {
  it('applies all pending migrations in order and records them', () => {
    const db = openDatabase(':memory:');
    expect(migrateUp(db, sample, { now: fixedNow })).toEqual([1, 2, 3]);
    expect(tables(db)).toEqual(['a', 'b', 'schema_migrations']);
    const rows = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
    expect(rows).toEqual(
      sample.map((m) => ({
        version: m.version,
        name: m.name,
        checksum: checksum(m),
        applied_at: '2026-12-03T00:00:00.000Z',
      })),
    );
    expect(migrationStatus(db, sample)).toEqual({ current: 3, latest: 3, pending: [] });
  });

  it('is idempotent', () => {
    const db = openDatabase(':memory:');
    migrateUp(db, sample);
    expect(migrateUp(db, sample)).toEqual([]);
  });

  it('stops at a target version and resumes later', () => {
    const db = openDatabase(':memory:');
    expect(migrateUp(db, sample, { target: 1 })).toEqual([1]);
    expect(migrationStatus(db, sample)).toEqual({ current: 1, latest: 3, pending: [2, 3] });
    expect(migrateUp(db, sample)).toEqual([2, 3]);
  });

  it('rolls back newest first and round-trips cleanly', () => {
    const db = openDatabase(':memory:');
    migrateUp(db, sample);
    expect(migrateDown(db, sample, 1)).toEqual([3, 2]);
    expect(tables(db)).toEqual(['a', 'schema_migrations']);
    expect(migrateDown(db, sample, 0)).toEqual([1]);
    expect(tables(db)).toEqual(['schema_migrations']);
    expect(migrateUp(db, sample)).toEqual([1, 2, 3]);
  });

  it('round-trips every shipped migration', () => {
    const db = openDatabase(':memory:');
    migrateUp(db, shipped);
    migrateDown(db, shipped, 0);
    expect(tables(db)).toEqual(['schema_migrations']);
    migrateUp(db, shipped);
    expect(migrationStatus(db, shipped).pending).toEqual([]);
  });

  it('rejects out-of-range targets', () => {
    const db = openDatabase(':memory:');
    migrateUp(db, sample, { target: 2 });
    expect(() => migrateUp(db, sample, { target: 4 })).toThrow(
      expect.objectContaining({ code: 'MIGRATION_INVALID' }),
    );
    expect(() => migrateUp(db, sample, { target: -1 })).toThrow(
      expect.objectContaining({ code: 'MIGRATION_INVALID' }),
    );
    expect(() => migrateDown(db, sample, 3)).toThrow(
      expect.objectContaining({ code: 'MIGRATION_INVALID' }),
    );
  });

  it('rolls back a failing migration completely and keeps earlier ones', () => {
    const db = openDatabase(':memory:');
    const broken: Migration[] = [
      mA,
      {
        version: 2,
        name: 'broken',
        up: 'CREATE TABLE z (x); SELECT * FROM nope;',
        down: 'DROP TABLE z;',
      },
    ];
    expect(() => migrateUp(db, broken)).toThrow(
      expect.objectContaining({ code: 'MIGRATION_FAILED' }),
    );
    expect(tables(db)).toEqual(['a', 'schema_migrations']);
    expect(migrationStatus(db, broken).current).toBe(1);
  });

  it('reports a failing down migration', () => {
    const db = openDatabase(':memory:');
    const badDown: Migration[] = [{ ...mA, down: 'DROP TABLE nope;' }];
    migrateUp(db, badDown);
    expect(() => migrateDown(db, badDown, 0)).toThrow(
      expect.objectContaining({ code: 'MIGRATION_FAILED' }),
    );
    expect(migrationStatus(db, badDown).current).toBe(1);
  });

  it('refuses to run when an applied migration was edited', () => {
    const db = openDatabase(':memory:');
    migrateUp(db, sample);
    const edited = sample.map((m) => (m.version === 2 ? { ...m, up: `${m.up} -- edited` } : m));
    expect(() => migrateUp(db, edited)).toThrow(
      expect.objectContaining({ code: 'MIGRATION_CHECKSUM_MISMATCH' }),
    );
    const renamed = sample.map((m) => (m.version === 1 ? { ...m, name: 'renamed' } : m));
    expect(() => migrationStatus(db, renamed)).toThrow(
      expect.objectContaining({ code: 'MIGRATION_CHECKSUM_MISMATCH' }),
    );
  });

  it('refuses a database newer than the app', () => {
    const db = openDatabase(':memory:');
    migrateUp(db, sample);
    expectSamError(() => migrateUp(db, sample.slice(0, 2)), 'MIGRATION_INVALID', 'newer');
  });

  it('refuses a history with gaps', () => {
    const db = openDatabase(':memory:');
    migrateUp(db, sample);
    db.prepare('DELETE FROM schema_migrations WHERE version = 2').run();
    expectSamError(() => migrationStatus(db, sample), 'MIGRATION_INVALID', 'gap');
  });
});
