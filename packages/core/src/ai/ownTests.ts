import { asSeenBy } from '../security/sealed.js';
import { EVERYTHING, seenBy } from '../team/access.js';
import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import type { ActionRegistry } from '../workflows/actions.js';
import { askAssistant } from './assistant.js';
import type { ChatModel } from './model.js';
import { hidePrivate } from './private.js';

/**
 * The owner's own test questions: what to ask, and what the answer should contain. Running
 * one asks the AI for real, on the business's records as they are now, and makes no changes.
 */
export interface AiTest {
  id: string;
  question: string;
  /** Words or phrases the answer (or a change it prepares) must contain. */
  expects: string[];
  lastRun: {
    at: string;
    passed: boolean;
    /** The expected words that were not there. */
    missing: string[];
    answer: string;
    ms: number;
  } | null;
}

interface Row {
  id: string;
  question: string;
  expects: string;
  last_run_at: string | null;
  last_passed: number | null;
  last_missing: string | null;
  last_answer: string | null;
  last_ms: number | null;
}
const fromRow = (r: Row): AiTest => ({
  id: r.id,
  question: r.question,
  expects: JSON.parse(r.expects) as string[],
  lastRun:
    r.last_run_at === null
      ? null
      : {
          at: r.last_run_at,
          passed: r.last_passed === 1,
          missing: JSON.parse(r.last_missing ?? '[]') as string[],
          answer: r.last_answer ?? '',
          ms: r.last_ms ?? 0,
        },
});

const testSchema = z
  .object({
    id: z.string().max(100).optional(),
    question: z.string().trim().min(1, 'type a question').max(1000),
    expects: z
      .array(z.string().trim().min(1).max(200))
      .min(1, 'say at least one thing the answer should contain')
      .max(10),
  })
  .strict();

export function listAiTests(ctx: Ctx): AiTest[] {
  return (ctx.db.prepare('SELECT * FROM ai_tests ORDER BY created_at, id').all() as Row[]).map(
    fromRow,
  );
}

export function getAiTest(ctx: Ctx, id: string): AiTest {
  const row = ctx.db.prepare('SELECT * FROM ai_tests WHERE id = ?').get(id) as Row | undefined;
  if (row === undefined) throw notFound('Test question', id);
  return fromRow(row);
}

/** Saves a test question; changing one forgets its last result, which no longer counts. */
export function saveAiTest(ctx: Ctx, input: z.input<typeof testSchema>): AiTest {
  const v = parseInput(testSchema, input, 'test question');
  const id = v.id ?? ctx.newId();
  if (v.id === undefined) {
    ctx.db
      .prepare('INSERT INTO ai_tests (id, question, expects, created_at) VALUES (?, ?, ?, ?)')
      .run(id, v.question, JSON.stringify(v.expects), timestamp(ctx));
  } else {
    getAiTest(ctx, id);
    ctx.db
      .prepare(
        `UPDATE ai_tests SET question = ?, expects = ?, last_run_at = NULL, last_passed = NULL,
           last_missing = NULL, last_answer = NULL, last_ms = NULL WHERE id = ?`,
      )
      .run(v.question, JSON.stringify(v.expects), id);
  }
  return getAiTest(ctx, id);
}

export function deleteAiTest(ctx: Ctx, id: string): void {
  if (ctx.db.prepare('DELETE FROM ai_tests WHERE id = ?').run(id).changes === 0)
    throw notFound('Test question', id);
}

const plain = (t: string) => t.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ');

/** What an answer lacks: capitals, curly quotes and line breaks do not matter. */
export function missingFrom(answer: string, expects: readonly string[]): string[] {
  const has = plain(answer);
  return expects.filter((e) => !has.includes(plain(e)));
}

/** Asks one test question and keeps how it went. */
export async function runAiTest(
  ctx: Ctx,
  model: ChatModel,
  id: string,
  options: { registry?: ActionRegistry } = {},
): Promise<AiTest> {
  const test = getAiTest(ctx, id);
  const answer = await seenBy(ctx, asSeenBy(ctx, EVERYTHING, 'ai'), (c) =>
    askAssistant(c, model, test.question, options),
  );
  const text = [answer.reply, ...answer.changes.map((c) => c.summary)].join('\n');
  const missing = missingFrom(text, test.expects);
  ctx.db
    .prepare(
      `UPDATE ai_tests SET last_run_at = ?, last_passed = ?, last_missing = ?, last_answer = ?,
         last_ms = ? WHERE id = ?`,
    )
    .run(
      timestamp(ctx),
      missing.length === 0 ? 1 : 0,
      JSON.stringify(missing),
      hidePrivate(ctx, text),
      Math.round(answer.ms),
      id,
    );
  return getAiTest(ctx, id);
}
