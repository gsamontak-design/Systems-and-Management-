import { createHash } from 'node:crypto';
import { SamError } from '../errors.js';
import type { Db } from './database.js';

/**
 * A schema change. `up` and `down` are plain SQL so the checksum of what ran is stable.
 * Versions start at 1 and have no gaps.
 */
export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly up: string;
  readonly down: string;
}

export interface MigrationStatus {
  current: number;
  latest: number;
  pending: number[];
}

interface AppliedRow {
  version: number;
  name: string;
  checksum: string;
}

const NAME_PATTERN = /^[a-z0-9_]+$/;

export function checksum(migration: Migration): string {
  return createHash('sha256').update(migration.up).digest('hex');
}

export function validateMigrations(migrations: readonly Migration[]): void {
  migrations.forEach((m, index) => {
    const expected = index + 1;
    if (m.version !== expected) {
      throw new SamError(
        'MIGRATION_INVALID',
        `Migration at position ${index} has version ${m.version}; expected ${expected}`,
      );
    }
    if (!NAME_PATTERN.test(m.name)) {
      throw new SamError('MIGRATION_INVALID', `Migration ${m.version} has an invalid name`);
    }
    if (m.up.trim() === '' || m.down.trim() === '') {
      throw new SamError('MIGRATION_INVALID', `Migration ${m.version} needs both up and down SQL`);
    }
  });
}

function ensureTable(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL
  ) STRICT`);
}

function applied(db: Db): AppliedRow[] {
  return db
    .prepare('SELECT version, name, checksum FROM schema_migrations ORDER BY version')
    .all() as AppliedRow[];
}

/** Confirms the database's history matches this app's migrations exactly. Returns the current version. */
function verifyHistory(db: Db, migrations: readonly Migration[]): number {
  validateMigrations(migrations);
  ensureTable(db);
  const rows = applied(db);
  rows.forEach((row, index) => {
    const known = migrations[row.version - 1];
    if (row.version !== index + 1) {
      throw new SamError(
        'MIGRATION_INVALID',
        `Database migration history has a gap at ${row.version}`,
      );
    }
    if (known === undefined) {
      throw new SamError(
        'MIGRATION_INVALID',
        'This data was last used by a newer SAM, so this older one leaves it alone. Your data is safe. Install the newer SAM again to open it.',
        { details: { newerData: true } },
      );
    }
    if (known.name !== row.name || checksum(known) !== row.checksum) {
      throw new SamError(
        'MIGRATION_CHECKSUM_MISMATCH',
        `Migration ${row.version} (${row.name}) was changed after it was applied`,
      );
    }
  });
  return rows.length;
}

function resolveTarget(target: number | undefined, latest: number): number {
  const t = target ?? latest;
  if (!Number.isInteger(t) || t < 0 || t > latest) {
    throw new SamError('MIGRATION_INVALID', `Target version ${t} is outside 0..${latest}`);
  }
  return t;
}

export function migrationStatus(db: Db, migrations: readonly Migration[]): MigrationStatus {
  const current = verifyHistory(db, migrations);
  return {
    current,
    latest: migrations.length,
    pending: migrations.slice(current).map((m) => m.version),
  };
}

/** Applies pending migrations up to `target` (default: latest). Each runs in its own transaction. */
export function migrateUp(
  db: Db,
  migrations: readonly Migration[],
  options: { target?: number; now?: () => Date } = {},
): number[] {
  const current = verifyHistory(db, migrations);
  const target = resolveTarget(options.target, migrations.length);
  const now = options.now ?? (() => new Date());
  const insert = db.prepare(
    'INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
  );
  const done: number[] = [];
  for (const m of migrations.slice(current, target)) {
    try {
      db.transaction(() => {
        db.exec(m.up);
        insert.run(m.version, m.name, checksum(m), now().toISOString());
      })();
    } catch (cause) {
      throw new SamError('MIGRATION_FAILED', `Migration ${m.version} (${m.name}) failed`, {
        cause,
      });
    }
    done.push(m.version);
  }
  return done;
}

/** Reverts applied migrations down to `target` (0 = empty schema), newest first. */
export function migrateDown(db: Db, migrations: readonly Migration[], target: number): number[] {
  const current = verifyHistory(db, migrations);
  const to = resolveTarget(target, current);
  const remove = db.prepare('DELETE FROM schema_migrations WHERE version = ?');
  const done: number[] = [];
  for (const m of migrations.slice(to, current).reverse()) {
    try {
      db.transaction(() => {
        db.exec(m.down);
        remove.run(m.version);
      })();
    } catch (cause) {
      throw new SamError(
        'MIGRATION_FAILED',
        `Reverting migration ${m.version} (${m.name}) failed`,
        {
          cause,
        },
      );
    }
    done.push(m.version);
  }
  return done;
}
