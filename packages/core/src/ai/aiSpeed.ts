import type { Ctx } from '../crm/context.js';
import { timestamp } from '../crm/context.js';
import type { ActionRegistry } from '../workflows/actions.js';
import { askAssistant, warmAssistant } from './assistant.js';
import type { ChatModel } from './model.js';
import { quickAnswer } from './quickAnswers.js';

/** How long the AI takes on this computer, measured, never guessed. */
export interface AiSpeed {
  /** The AI that was measured. */
  model: string;
  /** Loading it and reading SAM's instructions; short when it was still in memory. */
  readyMs: number;
  /** One short answer once it is ready. */
  answerMs: number;
  /** An everyday question answered from the records without the AI. */
  recordsMs: number;
  at: string;
}

export interface AiSpeedView {
  last: AiSpeed | null;
  /** The questions people really asked in the last 30 days: how many, and the middle time. */
  asked: { count: number; middleMs: number | null };
}

const KEY = 'ai_speed';

export function getAiSpeed(ctx: Ctx): AiSpeedView {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  const since = new Date(ctx.now().getTime() - 30 * 86_400_000).toISOString();
  const times = ctx.db
    .prepare(
      `SELECT took_ms FROM ai_questions
       WHERE problem IS NULL AND created_at >= ? ORDER BY took_ms`,
    )
    .pluck()
    .all(since) as number[];
  return {
    last: row === undefined ? null : (JSON.parse(row.value) as AiSpeed),
    asked: { count: times.length, middleMs: times[Math.floor(times.length / 2)] ?? null },
  };
}

/** Times the AI now and keeps the result. Changes nothing else and sends nothing anywhere. */
export async function checkAiSpeed(
  ctx: Ctx,
  model: ChatModel,
  options: { registry?: ActionRegistry; clock?: () => number } = {},
): Promise<AiSpeedView> {
  const clock = options.clock ?? (() => performance.now());
  const registry = options.registry === undefined ? {} : { registry: options.registry };
  const timed = async (what: () => unknown) => {
    const start = clock();
    await what();
    return Math.round(clock() - start);
  };
  const recordsMs = await timed(() => quickAnswer(ctx, 'How many contacts do I have?'));
  const readyMs = await timed(() => warmAssistant(ctx, model, registry));
  const answerMs = await timed(() =>
    askAssistant(ctx, model, 'Say hello in one short sentence.', { ...registry, maxSteps: 1 }),
  );
  const speed: AiSpeed = {
    model: model.name,
    readyMs,
    answerMs,
    recordsMs,
    at: timestamp(ctx),
  };
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(speed));
  return getAiSpeed(ctx);
}
