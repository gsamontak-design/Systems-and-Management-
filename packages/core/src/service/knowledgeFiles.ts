import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { parseCsv } from '../util/csv.js';
import { searchWords } from './knowledge.js';

/**
 * Files the local AI can answer from, next to the help articles: price lists, policies,
 * notes. Each is cut into passages, and only the passages that match a question are given to
 * the AI, always as data and never as instructions.
 *
 * A file is for the team only, or OK for customers. Whoever searches has to say who will
 * read the answer, so a team file can't end up in one meant for a customer.
 */
export const FILE_AUDIENCES = ['team', 'customers'] as const;
export type FileAudience = (typeof FILE_AUDIENCES)[number];

export interface KnowledgeFile {
  id: string;
  name: string;
  audience: FileAudience;
  sizeBytes: number;
  createdAt: string;
}

export const MAX_KNOWLEDGE_BYTES = 500 * 1024;
const MAX_FILES = 200;
const PASSAGE = 1200;

const fileInput = z
  .object({
    name: z.string().trim().min(1).max(200),
    /** The file's text. */
    data: z.string(),
    audience: z.enum(FILE_AUDIENCES),
  })
  .strict();

/** Each line of a CSV with its column names, so a passage makes sense on its own. */
function csvLines(text: string): string[] {
  const [header = [], ...rows] = parseCsv(text);
  return rows.map((r) =>
    r
      .map((v, i) => (v.trim() === '' ? '' : `${header[i] ?? ''}: ${v.trim()}`))
      .filter((c) => c !== '')
      .join('; '),
  );
}

/** Joins lines into passages of about PASSAGE characters, cutting lines longer than that. */
function passages(lines: string[]): string[] {
  const out: string[] = [];
  let now = '';
  for (const line of lines.flatMap((l) => l.match(/[\s\S]{1,1200}/g) ?? [''])) {
    if (now.length + line.length > PASSAGE) {
      out.push(now);
      now = '';
    }
    now += `${line}\n`;
  }
  return [...out, now].map((p) => p.trim()).filter((p) => p !== '');
}

const COLUMNS = 'id, name, audience, size_bytes AS sizeBytes, created_at AS createdAt';

export function listKnowledgeFiles(ctx: Ctx): KnowledgeFile[] {
  return ctx.db
    .prepare(`SELECT ${COLUMNS} FROM knowledge_files ORDER BY name`)
    .all() as KnowledgeFile[];
}

function getFile(ctx: Ctx, id: string): KnowledgeFile {
  const row = ctx.db.prepare(`SELECT ${COLUMNS} FROM knowledge_files WHERE id = ?`).get(id) as
    KnowledgeFile | undefined;
  if (row === undefined) throw notFound('File', id);
  return row;
}

export function addKnowledgeFile(ctx: Ctx, input: z.input<typeof fileInput>): KnowledgeFile {
  const v = parseInput(fileInput, input, 'file');
  const kind = /\.(txt|md|markdown|csv)$/i.exec(v.name)?.[1]?.toLowerCase();
  if (kind === undefined) {
    throw new SamError(
      'VALIDATION',
      'SAM can read text (.txt), Markdown (.md) and CSV files. Save a PDF or Word file as text first.',
    );
  }
  const size = Buffer.byteLength(v.data);
  if (size > MAX_KNOWLEDGE_BYTES) {
    throw new SamError('VALIDATION', 'A file can be at most 500 KB of text');
  }
  if (v.data.includes('\0')) throw new SamError('VALIDATION', 'This is not a text file');
  const parts = passages(kind === 'csv' ? csvLines(v.data) : v.data.split(/\r?\n/));
  if (parts.length === 0) throw new SamError('VALIDATION', 'There is no text in this file');
  const files = listKnowledgeFiles(ctx);
  if (files.some((f) => f.name.toLowerCase() === v.name.toLowerCase())) {
    throw new SamError(
      'CONFLICT',
      `There is already a file called “${v.name}”. Delete it first to put a new one in its place.`,
    );
  }
  if (files.length >= MAX_FILES) {
    throw new SamError('CONFLICT', `There can be at most ${String(MAX_FILES)} files`);
  }
  const id = ctx.newId();
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'INSERT INTO knowledge_files (id, name, audience, size_bytes, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(id, v.name, v.audience, size, timestamp(ctx));
    const add = ctx.db.prepare('INSERT INTO knowledge_passages (file_id, body) VALUES (?, ?)');
    for (const p of parts) add.run(id, p);
  })();
  return getFile(ctx, id);
}

export function setKnowledgeFileAudience(
  ctx: Ctx,
  id: string,
  audience: FileAudience,
): KnowledgeFile {
  const a = parseInput(z.enum(FILE_AUDIENCES), audience, 'choice of who the file is for');
  getFile(ctx, id);
  ctx.db.prepare('UPDATE knowledge_files SET audience = ? WHERE id = ?').run(a, id);
  return getFile(ctx, id);
}

export function deleteKnowledgeFile(ctx: Ctx, id: string): void {
  getFile(ctx, id);
  ctx.db.prepare('DELETE FROM knowledge_files WHERE id = ?').run(id);
}

/** The passages that best match a question, for an answer that `reader` will see. */
export function searchFiles(
  ctx: Ctx,
  text: string,
  reader: FileAudience,
  limit: number,
): { file: string; text: string }[] {
  return searchWords(
    text,
    (q) =>
      ctx.db
        .prepare(
          `SELECT f.name AS file, p.body AS text FROM knowledge_fts
           JOIN knowledge_passages p ON p.id = knowledge_fts.rowid
           JOIN knowledge_files f ON f.id = p.file_id
           WHERE knowledge_fts MATCH ? AND (? = 'team' OR f.audience = 'customers')
           ORDER BY bm25(knowledge_fts) LIMIT ?`,
        )
        .all(q, reader, limit) as { file: string; text: string }[],
  );
}
