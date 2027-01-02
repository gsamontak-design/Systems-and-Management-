import type { Ctx } from '../crm/context.js';
import { timestamp } from '../crm/context.js';
import type { ActionRegistry } from '../workflows/actions.js';
import { askAssistant, warmAssistant } from './assistant.js';
import type { ChatModel } from './model.js';
import { quickAnswer } from './quickAnswers.js';
import { doing } from './receiptLog.js';
import { computerName } from './thisComputer.js';

/** How long the AI takes on this computer, measured, never guessed. */
export interface AiSpeed {
  /** The AI that was measured. */
  model: string;
  /** Loading it and reading SAM's instructions; short when it was still in memory. */
  readyMs: number;
  /** One short answer once it is ready. */
  answerMs: number;
  /** When its first words showed on the screen, which is after a whole sentence was checked; missing in measurements from before this was timed. */
  firstWordMs?: number;
  /** The chip and memory, such as "Apple M4, 16 GB". */
  computer?: string;
  /** An everyday question answered from the records without the AI. */
  recordsMs: number;
  at: string;
}

/** Ten people asking at the same moment; each list is in the order they were answered. */
export interface AiCrowd {
  firstWordMs: number[];
  answerMs: number[];
  at: string;
}

export interface AiSpeedView {
  last: AiSpeed | null;
  crowd?: AiCrowd;
  /** The questions people really asked in the last 30 days: how many, and the middle time. */
  asked: { count: number; middleMs: number | null };
}

const KEY = 'ai_speed';
const CROWD_KEY = 'ai_crowd';
const CROWD = 10;

function kept(ctx: Ctx, key: string): unknown {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(key) as
    { value: string } | undefined;
  return row === undefined ? null : (JSON.parse(row.value) as unknown);
}
function keep(ctx: Ctx, key: string, value: AiSpeed | AiCrowd): void {
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(key, JSON.stringify(value));
}

export function getAiSpeed(ctx: Ctx): AiSpeedView {
  const last = kept(ctx, KEY) as AiSpeed | null;
  const crowd = kept(ctx, CROWD_KEY) as AiCrowd | null;
  const since = new Date(ctx.now().getTime() - 30 * 86_400_000).toISOString();
  const times = ctx.db
    .prepare(
      `SELECT took_ms FROM ai_questions
       WHERE problem IS NULL AND created_at >= ? ORDER BY took_ms`,
    )
    .pluck()
    .all(since) as number[];
  return {
    last,
    ...(crowd === null ? {} : { crowd }),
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
  const { firstWordMs, answerMs } = await timeOne(ctx, model, clock, registry);
  const speed: AiSpeed = {
    model: model.name,
    readyMs,
    answerMs,
    firstWordMs,
    computer: computerName(),
    recordsMs,
    at: timestamp(ctx),
  };
  keep(ctx, KEY, speed);
  return getAiSpeed(ctx);
}

async function timeOne(
  ctx: Ctx,
  model: ChatModel,
  clock: () => number,
  registry: { registry?: ActionRegistry },
): Promise<{ firstWordMs: number; answerMs: number }> {
  const start = clock();
  const shown: number[] = [];
  await askAssistant(ctx, model, 'Say hello in one short sentence.', {
    ...registry,
    maxSteps: 1,
    onProgress: (p) => {
      if (p.kind === 'text') shown.push(clock());
    },
  });
  const end = clock();
  return { firstWordMs: Math.round((shown[0] ?? end) - start), answerMs: Math.round(end - start) };
}

/**
 * Ten different people ask at the same moment. The line answers one at a time in the order they
 * came, so what the second, fifth and tenth waited is also the longest wait of 2, 5 and 10 people.
 */
export async function checkAiCrowd(
  ctx: Ctx,
  model: ChatModel,
  options: { registry?: ActionRegistry; clock?: () => number } = {},
): Promise<AiSpeedView> {
  const clock = options.clock ?? (() => performance.now());
  const registry = options.registry === undefined ? {} : { registry: options.registry };
  await warmAssistant(ctx, model, registry);
  const waits = await Promise.all(
    Array.from({ length: CROWD }, (_, i) =>
      doing('speed', `test person ${String(i + 1)}`, () => timeOne(ctx, model, clock, registry)),
    ),
  );
  const inOrder = (times: number[]) => times.sort((a, b) => a - b);
  keep(ctx, CROWD_KEY, {
    firstWordMs: inOrder(waits.map((w) => w.firstWordMs)),
    answerMs: inOrder(waits.map((w) => w.answerMs)),
    at: timestamp(ctx),
  });
  return getAiSpeed(ctx);
}
