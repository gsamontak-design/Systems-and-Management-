import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { can, getUser } from '../team/users.js';
import { hideNumbers } from './private.js';
import type { AiTool, PreparedWrite } from './tools.js';

/**
 * Facts and preferences the AI is told with every question ("We are closed on Mondays").
 * Only a person saves one: typed on the AI control screen, or suggested by the AI in the
 * chat and saved when an owner or admin presses "Do it". Nothing a customer writes can
 * become one by itself (see `saidByUser` and the `remember` tool).
 */
export interface AiMemory {
  id: string;
  text: string;
  /** The AI suggested it in a chat and a person said OK. */
  suggested: boolean;
  savedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/** They are read with every question, so the list stays short. */
export const MAX_MEMORIES = 30;

interface Row {
  id: string;
  text: string;
  suggested: number;
  saved_by: string | null;
  created_at: string;
  updated_at: string;
}
const fromRow = (r: Row): AiMemory => ({
  id: r.id,
  text: r.text,
  suggested: r.suggested === 1,
  savedBy: r.saved_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const line = z
  .string()
  .trim()
  .min(3, 'write a few words')
  .max(200, 'keep it under 200 characters')
  .transform((t) => hideNumbers(t.replace(/\s+/g, ' ')));

export function listMemories(ctx: Ctx): AiMemory[] {
  return (ctx.db.prepare('SELECT * FROM ai_memories ORDER BY created_at, id').all() as Row[]).map(
    fromRow,
  );
}

/** Saves something to remember, or changes one (`id`). */
export function saveMemory(
  ctx: Ctx,
  input: { id?: string; text: string; suggested?: boolean },
): AiMemory {
  const text = parseInput(line, input.text, 'thing to remember');
  const same = ctx.db.prepare('SELECT id FROM ai_memories WHERE text = ?').get(text) as
    { id: string } | undefined;
  if (same !== undefined && same.id !== input.id) {
    throw new SamError('CONFLICT', 'The AI already remembers that');
  }
  const at = timestamp(ctx);
  const by = ctx.actor?.name ?? null;
  const id = input.id ?? ctx.newId();
  if (input.id === undefined) {
    if (listMemories(ctx).length >= MAX_MEMORIES) {
      throw new SamError(
        'CONFLICT',
        `The AI can remember ${String(MAX_MEMORIES)} things. Delete one you no longer need first.`,
      );
    }
    ctx.db
      .prepare(
        `INSERT INTO ai_memories (id, text, suggested, saved_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, text, input.suggested === true ? 1 : 0, by, at, at);
  } else {
    const done = ctx.db
      .prepare('UPDATE ai_memories SET text = ?, saved_by = ?, updated_at = ? WHERE id = ?')
      .run(text, by, at, id);
    if (done.changes === 0) throw notFound('Memory', id);
  }
  return fromRow(ctx.db.prepare('SELECT * FROM ai_memories WHERE id = ?').get(id) as Row);
}

export function deleteMemory(ctx: Ctx, id: string): void {
  if (ctx.db.prepare('DELETE FROM ai_memories WHERE id = ?').run(id).changes === 0)
    throw notFound('Memory', id);
}

/** What the AI is told, or '' when there is nothing to remember. */
export function memoryNote(ctx: Ctx): string {
  const all = listMemories(ctx);
  return all.length === 0
    ? ''
    : `The owner asked you to remember:\n${all.map((m) => `- ${m.text}`).join('\n')}`;
}

/**
 * Whether a suggested memory is the user's own: no word in it may come only from records
 * (a customer's message, name or note) read in this chat.
 */
export function saidByUser(memory: string, said: string, data: readonly string[]): boolean {
  const mine = said.toLowerCase();
  return memory
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .every((w) => w.length < 4 || mine.includes(w) || !data.some((d) => d.includes(w)));
}

const rememberParams = z.object({ text: z.string().trim().min(3).max(200) }).strict();

/** Lets the AI suggest something to remember. Like every change, a person must press OK. */
export const rememberTool: AiTool = {
  name: 'remember',
  description:
    'Suggest something to remember for all later chats, when the user says "remember that..." about how the business works or what they prefer. In their own words, never from records. A job to do is create_task; something about one customer is add_note.',
  kind: 'write',
  params: rememberParams,
  run: (ctx, p): PreparedWrite => {
    const { text } = p as z.output<typeof rememberParams>;
    const { actor } = ctx;
    if (actor?.kind === 'user' && actor.id !== null && !can(getUser(ctx, actor.id), 'configure')) {
      throw new SamError('FORBIDDEN', 'Only an owner or admin can choose what the AI remembers');
    }
    return {
      summary: `Remember for every chat: “${text}”`,
      apply: (c) => saveMemory(c, { text, suggested: true }).id,
    };
  },
};
