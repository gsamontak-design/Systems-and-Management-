import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { clearContentApproval } from '../marketing/contentApprovals.js';
import { assertKnownTags } from './templates.js';

/**
 * Pieces of an email written once and used in many, such as a footer or an offer. An email
 * only points at the block (`:: saved <id>`) and takes its text when it is sent, so a change
 * reaches every email that isn't sent yet and never one that is.
 */
export interface SavedBlock {
  id: string;
  name: string;
  body: string;
  /** The saved emails that use it. */
  usedBy: { id: string; name: string }[];
  updatedAt: string;
}

interface Row {
  id: string;
  name: string;
  body: string;
  updated_at: string;
}

const input = z
  .object({
    name: z.string().trim().min(1).max(100),
    body: z
      .string()
      .trim()
      .min(1)
      .max(20_000)
      .refine((b) => !/^:: saved /m.test(b), 'can’t contain another saved block')
      .refine(
        (b) => !/^%(?:%|\?) /m.test(b),
        'can’t set the page colours or who sees it; set those in each email',
      ),
  })
  .strict();
export type SavedBlockInput = z.input<typeof input>;

function usedBy(ctx: Ctx, id: string): SavedBlock['usedBy'] {
  return ctx.db
    .prepare(
      `SELECT id, name FROM email_templates
       WHERE instr(char(10) || body || char(10), char(10) || ':: saved ' || ? || char(10)) > 0
       ORDER BY name`,
    )
    .all(id) as SavedBlock['usedBy'];
}

const fromRow = (ctx: Ctx, r: Row): SavedBlock => ({
  id: r.id,
  name: r.name,
  body: r.body,
  usedBy: usedBy(ctx, r.id),
  updatedAt: r.updated_at,
});

export function listSavedBlocks(ctx: Ctx): SavedBlock[] {
  return (ctx.db.prepare('SELECT * FROM email_saved_blocks ORDER BY name').all() as Row[]).map(
    (r) => fromRow(ctx, r),
  );
}

function getBlock(ctx: Ctx, id: string): SavedBlock {
  const row = ctx.db.prepare('SELECT * FROM email_saved_blocks WHERE id = ?').get(id) as
    Row | undefined;
  if (row === undefined) throw notFound('Saved block', id);
  return fromRow(ctx, row);
}

function assertFree(ctx: Ctx, name: string, id: string): void {
  if (
    ctx.db.prepare('SELECT 1 FROM email_saved_blocks WHERE name = ? AND id <> ?').get(name, id) !==
    undefined
  ) {
    throw new SamError('CONFLICT', `There is already a saved block called "${name}"`);
  }
}

export function createSavedBlock(ctx: Ctx, given: SavedBlockInput): SavedBlock {
  const v = parseInput(input, given, 'saved block');
  assertKnownTags(ctx, '', v.body);
  assertFree(ctx, v.name, '');
  const id = ctx.newId();
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      'INSERT INTO email_saved_blocks (id, name, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(id, v.name, v.body, at, at);
  return getBlock(ctx, id);
}

/** Changes a block everywhere it is used. Emails that use it need a new yes, where asked for. */
export function updateSavedBlock(ctx: Ctx, id: string, given: SavedBlockInput): SavedBlock {
  const v = parseInput(input, given, 'saved block');
  const now = getBlock(ctx, id);
  assertKnownTags(ctx, '', v.body);
  assertFree(ctx, v.name, id);
  ctx.db.transaction(() => {
    ctx.db
      .prepare('UPDATE email_saved_blocks SET name = ?, body = ?, updated_at = ? WHERE id = ?')
      .run(v.name, v.body, timestamp(ctx), id);
    if (v.body === now.body) return;
    // Those emails have changed too, so an open approval of the old words can't go through.
    const touch = ctx.db.prepare('UPDATE email_templates SET updated_at = ? WHERE id = ?');
    for (const t of now.usedBy) {
      touch.run(timestamp(ctx), t.id);
      clearContentApproval(ctx, 'email', t.id);
    }
  })();
  return getBlock(ctx, id);
}

export function deleteSavedBlock(ctx: Ctx, id: string): void {
  const { usedBy: emails } = getBlock(ctx, id);
  if (emails.length > 0) {
    const names = emails.slice(0, 3).map((e) => `"${e.name}"`);
    throw new SamError(
      'CONFLICT',
      `Used in ${names.join(', ')}${emails.length > 3 ? ` and ${String(emails.length - 3)} more` : ''}. Take it out there first`,
    );
  }
  ctx.db.prepare('DELETE FROM email_saved_blocks WHERE id = ?').run(id);
}
