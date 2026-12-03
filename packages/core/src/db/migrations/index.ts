import type { Migration } from '../migrate.js';

/**
 * SAM's schema history. Never edit a migration after it ships: add a new one instead.
 * The checksum check refuses to open a database whose history doesn't match.
 */
export const migrations: readonly Migration[] = [
  {
    version: 1,
    name: 'workspace_meta',
    up: `CREATE TABLE workspace_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;`,
    down: 'DROP TABLE workspace_meta;',
  },
];
