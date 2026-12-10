import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  applyPendingRestore,
  autoBackup,
  backupNow,
  KEEP_AUTOMATIC_BACKUPS,
  listBackups,
  pendingRestore,
  pruneBackups,
  stageRestore,
} from '../src/config/backups.js';
import { initWorkspace, openWorkspaceDatabase, type Workspace } from '../src/config/workspace.js';
import { createContact, listContacts } from '../src/crm/contacts.js';
import { createCtx, type Ctx } from '../src/crm/context.js';
import { openDatabase } from '../src/db/database.js';
import { tempDir } from './helpers.js';

const HOUR = 3_600_000;

function workspace(): { ws: Workspace; ctx: Ctx; advance: (ms: number) => void } {
  const ws = initWorkspace(tempDir('backups'), { name: 'Shop' });
  let ms = Date.parse('2026-12-03T09:30:00.000Z');
  const ctx = createCtx(openWorkspaceDatabase(ws), { now: () => new Date(ms) });
  return {
    ws,
    ctx,
    advance: (d) => {
      ms += d;
    },
  };
}

describe('backups', () => {
  it('backs up now with a UTC time in the name and lists newest first', () => {
    const { ws, ctx, advance } = workspace();
    createContact(ctx, { email: 'ann@example.com' });
    const first = backupNow(ctx, ws);
    expect(first).toMatchObject({
      name: 'sam-manual-2026-12-03T09-30-00Z.sqlite',
      kind: 'manual',
      createdAt: '2026-12-03T09:30:00.000Z',
    });
    expect(first.sizeBytes).toBeGreaterThan(0);
    expect(() => backupNow(ctx, ws)).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    advance(1000);
    backupNow(ctx, ws, 'automatic');
    writeFileSync(ws.path('backups', 'notes.txt'), 'not a backup');
    expect(listBackups(ws).map((b) => b.kind)).toEqual(['automatic', 'manual']);
    // The copy is a complete database.
    const copy = openDatabase(ws.path('backups', first.name), { readonly: true });
    expect(copy.prepare('SELECT count(*) AS n FROM contacts').get()).toEqual({ n: 1 });
    copy.close();
  });

  it('makes the daily backup only when the last one is a day old, keeping the newest 14', () => {
    const { ws, ctx, advance } = workspace();
    expect(autoBackup(ctx, ws)?.kind).toBe('automatic');
    advance(23 * HOUR);
    expect(autoBackup(ctx, ws)).toBeNull();
    advance(HOUR);
    expect(autoBackup(ctx, ws)).not.toBeNull();
    backupNow(ctx, ws); // a manual one, which pruning never touches
    for (let i = 0; i < 20; i += 1) {
      advance(25 * HOUR);
      autoBackup(ctx, ws);
    }
    const all = listBackups(ws);
    expect(all.filter((b) => b.kind === 'automatic')).toHaveLength(KEEP_AUTOMATIC_BACKUPS);
    expect(all.filter((b) => b.kind === 'manual')).toHaveLength(1);
    expect(pruneBackups(ws, 1)).toHaveLength(KEEP_AUTOMATIC_BACKUPS - 1);
  });

  it('restores on the next start: current data backed up first, then replaced, then migrated', () => {
    const { ws, ctx, advance } = workspace();
    createContact(ctx, { email: 'kept@example.com' });
    const backup = backupNow(ctx, ws);
    advance(HOUR);
    createContact(ctx, { email: 'later@example.com' });
    expect(pendingRestore(ws)).toBeNull();
    expect(stageRestore(ws, backup.name).message).toContain('Restart SAM');
    expect(pendingRestore(ws)).toBe(backup.name);
    ctx.db.close();

    // A second program opening the folder never restores.
    openWorkspaceDatabase(ws).close();
    expect(pendingRestore(ws)).toBe(backup.name);

    const db = openWorkspaceDatabase(ws, { restore: true });
    const emails = listContacts(createCtx(db)).items.map((c) => c.email);
    expect(emails).toEqual(['kept@example.com']);
    db.close();
    expect(pendingRestore(ws)).toBeNull();
    const before = listBackups(ws).find((b) => b.kind === 'before_restore');
    expect(before).toBeDefined();
    const saved = openDatabase(ws.path('backups', before?.name ?? ''), { readonly: true });
    expect(saved.prepare('SELECT count(*) AS n FROM contacts').get()).toEqual({ n: 2 });
    saved.close();
    expect(applyPendingRestore(ws)).toBeNull();
  });

  it('refuses names outside the backups folder, damaged files and newer versions', () => {
    const { ws, ctx } = workspace();
    for (const bad of ['../data/sam.sqlite', 'sam.workspace.json', '/etc/passwd', 'x.sqlite']) {
      expect(() => stageRestore(ws, bad)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    }
    expect(() => stageRestore(ws, 'sam-manual-2020-01-01T00-00-00Z.sqlite')).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    mkdirSync(ws.path('backups', 'sam-manual-2020-01-02T00-00-00Z.sqlite'));
    expect(() => stageRestore(ws, 'sam-manual-2020-01-02T00-00-00Z.sqlite')).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    const junk = 'sam-manual-2020-01-03T00-00-00Z.sqlite';
    writeFileSync(ws.path('backups', junk), 'not a database at all, just text '.repeat(200));
    expect(() => stageRestore(ws, junk)).toThrow(/damaged or is not a SAM backup/);
    const empty = 'sam-manual-2020-01-04T00-00-00Z.sqlite';
    openDatabase(ws.path('backups', empty)).close();
    expect(() => stageRestore(ws, empty)).toThrow(/not a SAM backup/);
    const newer = backupNow(ctx, ws);
    const db = openDatabase(ws.path('backups', newer.name));
    db.prepare(
      "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (9999, 'future', 'x', 'now')",
    ).run();
    db.close();
    expect(() => stageRestore(ws, newer.name)).toThrow(/newer version of SAM/);
    expect(pendingRestore(ws)).toBeNull();
    expect(readdirSync(ws.path('backups')).some((n) => n.endsWith('.partial'))).toBe(false);
  });

  it('a staged backup that went missing stops the start once, keeping the current data', () => {
    const { ws, ctx } = workspace();
    createContact(ctx, { email: 'still@example.com' });
    stageRestore(ws, backupNow(ctx, ws).name);
    ctx.db.close();
    writeFileSync(
      ws.path('backups', 'restore-pending.json'),
      '{"name":"sam-manual-2020-01-01T00-00-00Z.sqlite"}',
    );
    expect(() => openWorkspaceDatabase(ws, { restore: true })).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    const db = openWorkspaceDatabase(ws, { restore: true });
    expect(listContacts(createCtx(db)).items).toHaveLength(1);
    db.close();
    expect(existsSync(ws.path('backups', 'restore-pending.json'))).toBe(false);
  });
});
