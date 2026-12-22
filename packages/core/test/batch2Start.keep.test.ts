import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  awayBackupStatus,
  bringBackCopy,
  copyAwayIfDue,
  copyAwayNow,
  listAwayCopies,
  placesForCopies,
  saveAwayBackup,
} from '../src/config/awayBackup.js';
import { applyPendingRestore, backupNow, listBackups } from '../src/config/backups.js';
import { initWorkspace, openWorkspaceDatabase, type Workspace } from '../src/config/workspace.js';
import { addNote } from '../src/crm/activities.js';
import { createContact, listContacts } from '../src/crm/contacts.js';
import { createCtx, type Ctx } from '../src/crm/context.js';
import { createDeal } from '../src/crm/deals.js';
import { attachFile } from '../src/crm/files.js';
import {
  getRetention,
  previewRetention,
  retentionIfDue,
  runRetention,
  saveRetention,
  type RetentionRules,
} from '../src/crm/retention.js';
import { recordEvent } from '../src/events/events.js';
import { createInvoice, listInvoices } from '../src/revenue/invoices.js';
import { createTicket, updateTicket } from '../src/service/tickets.js';
import { listAudit } from '../src/team/audit.js';
import { tempDir } from './helpers.js';

// Real copies and slow-on-purpose passphrases: more time on a busy computer.
vi.setConfig({ testTimeout: 30_000 });

const DAY = 86_400_000;
const OFF: RetentionRules = {
  visits: null,
  emails: null,
  runs: null,
  chats: null,
  tickets: null,
  people: null,
};

function start(name = 'Shop'): { ws: Workspace; ctx: Ctx; advance: (ms: number) => void } {
  const ws = initWorkspace(tempDir('keep'), { name });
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
const withFile = (ctx: Ctx, ws: Workspace) => {
  const ann = createContact(ctx, { email: 'ann@lee.example' });
  attachFile(ctx, ws, {
    recordType: 'contact',
    recordId: ann.id,
    name: 'plan.txt',
    data: Buffer.from('the plan').toString('base64'),
  });
  return ann;
};

describe('a safe copy in another place', () => {
  it('checks the folder before it is used', () => {
    const { ws, ctx } = start();
    expect(awayBackupStatus(ctx, ws)).toBeNull();
    expect(copyAwayIfDue(ctx, ws)).toBeNull();
    expect(() => copyAwayNow(ctx, ws)).toThrow('Choose where');
    const save = (folder: string) => () => saveAwayBackup(ctx, ws, { folder, every: 'day' });
    expect(save('Backups')).toThrow('starting with /');
    expect(save('/no/such/drive')).toThrow('plugged in');
    expect(save(ws.root)).toThrow("outside SAM's own folder");
    expect(save(ws.path('backups'))).toThrow("outside SAM's own folder");
    if (process.getuid?.() !== 0) expect(save('/System')).toThrow(/not allowed|find the folder/);
    expect(() =>
      saveAwayBackup(ctx, ws, { folder: tempDir('away'), every: 'day', passphrase: 'short' }),
    ).toThrow('at least 8');
  });

  it('copies on a schedule, checks the copy, and warns when it is old or the drive is gone', () => {
    const { ws, ctx, advance } = start();
    const drive = tempDir('drive');
    withFile(ctx, ws);
    expect(saveAwayBackup(ctx, ws, { folder: drive, every: 'day' })).toMatchObject({
      old: true,
      missing: false,
      locked: false,
      sameDisk: true,
    });
    expect(copyAwayIfDue(ctx, ws)).toMatchObject({ old: false, lastError: null });
    expect(copyAwayIfDue(ctx, ws)).toBeNull();
    expect(listAwayCopies(drive)).toMatchObject([
      { madeAt: '2026-12-03T09:30:00.000Z', locked: false },
    ]);
    expect(readdirSync(join(drive, 'SAM safe copies', 'files'))).toHaveLength(1);

    advance(DAY);
    renameSync(drive, `${drive}gone`);
    expect(() => copyAwayIfDue(ctx, ws)).toThrow('Plug the drive in');
    // Never makes a folder where the drive should be.
    expect(existsSync(drive)).toBe(false);
    expect(awayBackupStatus(ctx, ws)).toMatchObject({ missing: true, old: false, sameDisk: false });
    advance(1.5 * DAY);
    expect(awayBackupStatus(ctx, ws)).toMatchObject({
      missing: true,
      old: true,
      lastGoodAt: '2026-12-03T09:30:00.000Z',
    });
    renameSync(`${drive}gone`, drive);
    expect(copyAwayIfDue(ctx, ws)).toMatchObject({ missing: false, old: false, lastError: null });
    // Keeps the newest 14.
    for (let i = 0; i < 14; i += 1) {
      advance(DAY);
      copyAwayNow(ctx, ws);
    }
    expect(listAwayCopies(drive)).toHaveLength(14);
    // Changing only how often keeps what is known about the last copy.
    expect(saveAwayBackup(ctx, ws, { folder: drive, every: 'week' })).toMatchObject({
      old: false,
      every: 'week',
    });
    expect(saveAwayBackup(ctx, ws, null)).toBeNull();
    expect(listAwayCopies(drive)).toHaveLength(14);
  });

  it('says so when a copy does not arrive whole', () => {
    const { ws, ctx } = start();
    const drive = tempDir('drive');
    withFile(ctx, ws);
    saveAwayBackup(ctx, ws, { folder: drive, every: 'day' });
    copyAwayNow(ctx, ws);
    const files = join(drive, 'SAM safe copies', 'files');
    const [name = ''] = readdirSync(files);
    writeFileSync(join(files, name), 'cut');
    expect(() => copyAwayNow(ctx, ws)).toThrow('did not arrive whole');
    expect(awayBackupStatus(ctx, ws)?.lastError).toContain('plan.txt');
    // The bad one is gone, so the next try copies it again.
    expect(copyAwayNow(ctx, ws)?.lastError).toBeNull();
    // A file standing where the folder should be, as a full or odd drive would fail.
    rmSync(join(drive, 'SAM safe copies'), { recursive: true });
    writeFileSync(join(drive, 'SAM safe copies'), '');
    expect(() => copyAwayNow(ctx, ws)).toThrow('could not be saved');
    expect(() => listAwayCopies(tempDir('none'))).toThrow('no copies made by SAM');
  });

  it.each([null, 'correct horse battery'])('restores in a new SAM, passphrase %s', (passphrase) => {
    const { ws, ctx } = start();
    const drive = tempDir('drive');
    withFile(ctx, ws);
    saveAwayBackup(ctx, ws, { folder: drive, every: 'week', passphrase });
    copyAwayNow(ctx, ws);
    const [copy] = listAwayCopies(drive);
    const inside = join(drive, 'SAM safe copies');
    const bytes = Buffer.concat([
      readFileSync(join(inside, copy?.name ?? '')),
      ...readdirSync(join(inside, 'files')).map((f) => readFileSync(join(inside, 'files', f))),
    ]);
    // Encrypted means nobody can read a customer, or a file, off the drive.
    expect(bytes.includes('ann@lee.example')).toBe(passphrase === null);
    expect(bytes.includes('the plan')).toBe(passphrase === null);
    expect(JSON.stringify(ctx.db.prepare('SELECT * FROM workspace_meta').all())).not.toContain(
      'horse',
    );

    const fresh = start('New Mac');
    const bring =
      (p: string | undefined, name = copy?.name ?? '') =>
      () =>
        bringBackCopy(fresh.ws, { folder: drive, name, passphrase: p });
    expect(bring(undefined, 'sam-copy-none.sqlite')).toThrow('no longer there');
    if (passphrase !== null) {
      expect(bring(undefined)).toThrow('Type the passphrase');
      expect(bring('wrong passphrase')).toThrow('does not open this copy');
    }
    // Picking the inner folder works too.
    bringBackCopy(fresh.ws, {
      folder: inside,
      name: copy?.name ?? '',
      passphrase: passphrase ?? undefined,
    });
    fresh.ctx.db.close();
    applyPendingRestore(fresh.ws);
    const back = createCtx(openWorkspaceDatabase(fresh.ws));
    expect(listContacts(back).items.map((c) => c.email)).toEqual(['ann@lee.example']);
    const [file = ''] = readdirSync(fresh.ws.path('files'));
    expect(readFileSync(fresh.ws.path('files', file), 'utf8')).toBe('the plan');
  });

  it('never falls back to a copy anyone can read when the passphrase is lost', () => {
    const { ws, ctx } = start();
    const drive = tempDir('drive');
    saveAwayBackup(ctx, ws, { folder: drive, every: 'day', passphrase: 'long enough' });
    ctx.db.prepare("DELETE FROM workspace_meta WHERE key = 'away_backup_key'").run();
    expect(() => copyAwayNow(ctx, ws)).toThrow('Type it again');
    saveAwayBackup(ctx, ws, { folder: drive, every: 'day', passphrase: 'long enough' });
    copyAwayNow(ctx, ws);
    const name = listAwayCopies(drive)[0]?.name ?? '';
    writeFileSync(join(drive, 'SAM safe copies', name), 'junk');
    expect(() => bringBackCopy(ws, { folder: drive, name, passphrase: 'long enough' })).toThrow(
      'damaged',
    );
    expect(saveAwayBackup(ctx, ws, { folder: drive, every: 'day', passphrase: null })?.locked).toBe(
      false,
    );
  });

  it('suggests drives and synced folders', () => {
    const home = tempDir('home');
    const volumes = tempDir('volumes');
    expect(placesForCopies(home, join(volumes, 'none'))).toEqual([]);
    mkdirSync(join(volumes, 'My Drive '));
    mkdirSync(join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs'), {
      recursive: true,
    });
    mkdirSync(join(home, 'Library', 'CloudStorage', 'OneDrive'), { recursive: true });
    mkdirSync(join(home, 'Dropbox'));
    expect(placesForCopies(home, volumes).map((p) => p.label)).toEqual([
      'Drive: My Drive',
      'iCloud Drive',
      'Synced folder: OneDrive',
      'Dropbox',
    ]);
  });
});

describe('deleting old data by rule', () => {
  function old() {
    const s = start();
    const { ctx, ws, advance } = s;
    const gone = createContact(ctx, { email: 'old@lead.example', lifecycleStage: 'lead' });
    recordEvent(ctx, { type: 'page.viewed', contactId: gone.id });
    recordEvent(ctx, { type: 'email.opened', contactId: gone.id });
    recordEvent(ctx, { type: 'form.submitted', contactId: gone.id });
    const lines = [{ name: 'Roses', unitPrice: 5, quantity: 1 }];
    const kept = {
      billed: createContact(ctx, { email: 'billed@x.example' }),
      deal: createContact(ctx, { email: 'deal@x.example' }),
      noted: createContact(ctx, { email: 'noted@x.example' }),
      filed: withFile(ctx, ws),
      customer: createContact(ctx, { email: 'customer@x.example', lifecycleStage: 'customer' }),
    };
    createInvoice(ctx, { contactId: kept.billed.id, lines });
    createDeal(ctx, { name: 'D', contactId: kept.deal.id });
    addNote(ctx, { body: 'n', contactId: kept.noted.id });
    const t = createTicket(ctx, { subject: 'Old', body: 'hi' });
    updateTicket(ctx, t.id, { status: 'solved' });
    updateTicket(ctx, t.id, { status: 'closed' });
    createTicket(ctx, { subject: 'Still open' });
    const at = ctx.now().toISOString();
    ctx.db
      .prepare(
        "INSERT INTO chats (id, status, created_at, last_message_at) VALUES ('c1', 'closed', ?, ?), ('c2', 'open', ?, ?)",
      )
      .run(at, at, at, at);
    advance(200 * DAY);
    const active = createContact(ctx, { email: 'new@lead.example' });
    recordEvent(ctx, { type: 'page.viewed', contactId: active.id });
    return { ...s, kept };
  }
  const RULES: RetentionRules = { visits: 6, emails: 6, runs: 6, chats: 6, tickets: 6, people: 6 };

  it('is off to begin with and refuses tiny limits', () => {
    const { ctx, ws } = old();
    expect(getRetention(ctx).rules).toEqual(OFF);
    expect(retentionIfDue(ctx, ws)).toBeNull();
    expect(runRetention(ctx, ws)).toMatchObject({ people: 0, visits: 0 });
    expect(listBackups(ws)).toEqual([]);
    expect(() => saveRetention(ctx, { ...OFF, visits: 1 })).toThrow('at least 3 months');
  });

  it('counts first, backs up, deletes only what it said, and keeps all money', () => {
    const { ctx, ws, kept, advance } = old();
    const counts = { visits: 1, emails: 1, runs: 0, chats: 1, tickets: 1, people: 1 };
    expect(previewRetention(ctx, RULES)).toEqual(counts);
    expect(listContacts(ctx, { limit: 50 }).items).toHaveLength(7);
    saveRetention(ctx, RULES);
    expect(retentionIfDue(ctx, ws)).toEqual(counts);
    expect(listBackups(ws)).toHaveLength(1);
    const left = listContacts(ctx, { limit: 50 }).items.map((c) => c.id);
    expect(left).toHaveLength(6);
    for (const c of Object.values(kept)) expect(left).toContain(c.id);
    expect(listInvoices(ctx)).toHaveLength(1);
    expect(ctx.db.prepare('SELECT subject FROM tickets').pluck().all()).toEqual(['Still open']);
    expect(ctx.db.prepare('SELECT id FROM chats').pluck().all()).toEqual(['c2']);
    const log = listAudit(ctx, { limit: 10 }).items;
    expect(log.map((e) => e.action)).toContain('retention.deleted');
    expect(log.map((e) => e.summary).join()).toContain('erased by the rule for old data');
    // Once a day.
    expect(retentionIfDue(ctx, ws)).toBeNull();
    advance(DAY);
    expect(retentionIfDue(ctx, ws)).toMatchObject({ people: 0 });
  });

  it('uses a backup made in the same second, and deletes nothing without one', () => {
    const { ctx, ws } = old();
    saveRetention(ctx, RULES);
    backupNow(ctx, ws, 'automatic');
    expect(runRetention(ctx, ws).visits).toBe(1);
    const second = old();
    saveRetention(second.ctx, RULES);
    rmSync(second.ws.path('backups'), { recursive: true });
    writeFileSync(second.ws.path('backups'), '');
    expect(() => runRetention(second.ctx, second.ws)).toThrow();
    expect(previewRetention(second.ctx, RULES).visits).toBe(1);
  });
});
