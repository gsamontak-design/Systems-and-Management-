import { existsSync, readdirSync, rmSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { applyPendingRestore, backupNow, stageRestore } from '../src/config/backups.js';
import { initWorkspace, openWorkspaceDatabase, type Workspace } from '../src/config/workspace.js';
import { createCompany } from '../src/crm/companies.js';
import { createContact } from '../src/crm/contacts.js';
import { createCtx, type Ctx } from '../src/crm/context.js';
import { createDeal } from '../src/crm/deals.js';
import {
  attachFile,
  canDeleteFile,
  deleteFile,
  getFile,
  listFiles,
  MAX_FILE_BYTES,
  readRecordFile,
  safeFileName,
} from '../src/crm/files.js';
import { eraseContact, exportContactData } from '../src/crm/privacy.js';
import { companyTimeline, contactTimeline, dealTimeline } from '../src/events/events.js';
import { createTicket } from '../src/service/tickets.js';
import { actorFor, createFirstOwner, createUser } from '../src/team/users.js';
import { makeCtx, tempDir } from './helpers.js';

const PW = 'correct horse battery';
const b64 = (text: string) => Buffer.from(text).toString('base64');

function setup(): { ws: Workspace; ctx: Ctx; sam: Ctx; kim: Ctx; lee: Ctx } {
  const ws = initWorkspace(tempDir('files'), { name: 'Shop' });
  let ms = Date.parse('2026-12-03T09:30:00.000Z');
  const ctx = createCtx(openWorkspaceDatabase(ws), {
    now: () => new Date((ms += 1000)),
  });
  const owner = createFirstOwner(ctx, { email: 'sam@bloom.example', name: 'Sam', password: PW });
  const sam: Ctx = { ...ctx, actor: actorFor(owner) };
  const staff = (email: string, name: string): Ctx => ({
    ...ctx,
    actor: actorFor(createUser(sam, { email, name, role: 'staff', password: PW })),
  });
  return {
    ws,
    ctx,
    sam,
    kim: staff('kim@bloom.example', 'Kim'),
    lee: staff('lee@bloom.example', 'Lee'),
  };
}

function userOf(ctx: Ctx): { id: string; role: 'owner' | 'staff' } {
  const row = ctx.db.prepare('SELECT id, role FROM users WHERE id = ?').get(ctx.actor?.id) as {
    id: string;
    role: 'owner' | 'staff';
  };
  return row;
}

describe('files on records', () => {
  it('attaches to contacts, companies, deals and tickets, lists, reads and records events', () => {
    const { ws, kim } = setup();
    const ann = createContact(kim, { email: 'ann@lee.example' });
    const co = createCompany(kim, { name: 'Lee Studio' });
    const deal = createDeal(kim, { name: 'Shop fit-out' });
    const ticket = createTicket(kim, { subject: 'Broken vase', contactId: ann.id });
    const lone = createTicket(kim, { subject: 'No customer' });

    const f = attachFile(kim, ws, {
      recordType: 'contact',
      recordId: ann.id,
      name: '../../etc/pass"wd.txt',
      data: b64('hello'),
    });
    expect(f).toMatchObject({
      name: 'passwd.txt',
      sizeBytes: 5,
      recordType: 'contact',
      recordId: ann.id,
      uploadedByName: 'Kim',
    });
    expect(readRecordFile(kim, ws, f.id).bytes.toString()).toBe('hello');
    // Stored under a random name, never the name it came with.
    expect(readdirSync(ws.path('files'))).toHaveLength(1);
    expect(readdirSync(ws.path('files'))[0]).not.toContain('passwd');

    attachFile(kim, ws, {
      recordType: 'company',
      recordId: co.id,
      name: 'logo.png',
      data: b64('p'),
    });
    attachFile(kim, ws, {
      recordType: 'deal',
      recordId: deal.id,
      name: 'contract.pdf',
      data: b64('c'),
    });
    attachFile(kim, ws, {
      recordType: 'ticket',
      recordId: ticket.id,
      name: 'photo.jpg',
      data: b64('j'),
    });
    attachFile(kim, ws, { recordType: 'ticket', recordId: lone.id, name: 'x.txt', data: b64('x') });

    expect(listFiles(kim, 'deal', deal.id).map((x) => x.name)).toEqual(['contract.pdf']);
    expect(listFiles(kim, 'ticket', ticket.id).map((x) => x.recordType)).toEqual(['ticket']);
    expect(listFiles(kim, 'company', co.id)).toHaveLength(1);
    const added = (items: { type: string }[]) => items.filter((e) => e.type === 'file.added');
    // The contact's timeline shows their file and the one on their ticket.
    expect(added(contactTimeline(kim, ann.id).items)).toHaveLength(2);
    expect(added(companyTimeline(kim, co.id).items)).toHaveLength(1);
    expect(added(dealTimeline(kim, deal.id).items)).toHaveLength(1);
  });

  it('refuses empty, too large, non-base64 files and unknown records', () => {
    const { ws, kim } = setup();
    const ann = createContact(kim, { email: 'ann@lee.example' });
    const on = { recordType: 'contact' as const, recordId: ann.id, name: 'a.txt' };
    expect(() => attachFile(kim, ws, { ...on, data: '' })).toThrow(/empty/);
    expect(() => attachFile(kim, ws, { ...on, data: '==' })).toThrow(/empty/);
    expect(() => attachFile(kim, ws, { ...on, data: 'not base64!' })).toThrow(/base64/);
    const big = Buffer.alloc(MAX_FILE_BYTES + 1).toString('base64');
    expect(() => attachFile(kim, ws, { ...on, data: big })).toThrow(/10 MB/);
    const justOver = Buffer.alloc(MAX_FILE_BYTES + 1)
      .toString('base64')
      .slice(0, -4);
    expect(() => attachFile(kim, ws, { ...on, data: `${justOver}AAAA` })).toThrow(/10 MB/);
    expect(() => attachFile(kim, ws, { ...on, recordId: 'nope', data: b64('x') })).toThrow(
      /not found/i,
    );
    expect(() =>
      attachFile(kim, ws, { ...on, recordType: 'invoice' as 'deal', data: b64('x') }),
    ).toThrow();
    expect(() => listFiles(kim, 'deal', 'nope')).toThrow(/not found/i);
    expect(() => listFiles(kim, 'bad' as 'deal', ann.id)).toThrow(/record type/);
    expect(() => getFile(kim, 'nope')).toThrow(/not found/i);
    // Nothing was left behind in the files folder.
    expect(readdirSync(ws.path('files'))).toEqual([]);
    // Exactly 10 MB is fine.
    const max = Buffer.alloc(MAX_FILE_BYTES, 1).toString('base64');
    expect(attachFile(kim, ws, { ...on, data: max }).sizeBytes).toBe(MAX_FILE_BYTES);
  });

  it('lets the uploader, owners and admins delete a file; not other staff', () => {
    const { ws, sam, kim, lee } = setup();
    const ann = createContact(kim, { email: 'ann@lee.example' });
    const on = { recordType: 'contact' as const, recordId: ann.id, data: b64('x') };
    const a = attachFile(kim, ws, { ...on, name: 'a.txt' });
    const b = attachFile(kim, ws, { ...on, name: 'b.txt' });
    expect(canDeleteFile(a, userOf(lee))).toBe(false);
    expect(() => {
      deleteFile(lee, ws, a.id, userOf(lee));
    }).toThrow(/Only the person who added/);
    deleteFile(kim, ws, a.id, userOf(kim));
    deleteFile(sam, ws, b.id, userOf(sam));
    expect(listFiles(kim, 'contact', ann.id)).toEqual([]);
    expect(readdirSync(ws.path('files'))).toEqual([]);
    expect(() => {
      deleteFile(sam, ws, a.id, userOf(sam));
    }).toThrow(/not found/i);
  });

  it('says so when the bytes are missing from the files folder', () => {
    const { ws, kim } = setup();
    const ann = createContact(kim, { email: 'ann@lee.example' });
    const f = attachFile(kim, ws, {
      recordType: 'contact',
      recordId: ann.id,
      name: 'a.txt',
      data: b64('x'),
    });
    for (const name of readdirSync(ws.path('files'))) rmSync(ws.path('files', name));
    expect(() => readRecordFile(kim, ws, f.id)).toThrow(/missing/);
  });

  it('are backed up and put back by a restore', () => {
    const { ws, ctx, kim } = setup();
    const ann = createContact(kim, { email: 'ann@lee.example' });
    const f = attachFile(kim, ws, {
      recordType: 'contact',
      recordId: ann.id,
      name: 'a.txt',
      data: b64('kept'),
    });
    const backup = backupNow(ctx, ws);
    expect(readdirSync(ws.path('backups', 'files'))).toHaveLength(1);
    deleteFile(kim, ws, f.id, userOf(kim));
    expect(readdirSync(ws.path('files'))).toEqual([]);
    stageRestore(ws, backup.name);
    ctx.db.close();
    applyPendingRestore(ws);
    const again = createCtx(openWorkspaceDatabase(ws));
    expect(readRecordFile(again, ws, f.id).bytes.toString()).toBe('kept');
    again.db.close();
  });

  it('come with a privacy export and go with an erasure, backup copies included', () => {
    const { ws, ctx, kim } = setup();
    const ann = createContact(kim, { email: 'ann@lee.example' });
    const bo = createContact(kim, { email: 'bo@chen.example' });
    const ticket = createTicket(kim, { subject: 'Broken vase', contactId: ann.id });
    attachFile(kim, ws, {
      recordType: 'contact',
      recordId: ann.id,
      name: 'id.txt',
      data: b64('me'),
    });
    attachFile(kim, ws, {
      recordType: 'ticket',
      recordId: ticket.id,
      name: 't.txt',
      data: b64('t'),
    });
    const keep = attachFile(kim, ws, {
      recordType: 'contact',
      recordId: bo.id,
      name: 'bo.txt',
      data: b64('bo'),
    });
    const files = exportContactData(kim, ann.id, ws).files as { name: string; data: string }[];
    expect(files.map((x) => [x.name, Buffer.from(x.data, 'base64').toString()])).toEqual([
      ['id.txt', 'me'],
      ['t.txt', 't'],
    ]);
    // Without the workspace the list comes without contents.
    expect(exportContactData(kim, ann.id).files).toEqual([
      expect.objectContaining({ name: 'id.txt', data: null }),
      expect.objectContaining({ name: 't.txt', data: null }),
    ]);
    backupNow(ctx, ws);
    expect(readdirSync(ws.path('backups', 'files'))).toHaveLength(3);
    // Outside the SAM app (no workspace) a person with files cannot be erased.
    expect(() => eraseContact(kim, ann.id, 'ann@lee.example')).toThrow(/SAM app/);
    eraseContact(kim, ann.id, 'ann@lee.example', ws);
    expect(readdirSync(ws.path('files'))).toHaveLength(1);
    expect(readdirSync(ws.path('backups', 'files'))).toHaveLength(1);
    expect(readRecordFile(kim, ws, keep.id).bytes.toString()).toBe('bo');
    // Someone without files is erased without a workspace too.
    const cy = createContact(kim, { email: 'cy@example.com' });
    expect(eraseContact(kim, cy.id, 'cy@example.com')).toEqual({ erased: true });
  });
});

describe('safeFileName', () => {
  it('keeps only a safe last part of the name', () => {
    expect(safeFileName('C:\\Users\\ann\\report.pdf')).toBe('report.pdf');
    expect(safeFileName('a/b/../c.txt')).toBe('c.txt');
    expect(safeFileName('...hidden')).toBe('hidden');
    expect(safeFileName('bad<>:"|?*\u0000\u0007name.txt')).toBe('badname.txt');
    expect(safeFileName('  lots   of\tspace .txt ')).toBe('lots of space .txt');
    expect(safeFileName('')).toBe('file');
    expect(safeFileName('../')).toBe('file');
    const long = `${'x'.repeat(300)}.pdf`;
    expect(safeFileName(long)).toHaveLength(200);
    expect(safeFileName(long).endsWith('.pdf')).toBe(true);
    expect(safeFileName('y'.repeat(300))).toHaveLength(200);
  });

  it('works on an in-memory database for listing', () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@lee.example' });
    expect(listFiles(ctx, 'contact', ann.id)).toEqual([]);
  });
});
