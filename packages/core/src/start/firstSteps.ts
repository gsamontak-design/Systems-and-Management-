import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { getSettings } from '../settings/settings.js';

/**
 * The first things to set up in a new SAM. What is done is read from the records themselves,
 * so the guide always picks up where the business is, and goes away when everything is done
 * or skipped.
 */
const STEPS = ['business', 'mailbox', 'people', 'list'] as const;
export type FirstStep = (typeof STEPS)[number];

export interface FirstSteps {
  steps: { step: FirstStep; state: 'todo' | 'done' | 'skipped' }[];
  /** Nothing left to do or skip. */
  finished: boolean;
}

const KEY = 'first_steps_skipped';

function isDone(ctx: Ctx, step: FirstStep): boolean {
  const some = (sql: string) => ctx.db.prepare(sql).get() !== undefined;
  switch (step) {
    case 'business':
      return getSettings(ctx) !== null;
    case 'mailbox':
      return some(
        "SELECT 1 FROM workspace_meta WHERE key = 'mailbox_account' OR key LIKE 'mailbox_account:%'",
      );
    case 'people':
      return some(
        `SELECT 1 FROM contacts WHERE id NOT IN
           (SELECT record_id FROM sample_records WHERE kind = 'contact') LIMIT 1`,
      );
    case 'list':
      return some('SELECT 1 FROM segments LIMIT 1');
  }
}

export function firstSteps(ctx: Ctx): FirstSteps {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  const skipped = new Set(row === undefined ? [] : (JSON.parse(row.value) as FirstStep[]));
  const steps = STEPS.map((step) => ({
    step,
    state: isDone(ctx, step)
      ? ('done' as const)
      : skipped.has(step)
        ? ('skipped' as const)
        : ('todo' as const),
  }));
  return { steps, finished: steps.every((s) => s.state !== 'todo') };
}

/** Skips one step, or everything that is left. */
export function skipFirstStep(ctx: Ctx, step: FirstStep | 'all'): FirstSteps {
  const v = parseInput(z.enum([...STEPS, 'all']), step, 'step');
  const skipped = firstSteps(ctx)
    .steps.filter((s) => s.state === 'skipped' || v === 'all' || s.step === v)
    .map((s) => s.step);
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(skipped));
  return firstSteps(ctx);
}
