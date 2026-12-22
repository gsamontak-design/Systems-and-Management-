import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { openDatabase, type Db } from '../src/db/database.js';
import { migrateUp } from '../src/db/migrate.js';
import { migrations } from '../src/db/migrations/index.js';
import { createCtx, type Ctx } from '../src/crm/context.js';
import { createIdGenerator } from '../src/util/ids.js';
/**
 * A fresh scratch folder under the repo's .test-data folder. The name deliberately contains
 * spaces and ends with a space, like Sam's SSD volume ("Samsung 990 1TB "), so path quoting
 * bugs show up in tests.
 */
export function tempDir(label = 'case'): string {
  const base = process.env.SAM_TEST_DATA_DIR;
  if (base === undefined) {
    throw new Error('SAM_TEST_DATA_DIR is not set; run tests through vitest');
  }
  return mkdtempSync(join(base, `${label} with spaces `));
}

export interface TestCtx extends Ctx {
  /** Moves the fixed test clock forward. */
  advance: (ms: number) => void;
}

/** One migrated database per test file; each test gets its own copy, which is much quicker. */
let migrated: Buffer | undefined;
function migratedDatabase(): Db {
  if (migrated === undefined) {
    const first = openDatabase(':memory:');
    migrateUp(first, migrations);
    migrated = first.serialize();
    first.close();
  }
  const db = new Database(migrated);
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  return db;
}

/** A fully migrated in-memory database with a controllable clock. */
export function makeCtx(): TestCtx {
  const db = migratedDatabase();
  let ms = Date.parse('2026-12-03T00:00:00.000Z');
  const ctx = createCtx(db, {
    now: () => new Date(ms),
    newId: createIdGenerator({ now: () => ms }),
  });
  return {
    ...ctx,
    advance: (delta: number) => {
      ms += delta;
    },
  };
}
