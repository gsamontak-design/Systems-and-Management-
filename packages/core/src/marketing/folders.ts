import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';

/**
 * Folders for emails, forms and landing pages: one set of names for all three, so everything
 * for a season can sit together. A folder only sorts; moving something never changes it, and
 * deleting a folder leaves what was in it without one.
 */
export const FOLDER_KINDS = ['email', 'form', 'page'] as const;
export type FolderKind = (typeof FOLDER_KINDS)[number];
const TABLES = { email: 'email_templates', form: 'forms', page: 'landing_pages' } as const;

export interface MarketingFolder {
  id: string;
  name: string;
  /** How many things of this kind are in it, and of every kind. */
  count: number;
  total: number;
}

const nameSchema = z.string().trim().min(1).max(60);

const SELECT = (kind: FolderKind) => `SELECT f.id, f.name,
    (SELECT count(*) FROM ${TABLES[kind]} x WHERE x.folder_id = f.id) AS count,
    ${FOLDER_KINDS.map((k) => `(SELECT count(*) FROM ${TABLES[k]} x WHERE x.folder_id = f.id)`).join(' + ')} AS total
  FROM marketing_folders f`;

/** The folders, and which one each thing of this kind is in. */
export function listFolders(
  ctx: Ctx,
  kind: FolderKind,
): { folders: MarketingFolder[]; placed: Record<string, string> } {
  const rows = ctx.db
    .prepare(`SELECT id, folder_id FROM ${TABLES[kind]} WHERE folder_id IS NOT NULL`)
    .all() as { id: string; folder_id: string }[];
  return {
    folders: ctx.db.prepare(`${SELECT(kind)} ORDER BY f.name`).all() as MarketingFolder[],
    placed: Object.fromEntries(rows.map((r) => [r.id, r.folder_id])),
  };
}

function assertFolder(ctx: Ctx, id: string): void {
  if (ctx.db.prepare('SELECT 1 FROM marketing_folders WHERE id = ?').get(id) === undefined) {
    throw notFound('Folder', id);
  }
}

function freeName(ctx: Ctx, name: unknown, selfId = ''): string {
  const v = parseInput(nameSchema, name, 'folder name');
  const taken = ctx.db.prepare('SELECT 1 FROM marketing_folders WHERE name = ? AND id <> ?');
  if (taken.get(v, selfId) !== undefined) {
    throw new SamError('CONFLICT', `There is already a folder called "${v}"`);
  }
  return v;
}

export function createFolder(ctx: Ctx, name: unknown): { id: string; name: string } {
  const v = freeName(ctx, name);
  const id = ctx.newId();
  ctx.db
    .prepare('INSERT INTO marketing_folders (id, name, created_at) VALUES (?, ?, ?)')
    .run(id, v, timestamp(ctx));
  return { id, name: v };
}

export function renameFolder(ctx: Ctx, id: string, name: unknown): { id: string; name: string } {
  assertFolder(ctx, id);
  const v = freeName(ctx, name, id);
  ctx.db.prepare('UPDATE marketing_folders SET name = ? WHERE id = ?').run(v, id);
  return { id, name: v };
}

export function deleteFolder(ctx: Ctx, id: string): void {
  assertFolder(ctx, id);
  ctx.db.prepare('DELETE FROM marketing_folders WHERE id = ?').run(id);
}

/** Puts something in a folder, or takes it out with null. */
export function moveToFolder(
  ctx: Ctx,
  kind: FolderKind,
  id: string,
  folderId: string | null,
): void {
  if (folderId !== null) assertFolder(ctx, folderId);
  const done = ctx.db
    .prepare(`UPDATE ${TABLES[kind]} SET folder_id = ? WHERE id = ?`)
    .run(folderId, id);
  if (done.changes === 0) throw notFound('It', id);
}
