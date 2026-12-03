import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DATABASE_FILE,
  MANIFEST_FILE,
  WORKSPACE_DIRS,
  initWorkspace,
  openWorkspace,
  openWorkspaceDatabase,
  resolveWorkspaceRoot,
} from '../src/config/workspace.js';
import { migrateUp } from '../src/db/migrate.js';
import { migrations } from '../src/db/migrations/index.js';
import { openDatabase } from '../src/db/database.js';
import { tempDir } from './helpers.js';

const now = () => new Date('2026-12-03T02:37:00.000Z');

describe('initWorkspace', () => {
  it('creates the folder layout and manifest', () => {
    const root = join(tempDir('ws'), 'Client A');
    const ws = initWorkspace(root, { name: 'Client A', now, id: () => 'ws-1' });
    for (const dir of WORKSPACE_DIRS) {
      expect(existsSync(join(root, dir))).toBe(true);
    }
    expect(ws.manifest).toEqual({
      schemaVersion: 1,
      id: 'ws-1',
      name: 'Client A',
      createdAt: '2026-12-03T02:37:00.000Z',
    });
    expect(JSON.parse(readFileSync(join(root, MANIFEST_FILE), 'utf8'))).toEqual(ws.manifest);
    expect(ws.path('data', 'x')).toBe(join(root, 'data', 'x'));
  });

  it('is idempotent and keeps the original manifest', () => {
    const root = tempDir('ws');
    const first = initWorkspace(root, { name: 'First' });
    const second = initWorkspace(root, { name: 'Second' });
    expect(second.manifest).toEqual(first.manifest);
  });

  it('uses a generated id by default', () => {
    const ws = initWorkspace(tempDir('ws'), { name: 'Default id' });
    expect(ws.manifest.id).toMatch(/^[0-9A-Z]{26}$/);
  });

  it('rejects relative paths, blank names and file paths', () => {
    expect(() => initWorkspace('relative/path', { name: 'x' })).toThrow(
      expect.objectContaining({ code: 'WORKSPACE_INVALID' }),
    );
    expect(() => initWorkspace(tempDir('ws'), { name: '   ' })).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    const file = join(tempDir('ws'), 'afile');
    writeFileSync(file, 'x');
    expect(() => initWorkspace(file, { name: 'x' })).toThrow(
      expect.objectContaining({ code: 'WORKSPACE_INVALID' }),
    );
  });
});

describe('openWorkspace', () => {
  it('restores missing standard folders', () => {
    const root = tempDir('ws');
    initWorkspace(root, { name: 'x' });
    rmSync(join(root, 'logs'), { recursive: true });
    openWorkspace(root);
    expect(existsSync(join(root, 'logs'))).toBe(true);
  });

  it('fails clearly when there is no manifest', () => {
    expect(() => openWorkspace(tempDir('ws'))).toThrow(
      expect.objectContaining({ code: 'WORKSPACE_INVALID' }),
    );
  });

  it('rejects a corrupt or invalid manifest', () => {
    const root = tempDir('ws');
    writeFileSync(join(root, MANIFEST_FILE), '{not json');
    expect(() => openWorkspace(root)).toThrow(
      expect.objectContaining({ code: 'WORKSPACE_INVALID' }),
    );
    writeFileSync(
      join(root, MANIFEST_FILE),
      JSON.stringify({ schemaVersion: 2, id: 'x', name: 'y' }),
    );
    expect(() => openWorkspace(root)).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    writeFileSync(
      join(root, MANIFEST_FILE),
      JSON.stringify({
        schemaVersion: 1,
        id: 'x',
        name: 'y',
        createdAt: now().toISOString(),
        extra: 1,
      }),
    );
    expect(() => openWorkspace(root)).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
  });
});

describe('openWorkspaceDatabase', () => {
  it('creates the database and applies every migration', () => {
    const ws = initWorkspace(tempDir('ws'), { name: 'x' });
    const db = openWorkspaceDatabase(ws);
    expect(existsSync(ws.path(DATABASE_FILE))).toBe(true);
    const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as {
      v: number;
    };
    expect(row.v).toBe(migrations.length);
    db.prepare('INSERT INTO workspace_meta (key, value) VALUES (?, ?)').run('k', 'v');
    db.close();

    const again = openWorkspaceDatabase(ws);
    expect(again.prepare('SELECT value FROM workspace_meta WHERE key = ?').get('k')).toEqual({
      value: 'v',
    });
    again.close();
  });

  it('closes the database and rethrows if migration fails', () => {
    const ws = initWorkspace(tempDir('ws'), { name: 'x' });
    const db = openDatabase(ws.path(DATABASE_FILE));
    migrateUp(db, migrations);
    db.prepare("UPDATE schema_migrations SET checksum = 'tampered' WHERE version = 1").run();
    db.close();
    expect(() => openWorkspaceDatabase(ws)).toThrow(
      expect.objectContaining({ code: 'MIGRATION_CHECKSUM_MISMATCH' }),
    );
  });
});

describe('resolveWorkspaceRoot', () => {
  it('prefers SAM_HOME', () => {
    expect(
      resolveWorkspaceRoot({ SAM_HOME: '/Volumes/Samsung 990 1TB /SAM/workspace' }, '/h', 'darwin'),
    ).toBe('/Volumes/Samsung 990 1TB /SAM/workspace');
  });

  it('rejects a relative SAM_HOME', () => {
    expect(() => resolveWorkspaceRoot({ SAM_HOME: 'rel' }, '/h', 'darwin')).toThrow(
      expect.objectContaining({ code: 'WORKSPACE_INVALID' }),
    );
  });

  it('falls back to each platform default', () => {
    expect(resolveWorkspaceRoot({ SAM_HOME: '' }, '/Users/s', 'darwin')).toBe(
      '/Users/s/Library/Application Support/SAM',
    );
    expect(resolveWorkspaceRoot({}, '/home/s', 'linux')).toBe('/home/s/.local/share/sam');
    expect(resolveWorkspaceRoot({ XDG_DATA_HOME: '/data' }, '/home/s', 'linux')).toBe('/data/sam');
    expect(resolveWorkspaceRoot({ APPDATA: '/appdata' }, '/home/s', 'win32')).toBe(
      join('/appdata', 'SAM'),
    );
    expect(resolveWorkspaceRoot({}, '/home/s', 'win32')).toBe(
      join('/home/s', 'AppData', 'Roaming', 'SAM'),
    );
  });

  it('works with real nested folders containing spaces', () => {
    const root = join(tempDir('ws'), 'Samsung 990 1TB ', 'SAM');
    mkdirSync(root, { recursive: true });
    const ws = initWorkspace(resolveWorkspaceRoot({ SAM_HOME: root }, '/h', 'darwin'), {
      name: 'x',
    });
    const db = openWorkspaceDatabase(ws);
    db.close();
    expect(existsSync(join(root, DATABASE_FILE))).toBe(true);
  });
});
