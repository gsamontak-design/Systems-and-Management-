import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { skillFits } from '../util/skillFits.js';

/**
 * Skills: the owner's way of doing a job, written once in plain words. The assistant and the
 * agents are given the ones that fit what they are asked to do.
 */
export interface AiSkill {
  id: string;
  name: string;
  /** What the job is about, e.g. "a customer asks for a refund". */
  useWhen: string;
  instructions: string;
  updatedAt: string;
}

const skillInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    useWhen: z.string().trim().min(4).max(300),
    instructions: z.string().trim().min(10).max(4000),
  })
  .strict();

const SELECT = `SELECT id, name, use_when AS useWhen, instructions, updated_at AS updatedAt
  FROM ai_skills`;

export function listSkills(ctx: Ctx): AiSkill[] {
  return ctx.db.prepare(`${SELECT} ORDER BY name`).all() as AiSkill[];
}

/** Adds a skill, or changes the one with `id`. */
export function saveSkill(ctx: Ctx, input: unknown, id?: string): AiSkill {
  const v = parseInput(skillInput, input, 'skill');
  const taken = ctx.db
    .prepare('SELECT 1 FROM ai_skills WHERE name = ? AND id IS NOT ?')
    .get(v.name, id ?? null);
  if (taken !== undefined) {
    throw new SamError('CONFLICT', `There is already a skill called “${v.name}”`);
  }
  const at = timestamp(ctx);
  const skillId = id ?? ctx.newId();
  if (id === undefined) {
    ctx.db
      .prepare(
        `INSERT INTO ai_skills (id, name, use_when, instructions, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(skillId, v.name, v.useWhen, v.instructions, at, at);
  } else {
    const done = ctx.db
      .prepare(
        'UPDATE ai_skills SET name = ?, use_when = ?, instructions = ?, updated_at = ? WHERE id = ?',
      )
      .run(v.name, v.useWhen, v.instructions, at, id);
    if (done.changes === 0) throw notFound('Skill', id);
  }
  return ctx.db.prepare(`${SELECT} WHERE id = ?`).get(skillId) as AiSkill;
}

export function deleteSkill(ctx: Ctx, id: string): void {
  if (ctx.db.prepare('DELETE FROM ai_skills WHERE id = ?').run(id).changes === 0) {
    throw notFound('Skill', id);
  }
}

/** At most this many at once, so a small model keeps sight of the request. */
const MOST = 3;

/** The skills that fit a request. */
export function skillsFor(ctx: Ctx, request: string): AiSkill[] {
  return listSkills(ctx)
    .filter((s) => skillFits(request, `${s.name} ${s.useWhen}`))
    .slice(0, MOST);
}

/** Skills as the AI reads them; empty text when there are none. */
export function skillText(skills: readonly AiSkill[]): string {
  return skills.length === 0
    ? ''
    : `\nHow this business does it (written by the owner, follow it):\n${skills
        .map((s) => `- ${s.name}: ${s.instructions}`)
        .join('\n')}`;
}
