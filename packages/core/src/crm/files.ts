import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { SamError } from '../errors.js';
import type { Workspace } from '../config/workspace.js';
import { recordEvent } from '../events/events.js';
import { randomToken } from '../security/secrets.js';
import { getTicket } from '../service/tickets.js';
import { can, type User } from '../team/users.js';
import { getCompany } from './companies.js';
import { getContact } from './contacts.js';
import { timestamp, type Ctx } from './context.js';
import { getDeal } from './deals.js';
import { notFound, parseInput } from './validation.js';

/**
 * Files attached to records (like HubSpot's and Salesforce's attachments): a contract on a
 * deal, a photo on a ticket. The bytes live in the workspace's `files` folder under a random
 * name, never the name the file came with; the table keeps a safe name to show and download.
 */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Sound and video files may be bigger; SAM can listen to them (calls/listenFile.ts). */
export const MAX_MEDIA_BYTES = 45 * 1024 * 1024;
/** Whether a file is sound or video, by its name. */
export function mediaKind(name: string): 'sound' | 'video' | null {
  if (/\.(m4a|mp3|wav|aac|aiff?|caf|flac)$/i.test(name)) return 'sound';
  return /\.(mp4|m4v|mov)$/i.test(name) ? 'video' : null;
}
export const FILE_RECORDS = ['contact', 'company', 'deal', 'ticket'] as const;
export type FileRecord = (typeof FILE_RECORDS)[number];

export interface RecordFile {
  id: string;
  name: string;
  sizeBytes: number;
  recordType: FileRecord;
  recordId: string;
  /** The team member who added it, or null (added by SAM itself). */
  uploadedBy: string | null;
  uploadedByName: string | null;
  createdAt: string;
}

interface FileRow {
  id: string;
  name: string;
  stored_as: string;
  size_bytes: number;
  contact_id: string | null;
  company_id: string | null;
  deal_id: string | null;
  ticket_id: string | null;
  uploaded_by: string | null;
  uploaded_by_name: string | null;
  created_at: string;
}

/** Which column of a table with files or links names the record. */
export const RECORD_COLUMN: Record<
  FileRecord,
  'contact_id' | 'company_id' | 'deal_id' | 'ticket_id'
> = {
  contact: 'contact_id',
  company: 'company_id',
  deal: 'deal_id',
  ticket: 'ticket_id',
};
/** Random names SAM makes: letters, digits, "-" and "_" only, so never a path. */
const STORED = /^[A-Za-z0-9_-]{20,64}$/;
/** base64 has 4 characters for every 3 bytes. */
const dataUpTo = (bytes: number) =>
  z
    .string()
    .min(1, 'the file is empty')
    .max(Math.ceil(bytes / 3) * 4, `the file is larger than ${String(bytes / 1024 / 1024)} MB`)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/, 'is not base64');

/** A file's bytes as people send them, base64 encoded. */
export const fileData = dataUpTo(MAX_FILE_BYTES);

const attachSchema = z
  .object({
    recordType: z.enum(FILE_RECORDS),
    recordId: z.string().min(1).max(100),
    name: z.string().max(1000),
    data: dataUpTo(MAX_MEDIA_BYTES),
  })
  .strict();
export type AttachFileInput = z.input<typeof attachSchema>;

function fromRow(r: FileRow): RecordFile {
  const recordType = FILE_RECORDS.find((k) => r[RECORD_COLUMN[k]] !== null) ?? 'contact';
  return {
    id: r.id,
    name: r.name,
    sizeBytes: r.size_bytes,
    recordType,
    recordId: r[RECORD_COLUMN[recordType]] ?? '',
    uploadedBy: r.uploaded_by,
    uploadedByName: r.uploaded_by_name,
    createdAt: r.created_at,
  };
}

const SELECT = `SELECT f.*, u.name AS uploaded_by_name FROM files f
  LEFT JOIN users u ON u.id = f.uploaded_by`;

/**
 * A name that is safe to show and to save as: only the last part of any path, no control
 * or reserved characters, no leading dots, at most 200 characters (keeping the extension).
 */
export function safeFileName(raw: string): string {
  const last = raw.split(/[/\\]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex -- removing control characters is the point
  let name = last.replace(/\s+/g, ' ').replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '');
  name = name.trim().replace(/^\.+/, '').trim();
  if (name.length > 200) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : '';
    name = name.slice(0, 200 - ext.length).trimEnd() + ext;
  }
  return name === '' ? 'file' : name;
}

/** Where a file's bytes are: the files folder, or its copy kept for backups. */
function stored(
  workspace: Workspace,
  row: { stored_as: string },
  copy: 'files' | 'backups' = 'files',
): string {
  /* v8 ignore next 3 -- SAM writes only names that match; this guards a tampered database */
  if (!STORED.test(row.stored_as)) {
    throw new SamError('VALIDATION', 'That file has a bad stored name');
  }
  return copy === 'files'
    ? workspace.path('files', row.stored_as)
    : workspace.path('backups', 'files', row.stored_as);
}

/** Saves bytes in the files folder under a random name, which it returns. */
export function storeFile(workspace: Workspace, bytes: Buffer): string {
  const name = randomToken(24);
  writeFileSync(stored(workspace, { stored_as: name }), bytes, { flag: 'wx' });
  return name;
}

export function readStoredFile(
  workspace: Workspace,
  row: { stored_as: string; name: string },
): Buffer {
  const path = stored(workspace, row);
  if (!existsSync(path)) {
    throw new SamError('NOT_FOUND', `The file "${row.name}" is missing from the files folder`);
  }
  return readFileSync(path);
}

export function removeStoredFile(workspace: Workspace, row: { stored_as: string }): void {
  rmSync(stored(workspace, row), { force: true });
}

export function checkRecord(ctx: Ctx, type: FileRecord, id: string): void {
  if (type === 'contact') getContact(ctx, id);
  else if (type === 'company') getCompany(ctx, id);
  else if (type === 'deal') getDeal(ctx, id);
  else getTicket(ctx, id);
}

/** The "file.added" timeline event; a ticket's goes on its customer (if it has one). */
function fileEvent(ctx: Ctx, file: RecordFile): void {
  const properties: Record<string, unknown> = {
    fileId: file.id,
    name: file.name,
    sizeBytes: file.sizeBytes,
  };
  const on =
    file.recordType === 'contact'
      ? { contactId: file.recordId }
      : file.recordType === 'company'
        ? { companyId: file.recordId }
        : file.recordType === 'deal'
          ? { dealId: file.recordId }
          : null;
  if (on !== null) {
    recordEvent(ctx, { type: 'file.added', ...on, source: 'user', properties });
    return;
  }
  const t = getTicket(ctx, file.recordId);
  if (t.contactId === null) return;
  recordEvent(ctx, {
    type: 'file.added',
    contactId: t.contactId,
    source: 'user',
    properties: { ...properties, ticketId: t.id },
  });
}

/** Attaches a file (sent as base64) to a contact, company, deal or ticket. */
export function attachFile(ctx: Ctx, workspace: Workspace, input: AttachFileInput): RecordFile {
  const v = parseInput(attachSchema, input, 'file');
  const bytes = Buffer.from(v.data, 'base64');
  if (bytes.length === 0) throw new SamError('VALIDATION', 'The file is empty');
  if (bytes.length > MAX_FILE_BYTES && mediaKind(v.name) === null) {
    throw new SamError('VALIDATION', 'The file is larger than 10 MB. Attach a smaller one.');
  }
  checkRecord(ctx, v.recordType, v.recordId);
  const row = {
    id: ctx.newId(),
    name: safeFileName(v.name),
    stored_as: storeFile(workspace, bytes),
    size_bytes: bytes.length,
    contact_id: null,
    company_id: null,
    deal_id: null,
    ticket_id: null,
    [RECORD_COLUMN[v.recordType]]: v.recordId,
    uploaded_by: ctx.actor?.kind === 'user' ? ctx.actor.id : null,
    created_at: timestamp(ctx),
  };
  try {
    ctx.db.transaction(() => {
      ctx.db
        .prepare(
          `INSERT INTO files (id, name, stored_as, size_bytes, contact_id, company_id, deal_id,
             ticket_id, uploaded_by, created_at)
           VALUES (@id, @name, @stored_as, @size_bytes, @contact_id, @company_id, @deal_id,
             @ticket_id, @uploaded_by, @created_at)`,
        )
        .run(row);
      fileEvent(ctx, getFile(ctx, row.id));
    })();
  } catch (error) {
    removeStoredFile(workspace, row);
    throw error;
  }
  return getFile(ctx, row.id);
}

function fileRow(ctx: Ctx, id: string): FileRow {
  const row = ctx.db.prepare(`${SELECT} WHERE f.id = ?`).get(id) as FileRow | undefined;
  if (row === undefined) throw notFound('File', id);
  return row;
}

export function getFile(ctx: Ctx, id: string): RecordFile {
  return fromRow(fileRow(ctx, id));
}

/** A record's files, newest first. */
export function listFiles(ctx: Ctx, recordType: FileRecord, recordId: string): RecordFile[] {
  const type = parseInput(z.enum(FILE_RECORDS), recordType, 'record type');
  checkRecord(ctx, type, recordId);
  return (
    ctx.db
      .prepare(`${SELECT} WHERE f.${RECORD_COLUMN[type]} = ? ORDER BY f.created_at DESC, f.id DESC`)
      .all(recordId) as FileRow[]
  ).map(fromRow);
}

/** Links and the customer portal carry files of up to 10 MB. */
export function assertCanShare(file: RecordFile): void {
  if (file.sizeBytes > MAX_FILE_BYTES) {
    throw new SamError('VALIDATION', 'Only files up to 10 MB can be shared');
  }
}

/** Where a file's bytes are, for a program that reads the file itself. */
export const recordFilePath = (ctx: Ctx, workspace: Workspace, id: string): string =>
  stored(workspace, fileRow(ctx, id));

/** A file's details and bytes, for downloading. */
export function readRecordFile(
  ctx: Ctx,
  workspace: Workspace,
  id: string,
): { file: RecordFile; bytes: Buffer } {
  const row = fileRow(ctx, id);
  return { file: fromRow(row), bytes: readStoredFile(workspace, row) };
}

/** Owners and admins may delete any file; others only the files they added. */
export function canDeleteFile(file: RecordFile, by: Pick<User, 'id' | 'role'>): boolean {
  return can(by, 'delete') || file.uploadedBy === by.id;
}

/**
 * Deletes a file. Its copy in the backups stays, so restoring an older backup brings it back
 * (erasing a person removes those copies too; see `eraseFiles`).
 */
export function deleteFile(
  ctx: Ctx,
  workspace: Workspace,
  id: string,
  by: Pick<User, 'id' | 'role'>,
): void {
  const row = fileRow(ctx, id);
  if (!canDeleteFile(fromRow(row), by)) {
    throw new SamError('FORBIDDEN', 'Only the person who added a file, or an admin, can delete it');
  }
  ctx.db.prepare('DELETE FROM files WHERE id = ?').run(id);
  removeStoredFile(workspace, row);
}

/** Every file of a person: on them and on their tickets (for privacy requests). */
function personFiles(ctx: Ctx, contactId: string): FileRow[] {
  return ctx.db
    .prepare(
      `${SELECT} WHERE f.contact_id = ?
         OR f.ticket_id IN (SELECT id FROM tickets WHERE contact_id = ?)
       ORDER BY f.created_at, f.id`,
    )
    .all(contactId, contactId) as FileRow[];
}

/** A person's files with their bytes (base64), for a privacy export. */
export function exportPersonFiles(
  ctx: Ctx,
  workspace: Workspace | undefined,
  contactId: string,
): (RecordFile & { data: string | null })[] {
  return personFiles(ctx, contactId).map((row) => {
    const path = workspace === undefined ? null : stored(workspace, row);
    return {
      ...fromRow(row),
      data: path !== null && existsSync(path) ? readFileSync(path).toString('base64') : null,
    };
  });
}

/**
 * Removes a person's files for good (privacy erasure). Call inside the erasure's transaction:
 * it deletes the records now and returns what deletes the bytes (and the copies kept for
 * backups) once the transaction has finished. Without a workspace (outside the SAM app) it
 * refuses if the person has any files.
 */
export function eraseFiles(
  ctx: Ctx,
  workspace: Workspace | undefined,
  contactId: string,
): () => void {
  const rows = personFiles(ctx, contactId);
  if (rows.length === 0) return () => undefined;
  if (workspace === undefined) {
    throw new SamError('CONFLICT', 'This person has files. Erase them from the SAM app.');
  }
  ctx.db
    .prepare(`DELETE FROM files WHERE id IN (${rows.map(() => '?').join(', ')})`)
    .run(...rows.map((r) => r.id));
  return () => {
    eraseStored(workspace, rows);
  };
}

/** Deletes files' bytes for good, also the copies kept for backups. */
export function eraseStored(workspace: Workspace, rows: { stored_as: string }[]): void {
  for (const row of rows) {
    rmSync(stored(workspace, row), { force: true });
    rmSync(stored(workspace, row, 'backups'), { force: true });
  }
}
