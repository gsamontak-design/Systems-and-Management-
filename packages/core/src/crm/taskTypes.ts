import { z } from 'zod';
import type { Ctx } from './context.js';
import { parseInput } from './validation.js';

/** The kinds of task the team uses, such as a visit or paperwork. Kept in workspace_meta. */
export const DEFAULT_TASK_TYPES = ['Call', 'Email', 'Visit', 'Paperwork'];
const KEY = 'task_types';
const listSchema = z.array(z.string().trim().min(1).max(40)).max(50);

export function getTaskTypes(ctx: Ctx): string[] {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row === undefined ? DEFAULT_TASK_TYPES : (JSON.parse(row.value) as string[]);
}

/** Tasks that already have a type taken off the list keep it. */
export function saveTaskTypes(ctx: Ctx, input: unknown): string[] {
  const types = [...new Set(parseInput(listSchema, input, 'task types'))];
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(types));
  return types;
}
