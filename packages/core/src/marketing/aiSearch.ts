import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { getAiDoor } from '../aidoor/door.js';
import { competitorNames } from '../crm/competitors.js';
import { businessToday } from '../revenue/documents.js';
import { getSettings } from '../settings/settings.js';
import { namesFound } from '../util/namesFound.js';
import { listSiteChecks } from './siteCheck.js';

/**
 * Whether AI services name the business. SAM asks none of them: their answers can't be read by a
 * program without breaking their rules or paying, and differ from person to person. So someone
 * here asks what a customer would ask, writes down what came back, and SAM keeps count.
 */
export const AI_SERVICES = [
  'ChatGPT',
  'Google',
  'Copilot',
  'Perplexity',
  'Claude',
  'Gemini',
] as const;

export interface AiSearchAnswer {
  id: string;
  service: string;
  askedOn: string;
  named: boolean;
  linked: boolean;
  others: string | null;
  note: string | null;
}
export interface AiSearchQuestion {
  id: string;
  question: string;
  answers: AiSearchAnswer[];
}

const text = (max: number) => z.string().trim().min(1).max(max);
const answerSchema = z
  .object({
    questionId: z.string().min(1),
    service: text(60),
    askedOn: z.iso.date(),
    named: z.boolean(),
    linked: z.boolean().optional(),
    others: z.string().trim().max(500).optional(),
    note: z.string().trim().max(1000).optional(),
  })
  .strict()
  .refine((a) => a.named || a.linked !== true, 'a link to your website counts as naming you');

const MAX_QUESTIONS = 50;

export function addAiSearchQuestion(ctx: Ctx, question: string): { id: string } {
  const asked = parseInput(text(300), question, 'question');
  const had = ctx.db.prepare('SELECT question FROM ai_search_questions').pluck().all() as string[];
  if (had.some((q) => q.toLowerCase() === asked.toLowerCase())) {
    throw new SamError('CONFLICT', 'That question is already on the list');
  }
  if (had.length >= MAX_QUESTIONS) {
    throw new SamError('VALIDATION', `Keep at most ${String(MAX_QUESTIONS)} questions`);
  }
  const id = ctx.newId();
  ctx.db
    .prepare('INSERT INTO ai_search_questions (id, question, created_at) VALUES (?, ?, ?)')
    .run(id, asked, timestamp(ctx));
  return { id };
}

/** Removes a question and what was written down for it. */
export function removeAiSearchQuestion(ctx: Ctx, id: string): void {
  if (ctx.db.prepare('DELETE FROM ai_search_questions WHERE id = ?').run(id).changes === 0) {
    throw notFound('Question', id);
  }
}

/** Writes down one answer someone got. */
export function recordAiSearchAnswer(
  ctx: Ctx,
  input: z.input<typeof answerSchema>,
): { id: string } {
  const v = parseInput(answerSchema, input, 'answer');
  if (v.askedOn > businessToday(ctx)) {
    throw new SamError('VALIDATION', 'That day has not come yet');
  }
  if (
    ctx.db.prepare('SELECT 1 FROM ai_search_questions WHERE id = ?').get(v.questionId) === undefined
  ) {
    throw notFound('Question', v.questionId);
  }
  const orNull = (s: string | undefined) => (s === undefined || s === '' ? null : s);
  const id = ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO ai_search_answers (id, question_id, service, asked_on, named, linked, others, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      v.questionId,
      v.service,
      v.askedOn,
      v.named ? 1 : 0,
      v.linked === true ? 1 : 0,
      orNull(v.others),
      orNull(v.note),
      timestamp(ctx),
    );
  return { id };
}

export function removeAiSearchAnswer(ctx: Ctx, id: string): void {
  if (ctx.db.prepare('DELETE FROM ai_search_answers WHERE id = ?').run(id).changes === 0) {
    throw notFound('Answer', id);
  }
}

export interface AiSearchView {
  questions: AiSearchQuestion[];
  /** Per month, oldest first: answers written down, and how many named or linked the business. */
  months: { month: string; asked: number; named: number; linked: number }[];
  services: { service: string; asked: number; named: number }[];
}

export function aiSearchView(ctx: Ctx): AiSearchView {
  const answers = (
    ctx.db
      .prepare(
        `SELECT id, question_id AS q, service, asked_on AS askedOn, named, linked, others, note
         FROM ai_search_answers ORDER BY asked_on DESC, id DESC`,
      )
      .all() as (Omit<AiSearchAnswer, 'named' | 'linked'> & {
      q: string;
      named: number;
      linked: number;
    })[]
  ).map(({ q, named, linked, ...a }) => ({ q, ...a, named: named === 1, linked: linked === 1 }));
  const questions = (
    ctx.db
      .prepare('SELECT id, question FROM ai_search_questions ORDER BY created_at, id')
      .all() as { id: string; question: string }[]
  ).map((x) => ({
    ...x,
    answers: answers.filter((a) => a.q === x.id).map(({ q: _q, ...a }) => a),
  }));
  const sum = (of: (a: (typeof answers)[number]) => string) =>
    [...new Set(answers.map(of))].sort().map((key) => {
      const mine = answers.filter((a) => of(a) === key);
      return {
        key,
        asked: mine.length,
        named: mine.filter((a) => a.named).length,
        linked: mine.filter((a) => a.linked).length,
      };
    });
  return {
    questions,
    months: sum((a) => a.askedOn.slice(0, 7)).map(({ key, ...m }) => ({ month: key, ...m })),
    services: sum((a) => a.service).map(({ key, asked, named }) => ({
      service: key,
      asked,
      named,
    })),
  };
}

/** What customers type, for a trade and a town. */
const PREPARED = [
  (trade: string, town: string) => `Who is a good ${trade} in ${town}?`,
  (trade: string, town: string) => `What is the best ${trade} near ${town}?`,
  (trade: string, town: string) => `Can you recommend a ${trade} in ${town} with good reviews?`,
  (trade: string, town: string) => `How much does a ${trade} in ${town} cost?`,
  (trade: string, town: string) => `Which ${trade} in ${town} can I book online?`,
];

const prepareSchema = z.object({ trade: text(60), town: text(60) }).strict();

/** Puts the usual questions for this trade and town on the list; those there stay as they are. */
export function prepareAiSearchQuestions(
  ctx: Ctx,
  input: z.input<typeof prepareSchema>,
): { added: number } {
  const v = parseInput(prepareSchema, input, 'trade and town');
  let added = 0;
  ctx.db.transaction(() => {
    const had = new Set(
      (ctx.db.prepare('SELECT question FROM ai_search_questions').pluck().all() as string[]).map(
        (q) => q.toLowerCase(),
      ),
    );
    for (const make of PREPARED) {
      const question = make(v.trade, v.town);
      if (had.has(question.toLowerCase())) continue;
      addAiSearchQuestion(ctx, question);
      added += 1;
    }
  })();
  return { added };
}

const host = (address: string | undefined): string[] => {
  const name = /^(?:https?:\/\/)?(?:www\.)?([^/:?#\s]+\.[^/:?#\s]+)/i.exec(address ?? '')?.[1];
  return name === undefined ? [] : [name.toLowerCase()];
};

export interface PastedAnswer {
  named: boolean;
  linked: boolean;
  /** Rivals the answer names: those on your deals, and names written down here before. */
  others: string[];
}

/** Looks for the business, its website and known rivals in an answer someone pasted. */
export function readPastedAnswer(ctx: Ctx, pasted: string): PastedAnswer {
  const answer = parseInput(text(50_000), pasted, 'pasted answer');
  const sites = [...host(getAiDoor(ctx).website), ...host(listSiteChecks(ctx).last?.address)];
  const linked = sites.some((s) =>
    new RegExp(
      `(?:^|[^a-z0-9-])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9-]|\\.[a-z0-9])`,
      'i',
    ).test(answer),
  );
  const own = getSettings(ctx)?.businessName;
  const before = (
    ctx.db
      .prepare('SELECT DISTINCT others FROM ai_search_answers WHERE others IS NOT NULL')
      .pluck()
      .all() as string[]
  ).flatMap((o) => o.split(/[,;]/).map((n) => n.trim()));
  const known = new Map(
    [...competitorNames(ctx), ...before]
      .filter((n) => n.length > 1 && n.toLowerCase() !== own?.toLowerCase())
      .map((n) => [n.toLowerCase(), n]),
  );
  return {
    named: linked || (own !== undefined && namesFound(answer, [own]).length > 0),
    linked,
    others: namesFound(answer, [...known.values()]),
  };
}
