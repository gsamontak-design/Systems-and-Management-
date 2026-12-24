import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  actorFor,
  applyPendingRestore,
  backupNow,
  copyAwayNow,
  createContact,
  createCtx,
  createFirstOwner,
  createUser,
  dataLockStatus,
  DATABASE_FILE,
  fileState,
  initWorkspace,
  listBackups,
  listContacts,
  listNotifications,
  lockBackups,
  openDatabase,
  openWorkspaceDatabase,
  saveAwayBackup,
  setFileKey,
  showRecoveryCode,
  stageRestore,
  tellAboutRecoveryCode,
  unlockWithCode,
  unlockWithStore,
  type KeyStore,
  type Workspace,
} from '../src/index.js';
import { tempDir } from './helpers.js';

const PW = 'correct horse battery';
afterEach(() => {
  setFileKey(null);
});

/** A stand-in Keychain. */
function keychain(start: string | null = null): KeyStore & { key: string | null } {
  const s = {
    key: start,
    read: () => s.key,
    add: (k: string) => {
      s.key = k;
    },
  };
  return s;
}
const refuses: KeyStore = {
  read: () => {
    throw new Error('The Keychain said no');
  },
  add: () => undefined,
};

/** A workspace from before the lock, with a customer and a backup. */
function before() {
  const ws = initWorkspace(tempDir('lock'), { name: 'Bloom' });
  const ctx = createCtx(openWorkspaceDatabase(ws));
  createContact(ctx, { firstName: 'Zebedee', email: 'zebedee@garden.example' });
  ctx.db.exec(
    `CREATE TABLE odd (id TEXT PRIMARY KEY, v TEXT); INSERT INTO odd VALUES ('a', 'x'), ('b', 'y'), ('c', 'z');
     DELETE FROM odd WHERE id = 'b'`,
  );
  backupNow(ctx, ws);
  return { ws, ctx, file: ws.path(DATABASE_FILE) };
}
/** Every file in the data and backups folders that shows the customer to anyone. */
const readable = (ws: Workspace) =>
  ['data', 'backups'].flatMap((d) =>
    readdirSync(ws.path(d))
      .map((n) => ws.path(d, n))
      .filter((f) => statSync(f).isFile() && readFileSync(f).includes('zebedee@garden')),
  );

describe('the lock on the data file', () => {
  it('locks what is there and its backups, and nothing in it changes', () => {
    const { ws, ctx, file } = before();
    ctx.db.close();
    expect(readable(ws)).toHaveLength(2);
    const store = keychain();
    expect(unlockWithStore(file, store)).toBe(store.key);
    const db = openWorkspaceDatabase(ws);
    const locked = createCtx(db);
    expect(dataLockStatus(locked)).toEqual({ locked: true, codeShown: false });
    expect(listContacts(locked).items).toMatchObject([{ firstName: 'Zebedee' }]);
    // The numbers of the rows stay, gaps too: the search index points at them.
    expect(db.prepare('SELECT rowid, id FROM odd').raw().all()).toEqual([
      [1, 'a'],
      [3, 'c'],
    ]);
    createContact(locked, { firstName: 'New', email: 'new-zebedee@garden.example' });
    mkdirSync(ws.path('backups', 'mine'));
    mkdirSync(ws.path('backups', 'files'), { recursive: true });
    const mine = ws.path('backups', 'mine', 'sam.sqlite');
    copyFileSync(ws.path('backups', listBackups(ws)[0]?.name ?? ''), mine);
    const attached = ws.path('backups', 'files', 'a.sqlite');
    copyFileSync(mine, attached);
    lockBackups(ws);
    expect([fileState(mine), fileState(attached)]).toEqual(['locked', 'plain']);
    backupNow({ ...locked, now: () => new Date(Date.now() + 5000) }, ws);
    expect(listBackups(ws)).toHaveLength(2);
    expect(readable(ws)).toEqual([]);
    expect(readdirSync(ws.path('data')).filter((n) => n.includes('locking'))).toEqual([]);
    db.close();
    // Opens again with the key, and with nothing else.
    expect(unlockWithStore(file, store)).toBe(store.key);
    openWorkspaceDatabase(ws).close();
    setFileKey(null);
    expect(() => openDatabase(file)).toThrow('Could not open database');
    expect(() => stageRestore(ws, listBackups(ws)[0]?.name ?? '')).toThrow('another computer');
  });

  it('locks a new workspace from its first moment', () => {
    const ws = initWorkspace(tempDir('lock'), { name: 'New' });
    unlockWithStore(ws.path(DATABASE_FILE), keychain());
    openWorkspaceDatabase(ws).close();
    expect(fileState(ws.path(DATABASE_FILE))).toBe('locked');
  });

  it('waits while another program has the data open, and loses nothing', () => {
    const { ws, ctx, file } = before();
    unlockWithStore(file, keychain());
    const db = openWorkspaceDatabase(ws);
    expect(dataLockStatus(createCtx(db)).locked).toBe(false);
    createContact(ctx, { firstName: 'Late' });
    expect(listContacts(createCtx(db)).items).toHaveLength(2);
    db.close();
    ctx.db.close();
    const again = createCtx(openWorkspaceDatabase(ws));
    expect(dataLockStatus(again).locked).toBe(true);
    expect(listContacts(again).items).toHaveLength(2);
    again.db.close();
  });

  it('stays as it was when the Keychain says no before the data is locked', () => {
    const { ws, ctx, file } = before();
    ctx.db.close();
    expect(unlockWithStore(file, refuses)).toBeNull();
    const again = createCtx(openWorkspaceDatabase(ws));
    expect(dataLockStatus(again).locked).toBe(false);
    tellAboutRecoveryCode(again);
    expect(listContacts(again).items).toHaveLength(1);
    again.db.close();
  });

  it('opens with the recovery code when the Keychain is lost, and never makes a new key', () => {
    const { ws, ctx, file } = before();
    const user = createFirstOwner(ctx, { email: 'sam@bloom.example', name: 'Sam', password: PW });
    const kim = createUser(ctx, {
      email: 'k@bloom.example',
      name: 'K',
      role: 'admin',
      password: PW,
    });
    ctx.db.close();
    const key = unlockWithStore(file, keychain()) ?? '';
    const open = createCtx(openWorkspaceDatabase(ws));
    tellAboutRecoveryCode(open);
    tellAboutRecoveryCode(open);
    expect(listNotifications(open, user.id).items).toMatchObject([
      {
        type: 'data.locked',
        text: expect.stringContaining('Write down the recovery code') as string,
      },
    ]);
    const as = { ...open, actor: actorFor(user) };
    expect(() => showRecoveryCode(open, kim, PW, key)).toThrow('Only an owner');
    expect(() => showRecoveryCode(as, user, 'wrong', key)).toThrow('password is not right');
    const code = showRecoveryCode(as, user, PW, key);
    expect(code).toMatch(/^([0-9a-f]{4} ){15}[0-9a-f]{4}$/);
    expect(dataLockStatus(open).codeShown).toBe(true);
    open.db.close();
    setFileKey(null);

    const fresh = keychain();
    expect(unlockWithStore(file, fresh)).toBeNull();
    expect(fresh.key).toBeNull();
    expect(unlockWithStore(file, keychain('ab'.repeat(32)))).toBeNull();
    expect(unlockWithStore(file, refuses)).toBeNull();
    expect(unlockWithCode(file, fresh, 'abc')).toBeNull();
    expect(unlockWithCode(file, fresh, 'ab'.repeat(32))).toBeNull();
    expect(fresh.key).toBeNull();
    expect(unlockWithCode(file, refuses, code)).toBe(key);
    expect(unlockWithCode(file, fresh, ` ${code.toUpperCase()}\n`)).toBe(key);
    expect(fresh.key).toBe(key);
    const back = createCtx(openWorkspaceDatabase(ws));
    expect(listContacts(back).items).toHaveLength(1);
    back.db.close();
  });

  it('puts back a backup from before the lock, and locks that too', () => {
    const { ws, ctx, file } = before();
    ctx.db.close();
    unlockWithStore(file, keychain());
    const now = createCtx(openWorkspaceDatabase(ws));
    createContact(now, { firstName: 'Later' });
    stageRestore(ws, listBackups(ws)[0]?.name ?? '');
    now.db.close();
    const back = createCtx(openWorkspaceDatabase(ws, { restore: true }));
    expect(listContacts(back).items).toHaveLength(1);
    expect(dataLockStatus(back).locked).toBe(true);
    // And a locked one: the data from just before.
    const latest = listBackups(ws).find((b) => b.kind === 'before_restore');
    stageRestore(ws, latest?.name ?? '');
    back.db.close();
    expect(applyPendingRestore(ws, new Date(Date.now() + 5000))).toBe(latest?.name);
    const again = createCtx(openWorkspaceDatabase(ws));
    expect(listContacts(again).items).toHaveLength(2);
    again.db.close();
  });

  it('leaves copies for another place without this Mac’s lock, so another Mac can open them', () => {
    const { ws, ctx, file } = before();
    ctx.db.close();
    unlockWithStore(file, keychain());
    const open = createCtx(openWorkspaceDatabase(ws));
    const drive = tempDir('drive');
    saveAwayBackup(open, ws, { folder: drive, every: 'day' });
    copyAwayNow(open, ws);
    open.db.close();
    setFileKey(null);
    const folder = readdirSync(drive)[0] ?? '';
    const copy = readdirSync(join(drive, folder)).find((n) => n.endsWith('.sqlite')) ?? '';
    const there = openDatabase(join(drive, folder, copy), { readonly: true });
    expect(there.prepare('SELECT count(*) FROM contacts').pluck().get()).toBe(1);
    there.close();
  });
});
