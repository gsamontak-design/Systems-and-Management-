import { z } from 'zod';
import type { Workspace } from '../config/workspace.js';
import { timestamp, type Ctx } from '../crm/context.js';
import {
  fileData,
  getFile,
  readRecordFile,
  readStoredFile,
  removeStoredFile,
  safeFileName,
  storeFile,
} from '../crm/files.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { clearContentApproval } from '../marketing/contentApprovals.js';
import { getTemplate } from './templates.js';

/**
 * Files that go with emails: some belong to a saved email and go with every send, others are
 * picked from the person's own files for one email.
 */
const MB = 1024 * 1024;
/** Mail providers refuse messages over about 20 to 25 MB, and sending makes files a third larger. */
export const MAX_EMAIL_FILES_BYTES = 15 * MB;
/** A saved email can go to thousands of people, so its files are kept small. */
export const MAX_TEMPLATE_FILES_BYTES = 5 * MB;

export interface TemplateFile {
  id: string;
  name: string;
  sizeBytes: number;
}

interface Row {
  id: string;
  template_id: string;
  name: string;
  stored_as: string;
  size_bytes: number;
}

const rowsOf = (ctx: Ctx, templateId: string) =>
  ctx.db
    .prepare('SELECT * FROM template_files WHERE template_id = ? ORDER BY created_at, id')
    .all(templateId) as Row[];

export function templateFiles(ctx: Ctx, templateId: string): TemplateFile[] {
  getTemplate(ctx, templateId);
  return rowsOf(ctx, templateId).map((r) => ({ id: r.id, name: r.name, sizeBytes: r.size_bytes }));
}

/** The email changed, so an admin's yes to the old one no longer counts. */
function changed(ctx: Ctx, templateId: string): void {
  ctx.db
    .prepare('UPDATE email_templates SET updated_at = ? WHERE id = ?')
    .run(timestamp(ctx), templateId);
  clearContentApproval(ctx, 'email', templateId);
}

const addSchema = z
  .object({ templateId: z.string().min(1), name: z.string().max(1000), data: fileData })
  .strict();

export function addTemplateFile(ctx: Ctx, workspace: Workspace, input: unknown): TemplateFile[] {
  const v = parseInput(addSchema, input, 'file');
  const bytes = Buffer.from(v.data, 'base64');
  if (bytes.length === 0) throw new SamError('VALIDATION', 'The file is empty');
  const used = templateFiles(ctx, v.templateId).reduce((n, f) => n + f.sizeBytes, 0);
  if (used + bytes.length > MAX_TEMPLATE_FILES_BYTES) {
    throw new SamError(
      'VALIDATION',
      'The files on one email can be 5 MB together. For a bigger file, put a link to it in the email.',
    );
  }
  const storedAs = storeFile(workspace, bytes);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO template_files (id, template_id, name, stored_as, size_bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(ctx.newId(), v.templateId, safeFileName(v.name), storedAs, bytes.length, timestamp(ctx));
    changed(ctx, v.templateId);
  })();
  return templateFiles(ctx, v.templateId);
}

export function removeTemplateFile(ctx: Ctx, workspace: Workspace, id: string): TemplateFile[] {
  const row = ctx.db.prepare('SELECT * FROM template_files WHERE id = ?').get(id) as
    Row | undefined;
  if (row === undefined) throw notFound('File', id);
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM template_files WHERE id = ?').run(id);
    changed(ctx, row.template_id);
  })();
  removeStoredFile(workspace, row);
  return templateFiles(ctx, row.template_id);
}

/** Call before deleting a saved email; the answer removes its files' bytes afterwards. */
export function templateFileRemover(
  ctx: Ctx,
  workspace: Workspace | undefined,
  templateId: string,
): () => void {
  const rows = workspace === undefined ? [] : rowsOf(ctx, templateId);
  return () => {
    for (const row of rows) if (workspace !== undefined) removeStoredFile(workspace, row);
  };
}

export interface EmailFile {
  filename: string;
  content: Buffer;
}

/** The files for one email: the saved email's own, and those picked from the person's files. */
export function emailFiles(
  ctx: Ctx,
  workspace: Workspace | undefined,
  input: { templateId: string; contactId: string; fileIds?: readonly string[] | undefined },
): EmailFile[] {
  const own = rowsOf(ctx, input.templateId);
  const picked = [...new Set(input.fileIds ?? [])].map((id) => getFile(ctx, id));
  if (own.length + picked.length === 0) return [];
  if (workspace === undefined) {
    throw new SamError('CONFLICT', 'Emails with files can only be sent from the SAM app');
  }
  // One customer's file must never go to another by mistake.
  if (picked.some((f) => f.recordType !== 'contact' || f.recordId !== input.contactId)) {
    throw new SamError('VALIDATION', "Pick files from this person's own files");
  }
  const total = [...own.map((r) => r.size_bytes), ...picked.map((f) => f.sizeBytes)].reduce(
    (a, b) => a + b,
  );
  if (total > MAX_EMAIL_FILES_BYTES) {
    throw new SamError(
      'VALIDATION',
      'The files are larger than 15 MB together, and many mailboxes refuse that. Send fewer, or share a big one by link.',
    );
  }
  return [
    ...own.map((r) => ({ filename: r.name, content: readStoredFile(workspace, r) })),
    ...picked.map((f) => ({
      filename: f.name,
      content: readRecordFile(ctx, workspace, f.id).bytes,
    })),
  ];
}
