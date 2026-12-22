import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { audit } from '../team/audit.js';
import type { User } from '../team/users.js';

/**
 * The ways SAM's AI reaches further than the chat on this computer. Everything that lets
 * something out or in is off until the owner turns it on; an admin can turn it off again.
 */
const KEY = 'ai_reach';

const settingsSchema = z
  .object({
    /** Looking things up on the web. */
    web: z.boolean(),
    /** Which Wikipedia is searched. */
    wikipedia: z.string().regex(/^[a-z]{2,3}$/, 'must be a language like en'),
    /** The most searches a month with the owner's own key, so it can't become expensive. */
    monthlyMax: z.number().int().min(1).max(10_000),
    /** Answering team members' texts. */
    texts: z.boolean(),
    /** Answering in Slack. */
    slack: z.boolean(),
    /** Using an AI engine on another computer of the business. */
    otherEngine: z.boolean(),
    /** Lighter work for the AI on this computer. */
    light: z.boolean(),
  })
  .strict();
export type ReachSettings = z.infer<typeof settingsSchema>;

const START: ReachSettings = {
  web: false,
  wikipedia: 'en',
  monthlyMax: 500,
  texts: false,
  slack: false,
  otherEngine: false,
  light: false,
};
const OWNER_ONLY = {
  web: 'looking things up on the web',
  texts: 'asking SAM by text',
  slack: 'asking SAM in Slack',
  otherEngine: 'using an AI on another computer',
} as const;

export function reachSettings(ctx: Ctx): ReachSettings {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return { ...START, ...(row === undefined ? {} : (JSON.parse(row.value) as ReachSettings)) };
}

export function saveReachSettings(ctx: Ctx, user: User, patch: unknown): ReachSettings {
  const v = parseInput(settingsSchema.partial(), patch, 'setting');
  const before = reachSettings(ctx);
  for (const [key, what] of Object.entries(OWNER_ONLY) as [keyof typeof OWNER_ONLY, string][]) {
    if (v[key] === true && !before[key] && user.role !== 'owner') {
      throw new SamError('FORBIDDEN', `Only the owner can turn on ${what}`);
    }
  }
  const after = { ...before, ...v } as ReachSettings;
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      )
      .run(KEY, JSON.stringify(after));
    for (const [key, what] of Object.entries(OWNER_ONLY) as [keyof typeof OWNER_ONLY, string][]) {
      if (after[key] !== before[key]) {
        audit(ctx, {
          action: 'ai_reach.changed',
          summary: `Turned ${after[key] ? 'on' : 'off'} ${what}`,
        });
      }
    }
  })();
  return after;
}
