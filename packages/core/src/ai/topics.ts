import { z } from 'zod';
import { audit } from '../team/audit.js';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { readMeta, writeMeta } from '../util/meta.js';

/**
 * Which topics the AI may answer by itself. A topic is the category of the help article an
 * answer comes from, or its title when it has none. Off by default: then every topic counts,
 * as the switches for the website chat and texts say.
 */
const schema = z
  .object({ only: z.boolean(), on: z.array(z.string().trim().min(1).max(200)).max(500) })
  .strict();
export type AiTopics = z.output<typeof schema>;
const KEY = 'ai_topics';

export const aiTopics = (ctx: Ctx): AiTopics =>
  (readMeta(ctx, KEY) as AiTopics | null) ?? { only: false, on: [] };

export function saveAiTopics(ctx: Ctx, input: unknown, o: { isOwner: boolean }): AiTopics {
  if (!o.isOwner) {
    throw new SamError('FORBIDDEN', 'Only an owner can choose what the AI answers by itself');
  }
  const v = parseInput(schema, input, 'topics');
  const next = { only: v.only, on: [...new Set(v.on)].sort() };
  ctx.db.transaction(() => {
    writeMeta(ctx, KEY, next);
    audit(ctx, {
      action: 'ai_answers.topics',
      summary: next.only
        ? `The AI answers by itself only about: ${next.on.join(', ') || 'nothing yet'}`
        : 'The AI may answer by itself about every topic',
    });
  })();
  return next;
}

/** The topic of an answer, from the names of what it is based on; null when it is a file. */
export function topicOf(ctx: Ctx, sources: readonly string[]): string | null {
  const find = ctx.db
    .prepare(
      "SELECT coalesce(category, title) FROM kb_articles WHERE title = ? AND status = 'published' LIMIT 1",
    )
    .pluck();
  for (const s of sources) {
    const topic = find.get(s) as string | undefined;
    if (topic !== undefined) return topic;
  }
  return sources[0] ?? null;
}

/** Whether the AI may send an answer based on these by itself. */
export function mayAnswerAlone(ctx: Ctx, sources: readonly string[]): boolean {
  const { only, on } = aiTopics(ctx);
  if (!only) return true;
  const topic = topicOf(ctx, sources);
  return topic !== null && on.includes(topic);
}
