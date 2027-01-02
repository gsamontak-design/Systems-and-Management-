import type { Ctx } from '../crm/context.js';

/**
 * What the connected relay said it can do, noted each time the app sends it the forms. A relay
 * from before something was added doesn't name it, so the app leaves that out for visitors.
 */
export const RELAY_SKILLS = [
  'files',
  'pays',
  'cards',
  'surveys',
  'topics',
  'checks',
  'withdraw',
  'reviews',
  'helpers',
  'about',
  'calls',
] as const;
export type RelaySkill = (typeof RELAY_SKILLS)[number];

const KEY = 'relay_can';

export function relayCan(ctx: Ctx, skill: RelaySkill): boolean {
  const saved = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').pluck().get(KEY);
  return typeof saved === 'string' && saved.split(',').includes(skill);
}

/** Notes the answer; anything that isn't a list of known skills counts as an older relay. */
export function noteRelayCan(ctx: Ctx, answer: unknown): void {
  const said = (answer as { can?: unknown } | null)?.can;
  const can = RELAY_SKILLS.filter((s) => Array.isArray(said) && said.includes(s));
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, can.join(','));
}
