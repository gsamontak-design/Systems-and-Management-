import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { safeFileName } from '../crm/files.js';
import { parseInput } from '../crm/validation.js';
import type { Form } from './forms.js';

/**
 * Files people send with a website form. The relay checks each one, seals it to this app and
 * keeps it until it is collected (see collectFormFiles.ts). Files of an entry that waits for a
 * person stay there too, until that person adds the entry or throws it away.
 */
const incoming = z
  .array(
    z.object({
      key: z.string().max(40),
      id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
      name: z.string().max(1000),
      size: z.number().int().min(0),
    }),
  )
  .max(10);
export type SentFile = z.infer<typeof incoming>[number];

/** The files that really came with an entry. */
export const sentFiles = (raw: unknown): SentFile[] =>
  raw === undefined ? [] : parseInput(incoming, raw, 'files');

/** Answers a file question with the name of its file. Text sent in its place doesn't count. */
export function answerWithFiles(
  form: Form | null,
  fields: Record<string, string>,
  files: readonly SentFile[],
): Record<string, string> {
  const questions = (form?.fields ?? []).filter((f) => f.type === 'file').map((f) => f.key);
  const rest = Object.entries(fields).filter(([k]) => !questions.includes(k));
  const named = files
    .filter((f) => questions.includes(f.key))
    .map((f) => [f.key, safeFileName(f.name)] as const);
  return Object.fromEntries([...rest, ...named]);
}

/** Notes files that wait on the relay: for this contact, or for a person to decide (null). */
export function expectFormFiles(
  ctx: Ctx,
  entry: { formId: string; key: string; at: Date },
  files: readonly SentFile[],
  contactId: string | null,
): void {
  const insert = ctx.db.prepare(
    `INSERT INTO form_files (id, form_id, field_key, entry_key, relay_id, name, size_bytes, status, contact_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(relay_id) DO NOTHING`,
  );
  for (const f of files) {
    insert.run(
      ctx.newId(),
      entry.formId,
      f.key,
      entry.key,
      f.id,
      safeFileName(f.name),
      f.size,
      contactId === null ? 'held' : 'waiting',
      contactId,
      entry.at.toISOString(),
    );
  }
}

/** A person decided about a held entry: its files are collected for the contact, or dropped. */
export function decideFormFiles(ctx: Ctx, entryKey: string, contactId: string | null): void {
  ctx.db
    .prepare(
      "UPDATE form_files SET status = ?, contact_id = ? WHERE entry_key = ? AND status = 'held'",
    )
    .run(contactId === null ? 'dropped' : 'waiting', contactId, entryKey);
}

/** Someone is erased: what still waits for them on the relay is dropped there too. */
export function dropFormFilesOf(ctx: Ctx, contactId: string): void {
  ctx.db
    .prepare(
      `UPDATE form_files SET status = 'dropped', contact_id = NULL, name = 'erased'
       WHERE contact_id = ? AND status = 'waiting'`,
    )
    .run(contactId);
}
