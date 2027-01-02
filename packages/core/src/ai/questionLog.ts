import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { likePattern, parseInput } from '../crm/validation.js';
import type { Page } from '../crm/pagination.js';
import { isSamError } from '../errors.js';
import {
  askAssistant,
  NOTHING_FOUND,
  type AssistantAnswer,
  type AssistantOptions,
} from './assistant.js';
import { noteUnsure } from './lessons.js';
import type { ChatModel } from './model.js';
import { hidePrivate } from './private.js';
import { eraseFromReceipts } from './receiptLog.js';
import type { WorkStep } from './working.js';

/**
 * Who asked the AI what, when, and what it answered, for the owner and admins. Entries are
 * removed by themselves after the time the owner picked; private details are never written
 * here.
 */
export interface AiQuestion {
  id: string;
  userId: string | null;
  userName: string;
  question: string;
  answer: string;
  /** Why there was no answer. */
  problem: string | null;
  work: WorkStep[];
  /** The changes it prepared, in words. */
  changes: string[];
  tookMs: number;
  createdAt: string;
}

interface Row {
  id: string;
  user_id: string | null;
  user_name: string;
  question: string;
  answer: string;
  problem: string | null;
  work: string;
  changes: string;
  took_ms: number;
  created_at: string;
}

const KEY = 'ai_log_days';
export const LOG_DAYS = [30, 90, 180, 365] as const;
const DEFAULT_DAYS = 90;

/** How many days entries are kept. */
export function aiLogDays(ctx: Ctx): number {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row === undefined ? DEFAULT_DAYS : Number(row.value);
}

/** Picks how long entries are kept; older ones go at once. */
export function setAiLogDays(ctx: Ctx, days: number): number {
  const value = parseInput(z.literal([...LOG_DAYS]), days, 'number of days');
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      )
      .run(KEY, String(value));
    clearOldAiQuestions(ctx);
  })();
  return value;
}

/** Removes entries older than the time picked. Runs with SAM's background jobs. */
export function clearOldAiQuestions(ctx: Ctx): number {
  const before = new Date(ctx.now().getTime() - aiLogDays(ctx) * 86_400_000).toISOString();
  return ctx.db.prepare('DELETE FROM ai_questions WHERE created_at < ?').run(before).changes;
}

/** Notes one question. `ctx.actor` is who asked. */
export function logAiQuestion(
  ctx: Ctx,
  entry: { question: string; answer: AssistantAnswer | null; problem?: string; tookMs: number },
): void {
  const { answer } = entry;
  const clean = (t: string) => hidePrivate(ctx, t);
  ctx.db
    .prepare(
      `INSERT INTO ai_questions
         (id, user_id, user_name, question, answer, problem, work, changes, took_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ctx.newId(),
      ctx.actor?.id ?? null,
      ctx.actor?.name ?? 'Someone',
      clean(entry.question.trim()),
      clean(answer?.reply ?? ''),
      entry.problem ?? null,
      clean(JSON.stringify(answer?.work ?? [])),
      clean(JSON.stringify(answer?.changes.map((c) => c.summary) ?? [])),
      Math.round(entry.tookMs),
      timestamp(ctx),
    );
}

const filterSchema = z
  .object({
    search: z.string().trim().max(200).optional(),
    userId: z.string().max(100).optional(),
    before: z.string().max(100).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict();

/** The newest entries first; `before` is the last id of the page before. */
export function listAiQuestions(
  ctx: Ctx,
  filter: z.input<typeof filterSchema> = {},
): Page<AiQuestion> {
  const f = parseInput(filterSchema, filter, 'filter');
  clearOldAiQuestions(ctx);
  const limit = f.limit ?? 30;
  const like = f.search === undefined || f.search === '' ? null : likePattern(f.search);
  const rows = ctx.db
    .prepare(
      `SELECT * FROM ai_questions
       WHERE (@like IS NULL OR question LIKE @like ESCAPE '\\' OR answer LIKE @like ESCAPE '\\')
         AND (@user IS NULL OR user_id = @user)
         AND (@before IS NULL OR (created_at, id) <
              (SELECT created_at, id FROM ai_questions WHERE id = @before))
       ORDER BY created_at DESC, id DESC LIMIT @limit`,
    )
    .all({
      like,
      user: f.userId ?? null,
      before: f.before ?? null,
      limit: limit + 1,
    }) as Row[];
  const items = rows.slice(0, limit).map((r) => ({
    id: r.id,
    userId: r.user_id,
    userName: r.user_name,
    question: r.question,
    answer: r.answer,
    problem: r.problem,
    work: JSON.parse(r.work) as WorkStep[],
    changes: JSON.parse(r.changes) as string[],
    tookMs: r.took_ms,
    createdAt: r.created_at,
  }));
  return { items, nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null };
}

/** Where a person can be named in what the AI keeps. */
const PLACES = [
  ['ai_questions', ['question', 'answer', 'work', 'changes']],
  ['ai_memories', ['text']],
  ['ai_tests', ['question', 'expects', 'last_answer']],
  ['web_lookups', ['sent']],
  ['reach_messages', ['body']],
] as const;

const naming = (columns: readonly string[], needles: readonly string[]) =>
  columns
    .flatMap((c) => needles.map(() => `instr(lower(coalesce(${c}, '')), lower(?)) > 0`))
    .join(' OR ');

/**
 * What the AI's records say about one person, for a copy of their data: only the sentences
 * that name them, since one answer can be about many customers.
 */
export function aiRecordsAbout(ctx: Ctx, needles: readonly string[]): Record<string, unknown>[] {
  if (needles.length === 0) return [];
  const lower = needles.map((n) => n.toLowerCase());
  return PLACES.flatMap(([table, columns]) =>
    (
      ctx.db
        .prepare(`SELECT * FROM ${table} WHERE ${naming(columns, needles)} ORDER BY created_at`)
        .all(...columns.flatMap(() => needles)) as Record<string, string | null>[]
    ).map((r) => ({
      kind: table,
      at: r.created_at,
      mentions: columns
        .flatMap((c) => (r[c] ?? '').split(/(?<=[.!?;])\s+|\n|","/))
        .filter((t) => lower.some((n) => t.toLowerCase().includes(n))),
    })),
  );
}

/** Removes everything the AI kept that names an erased person. */
export function eraseAiRecordsAbout(ctx: Ctx, needles: readonly string[]): void {
  if (needles.length === 0) return;
  eraseFromReceipts(ctx, needles);
  for (const [table, columns] of PLACES) {
    ctx.db
      .prepare(`DELETE FROM ${table} WHERE ${naming(columns, needles)}`)
      .run(...columns.flatMap(() => needles));
  }
}

/**
 * Answers a question typed in SAM, and notes it in the log whatever happens. `log` is the
 * ordinary connection: `ctx` can't be written to for someone who sees only part of the records.
 */
export async function askLogged(
  ctx: Ctx,
  log: Ctx,
  model: ChatModel,
  request: string,
  options: AssistantOptions = {},
): Promise<AssistantAnswer> {
  const started = performance.now();
  const note = (answer: AssistantAnswer | null, problem?: string) => {
    logAiQuestion(log, {
      question: request,
      answer,
      ...(problem === undefined ? {} : { problem }),
      tookMs: performance.now() - started,
    });
  };
  try {
    const answer = await askAssistant(ctx, model, request, options);
    note(answer, answer.warning);
    if (answer.warning === NOTHING_FOUND) noteUnsure(log, request);
    return answer;
  } catch (error) {
    note(
      null,
      options.signal?.aborted === true
        ? 'Closed before the answer was ready'
        : isSamError(error)
          ? error.message
          : 'Something went wrong',
    );
    throw error;
  }
}
