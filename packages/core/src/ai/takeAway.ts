import type { Ctx } from '../crm/context.js';
import { isSamError } from '../errors.js';
import {
  addExamples,
  listExamples,
  listLessons,
  readLessonFile,
  saveLesson,
  type LessonFile,
} from './lessons.js';
import { listMemories, saveMemory } from './memory.js';
import { listSkills, saveSkill } from './skills.js';
import { aiStyle, saveAiStyle } from './style.js';

/**
 * Your AI, to take with you: what it learned, in one open file (docs/ai-file.md says what is
 * in it). The examples hold no names, numbers or addresses, but they are still words of
 * customers, so they only go along when the owner asks for them.
 */
export function takeAiAway(ctx: Ctx, options: { examples: boolean }): LessonFile {
  return {
    format: 'sam-ai-lessons',
    version: 1,
    lessons: listLessons(ctx).map((l) => l.rule),
    skills: listSkills(ctx).map(({ name, useWhen, instructions }) => ({
      name,
      useWhen,
      instructions,
    })),
    facts: listMemories(ctx).map((m) => m.text),
    writingStyle: aiStyle(ctx)?.note ?? null,
    examples: options.examples
      ? listExamples(ctx, 20_000).map((e) => ({ question: e.question, answer: e.sent }))
      : [],
  };
}

/** Adds what is in a file to what the AI knows here. Nothing here is replaced. */
export function bringAi(ctx: Ctx, input: unknown): { added: number; skipped: number } {
  const file = readLessonFile(input);
  let added = 0;
  let skipped = 0;
  const each = (save: () => unknown) => {
    try {
      save();
      added++;
    } catch (error) {
      // Known already, or no room left.
      if (!isSamError(error, 'CONFLICT')) throw error;
      skipped++;
    }
  };
  ctx.db.transaction(() => {
    const known = new Set(listLessons(ctx).map((l) => l.rule));
    for (const l of file.lessons) {
      if (known.has(l)) skipped++;
      else each(() => saveLesson(ctx, l));
    }
    for (const s of file.skills) each(() => saveSkill(ctx, s));
    for (const f of file.facts) each(() => saveMemory(ctx, { text: f }));
    if (file.writingStyle !== null && aiStyle(ctx) === null) {
      saveAiStyle(ctx, file.writingStyle);
      added++;
    }
    const examples = addExamples(ctx, file.examples);
    added += examples;
    skipped += file.examples.length - examples;
  })();
  return { added, skipped };
}
