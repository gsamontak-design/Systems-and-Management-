import { z } from 'zod';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { getSettings } from '../settings/settings.js';
import { fieldValues, fillFields } from './templates.js';

/**
 * Snippets (like HubSpot snippets and Salesforce quick text): short bits of text the team
 * writes once and drops into ticket answers, texts and chat replies. {{firstName}} and the
 * other personal fields are filled in for the person being answered. Words written by
 * people, never by the AI.
 */
const snippetSchema = z
  .object({
    /** A short name to find it by, e.g. "opening-hours". */
    shortcut: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'use lower-case letters, numbers and dashes'),
    body: z.string().trim().min(1).max(5000),
  })
  .strict();
export type SnippetInput = z.input<typeof snippetSchema>;

export interface Snippet {
  id: string;
  shortcut: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string;
  shortcut: string;
  body: string;
  created_at: string;
  updated_at: string;
}

const fromRow = (r: Row): Snippet => ({
  id: r.id,
  shortcut: r.shortcut,
  body: r.body,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export function listSnippets(ctx: Ctx): Snippet[] {
  return (ctx.db.prepare('SELECT * FROM snippets ORDER BY shortcut').all() as Row[]).map(fromRow);
}

export function getSnippet(ctx: Ctx, idOrShortcut: string): Snippet {
  const row = ctx.db
    .prepare('SELECT * FROM snippets WHERE id = ? OR shortcut = ?')
    .get(idOrShortcut, idOrShortcut) as Row | undefined;
  if (row === undefined) throw notFound('Snippet', idOrShortcut);
  return fromRow(row);
}

function clash(ctx: Ctx, shortcut: string, except = ''): void {
  if (
    ctx.db.prepare('SELECT 1 FROM snippets WHERE shortcut = ? AND id <> ?').get(shortcut, except)
  ) {
    throw new SamError('CONFLICT', `There is already a snippet called "${shortcut}"`);
  }
}

export function createSnippet(ctx: Ctx, input: SnippetInput): Snippet {
  const v = parseInput(snippetSchema, input, 'snippet');
  clash(ctx, v.shortcut);
  const id = ctx.newId();
  const now = timestamp(ctx);
  ctx.db
    .prepare(
      'INSERT INTO snippets (id, shortcut, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(id, v.shortcut, v.body, now, now);
  return getSnippet(ctx, id);
}

export function updateSnippet(ctx: Ctx, id: string, input: SnippetInput): Snippet {
  const old = getSnippet(ctx, id);
  const v = parseInput(snippetSchema, input, 'snippet');
  clash(ctx, v.shortcut, old.id);
  ctx.db
    .prepare('UPDATE snippets SET shortcut = ?, body = ?, updated_at = ? WHERE id = ?')
    .run(v.shortcut, v.body, timestamp(ctx), old.id);
  return getSnippet(ctx, old.id);
}

export function deleteSnippet(ctx: Ctx, id: string): void {
  ctx.db.prepare('DELETE FROM snippets WHERE id = ?').run(getSnippet(ctx, id).id);
}

/** The snippet's text, with personal fields filled in for the contact (if there is one). */
export function fillSnippet(ctx: Ctx, idOrShortcut: string, contactId?: string | null): string {
  const s = getSnippet(ctx, idOrShortcut);
  const business = getSettings(ctx)?.businessName ?? '';
  const values =
    contactId === undefined || contactId === null
      ? { 'business.name': business }
      : fieldValues(ctx, getContact(ctx, contactId), business);
  return fillFields(s.body, values).trim();
}
