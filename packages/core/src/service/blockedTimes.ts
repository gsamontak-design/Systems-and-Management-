import { z } from 'zod';
import { hot, timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { selfOrManager } from '../team/workHours.js';

/** Times nobody can book: for one person, or for the whole business. */
export interface BlockedTime {
  id: string;
  /** Null: the whole business. */
  userId: string | null;
  userName: string | null;
  start: string;
  end: string;
  note: string | null;
}

const schema = z
  .object({
    userId: z.string().min(1).nullable(),
    start: z.iso.datetime({ offset: true }),
    end: z.iso.datetime({ offset: true }),
    note: z.string().trim().max(200).nullish(),
  })
  .strict()
  .refine((v) => Date.parse(v.start) < Date.parse(v.end), 'It must end after it starts');

export function blockTime(ctx: Ctx, input: z.input<typeof schema>): BlockedTime {
  const v = parseInput(schema, input, 'blocked time');
  if (v.userId !== null) selfOrManager(ctx, v.userId);
  const id = ctx.newId();
  ctx.db
    .prepare(
      'INSERT INTO blocked_times (id, user_id, starts_at, ends_at, note) VALUES (?, ?, ?, ?, ?)',
    )
    .run(
      id,
      v.userId,
      new Date(v.start).toISOString(),
      new Date(v.end).toISOString(),
      v.note == null || v.note === '' ? null : v.note,
    );
  return get(ctx, id);
}

const SELECT = `SELECT b.id, b.user_id AS userId, u.name AS userName, b.starts_at AS start,
  b.ends_at AS "end", b.note FROM blocked_times b LEFT JOIN users u ON u.id = b.user_id`;

function get(ctx: Ctx, id: string): BlockedTime {
  const row = ctx.db.prepare(`${SELECT} WHERE b.id = ?`).get(id) as BlockedTime | undefined;
  if (row === undefined) throw notFound('Blocked time', id);
  return row;
}

export function unblockTime(ctx: Ctx, id: string): void {
  const { userId } = get(ctx, id);
  if (userId !== null) selfOrManager(ctx, userId);
  ctx.db.prepare('DELETE FROM blocked_times WHERE id = ?').run(id);
}

/** Those not over yet, soonest first. */
export const listBlockedTimes = (ctx: Ctx): BlockedTime[] =>
  ctx.db
    .prepare(`${SELECT} WHERE b.ends_at > ? ORDER BY b.starts_at, b.id`)
    .all(timestamp(ctx)) as BlockedTime[];

/** When the whole business (null) or one person is blocked between two times. */
export const blockedBetween = (
  ctx: Ctx,
  userId: string | null,
  from: Date,
  to: Date,
): { start: string; end: string }[] =>
  hot(
    ctx,
    'SELECT starts_at AS start, ends_at AS "end" FROM blocked_times WHERE user_id IS ? AND starts_at < ? AND ends_at > ?',
  ).all(userId, to.toISOString(), from.toISOString()) as { start: string; end: string }[];
