import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { sealedFor } from '../security/sealed.js';
import { mainWords, sharesMeaning } from '../service/searchWords.js';
import { sentences } from '../util/sentences.js';
import { hideNumbers } from './private.js';
import { anonymous } from './style.js';

/**
 * The AI learns from what people really send. Each answer is kept next to the AI's draft,
 * without names, numbers and addresses. The three that fit a new question best are shown to
 * the AI when it drafts. When people make the same change three times, SAM asks whether to
 * always do it; only a yes makes it a rule. A rule never holds words of a customer.
 */
export type DraftKind = 'ticket' | 'chat' | 'mail';

/** A few words are as good as a page, and the model is small. */
const MAX_TEXT = 900;
const SAME_TIMES = 3;
/** A draft belongs to the answer sent within this time. */
const DRAFT_HOURS = 24;

/** The last words of the customer and who they are. */
function asked(ctx: Ctx, kind: DraftKind, id: string): { text: string; contactId: string | null } {
  const sql = {
    ticket: `SELECT m.body AS text, t.contact_id AS contactId FROM tickets t LEFT JOIN ticket_messages m
               ON m.ticket_id = t.id AND m.kind = 'customer' WHERE t.id = ? ORDER BY m.created_at DESC, m.id DESC LIMIT 1`,
    chat: `SELECT m.text, c.contact_id AS contactId FROM chats c LEFT JOIN chat_messages m
             ON m.chat_id = c.id AND m.direction = 'in' WHERE c.id = ? ORDER BY m.created_at DESC, m.id DESC LIMIT 1`,
    mail: `SELECT m.body AS text, c.contact_id AS contactId FROM mail_conversations c LEFT JOIN mail_messages m
             ON m.conversation_id = c.id AND m.kind = 'in' WHERE c.id = ? ORDER BY m.created_at DESC, m.id DESC LIMIT 1`,
  }[kind];
  const row = ctx.db.prepare(sql).get(id) as
    { text: string | null; contactId: string | null } | undefined;
  return { text: row?.text ?? '', contactId: row?.contactId ?? null };
}

const short = (ctx: Ctx, text: string) => anonymous(ctx, text).trim().slice(0, MAX_TEXT);

/** Keeps a draft of the AI, to lay beside what a person sends. */
export function noteDraft(ctx: Ctx, kind: DraftKind, id: string, draft: string): void {
  const q = asked(ctx, kind, id);
  if (q.contactId !== null && sealedFor(ctx, 'ai', { contactId: q.contactId })) return;
  ctx.db.transaction(() => {
    ctx.db
      .prepare('DELETE FROM ai_drafts WHERE kind = ? AND record_id = ? AND sent IS NULL')
      .run(kind, id);
    ctx.db
      .prepare(
        `INSERT INTO ai_drafts (id, kind, record_id, contact_id, question, draft, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ctx.newId(),
        kind,
        id,
        q.contactId,
        short(ctx, q.text),
        short(ctx, draft),
        timestamp(ctx),
      );
  })();
}

/** Keeps what a person sent: next to the draft when there was one, else by itself. */
export function noteSent(ctx: Ctx, kind: DraftKind, id: string, text: string): void {
  const q = asked(ctx, kind, id);
  if (q.contactId !== null && sealedFor(ctx, 'ai', { contactId: q.contactId })) return;
  const since = new Date(ctx.now().getTime() - DRAFT_HOURS * 3_600_000).toISOString();
  const sent = short(ctx, text);
  ctx.db.transaction(() => {
    const draft = ctx.db
      .prepare(
        'SELECT id, draft, question FROM ai_drafts WHERE kind = ? AND record_id = ? AND sent IS NULL AND created_at > ?',
      )
      .get(kind, id, since) as { id: string; draft: string; question: string } | undefined;
    if (draft === undefined) {
      if (q.text.trim() === '') return;
      ctx.db
        .prepare(
          `INSERT INTO ai_drafts (id, kind, record_id, contact_id, question, sent, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(ctx.newId(), kind, id, q.contactId, short(ctx, q.text), sent, timestamp(ctx));
      return;
    }
    ctx.db.prepare('UPDATE ai_drafts SET sent = ? WHERE id = ?').run(sent, draft.id);
    for (const c of changesBetween(draft.draft, sent, draft.question)) {
      ctx.db
        .prepare(
          `INSERT INTO ai_changes (draft_id, what, rule) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
        )
        .run(draft.id, c.what, c.rule);
    }
  })();
}

// ---------------------------------------------------------------- What was changed

interface Change {
  /** The same for the same change, e.g. "start:hello [name]". */
  what: string;
  /** What the AI is told when this becomes a rule. */
  rule: string;
}

const words = (t: string) => t.toLowerCase().match(/[\p{L}\p{N}'’]+/gu) ?? [];
const plain = (t: string) => words(t).join(' ');
/** Said without what was blanked out. */
const spoken = (t: string) =>
  t
    .replace(/\[(name|email|link|number)\]/g, '')
    .replace(/\s+([,.!])/g, '$1')
    .trim();

const bare = (t: string) => plain(spoken(t));

/** How a person changed a draft: the first and last line, words, sentences and length. */
export function changesBetween(draft: string, sent: string, question: string): Change[] {
  if (plain(draft) === plain(sent) || sent === '') return [];
  const out: Change[] = [];
  const lines = (t: string) =>
    t
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '');
  const [was, is] = [lines(draft), lines(sent)];
  const isShort = (l: string | undefined): l is string =>
    l !== undefined && words(l).length <= 6 && !/\[(email|link|number)\]/.test(l);
  const first = is[0];
  if (isShort(first) && is.length > 1 && bare(first) !== bare(was[0] ?? '')) {
    out.push({ what: `start:${bare(first)}`, rule: `Start with “${spoken(first)}”.` });
  }
  const last = is.at(-1);
  if (isShort(last) && is.length > 1 && bare(last) !== bare(was.at(-1) ?? '')) {
    out.push({ what: `end:${bare(last)}`, rule: `End with “${spoken(last)}”.` });
  }
  const before = new Map(sentences(draft).map((s) => [plain(s), s]));
  const after = new Map(sentences(sent).map((s) => [plain(s), s]));
  const gone = [...before].filter(([k]) => !after.has(k));
  const come = [...after].filter(([k]) => !before.has(k));
  for (const [k, s] of come) {
    if ([first, last].some((l) => isShort(l) && plain(l) === k)) continue;
    // A sentence said in other words shows which words: "assist" became "help".
    const twin = gone.map(([g]) => swapped(g, k)).find((x) => x !== null);
    if (twin !== undefined) {
      out.push({
        what: `word:${twin.from}>${twin.to}`,
        rule:
          twin.to === ''
            ? `Don’t write “${twin.from}”.`
            : `Write “${twin.to}” instead of “${twin.from}”.`,
      });
    } else if (words(s).length >= 4) out.push({ what: `add:${k}`, rule: `Also say: “${s}”` });
  }
  if (come.length === 0) {
    for (const [k, s] of gone) {
      if (words(s).length >= 3) out.push({ what: `cut:${k}`, rule: `Leave out: “${s}”` });
    }
  }
  if (words(sent).length < words(draft).length * 0.6) {
    out.push({ what: 'shorter', rule: 'Keep answers shorter.' });
  }
  // What a customer wrote, or anything about one person, can't become a rule.
  const theirs = new Set(words(question).filter((w) => w.length >= 4));
  const old = new Set(words(draft));
  return out.filter(
    (c) =>
      !/\[(name|email|link|number)\]|\d/.test(c.rule) &&
      !words(c.what.slice(c.what.indexOf(':') + 1)).some((w) => theirs.has(w) && !old.has(w)),
  );
}

/** One run of up to three words that took the place of another, in the same sentence. */
function swapped(a: string, b: string): { from: string; to: string } | null {
  const [x, y] = [a.split(' '), b.split(' ')];
  let start = 0;
  while (start < x.length && start < y.length && x[start] === y[start]) start++;
  let end = 0;
  while (
    end < x.length - start &&
    end < y.length - start &&
    x[x.length - 1 - end] === y[y.length - 1 - end]
  )
    end++;
  const from = x.slice(start, x.length - end);
  const to = y.slice(start, y.length - end);
  return start + end < 2 || from.length === 0 || from.length > 3 || to.length > 3
    ? null
    : { from: from.join(' '), to: to.join(' ') };
}

export interface LessonIdea {
  what: string;
  rule: string;
  times: number;
}

/** Changes people made at least three times and that nobody has said yes or no to. */
export function lessonIdeas(ctx: Ctx): LessonIdea[] {
  return ctx.db
    .prepare(
      `SELECT c.what, min(c.rule) AS rule, count(*) AS times FROM ai_changes c
       WHERE c.what NOT IN (SELECT what FROM ai_lessons WHERE what IS NOT NULL)
       GROUP BY c.what HAVING count(*) >= ? ORDER BY times DESC, c.what LIMIT 20`,
    )
    .all(SAME_TIMES) as LessonIdea[];
}

// ---------------------------------------------------------------- Lessons

export interface Lesson {
  id: string;
  rule: string;
  by: string | null;
  createdAt: string;
}

const ruleSchema = z.string().trim().min(3, 'write a few words').max(300).transform(hideNumbers);
const MAX_LESSONS = 40;
const NOW = "SELECT id, rule, by_name AS \"by\", created_at AS createdAt FROM ai_lessons WHERE ended_at IS NULL AND rule <> ''"; // prettier-ignore

export const listLessons = (ctx: Ctx): Lesson[] =>
  ctx.db.prepare(`${NOW} ORDER BY created_at, id`).all() as Lesson[];

function insert(ctx: Ctx, rule: string, what: string | null): string {
  const id = ctx.newId();
  ctx.db
    .prepare('INSERT INTO ai_lessons (id, rule, what, by_name, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, rule, what, ctx.actor?.name ?? null, timestamp(ctx));
  return id;
}

/** A person's yes or no to "always do this?". A no is kept too, so SAM doesn't ask again. */
export function answerIdea(ctx: Ctx, what: string, yes: boolean): Lesson[] {
  const idea = lessonIdeas(ctx).find((i) => i.what === what);
  if (idea === undefined) throw notFound('Change', what);
  if (yes) room(ctx);
  insert(ctx, yes ? idea.rule : '', what);
  return listLessons(ctx);
}

function room(ctx: Ctx): void {
  if (listLessons(ctx).length >= MAX_LESSONS) {
    throw new SamError(
      'CONFLICT',
      `The AI can follow ${String(MAX_LESSONS)} lessons. Delete one you no longer need first.`,
    );
  }
}

/** Writes a lesson, or changes one: the old one is kept, to go back to. */
export function saveLesson(ctx: Ctx, rule: unknown, id?: string): Lesson[] {
  const text = parseInput(ruleSchema, rule, 'lesson');
  ctx.db.transaction(() => {
    if (id === undefined) room(ctx);
    else endLesson(ctx, id);
    insert(ctx, text, null);
  })();
  return listLessons(ctx);
}

export function endLesson(ctx: Ctx, id: string): void {
  const done = ctx.db
    .prepare('UPDATE ai_lessons SET ended_at = ? WHERE id = ? AND ended_at IS NULL')
    .run(timestamp(ctx), id);
  if (done.changes === 0) throw notFound('Lesson', id);
}

/** The lessons as they were at the end of a day. What came later is set aside, not lost. */
export function lessonsBackTo(ctx: Ctx, day: unknown): Lesson[] {
  const end = `${parseInput(z.iso.date(), day, 'day')}T23:59:59.999Z`;
  const then = ctx.db
    .prepare(
      "SELECT rule FROM ai_lessons WHERE rule <> '' AND created_at <= ? AND (ended_at IS NULL OR ended_at > ?) ORDER BY created_at, id",
    )
    .pluck()
    .all(end, end) as string[];
  ctx.db.transaction(() => {
    const now = listLessons(ctx);
    for (const l of now) if (!then.includes(l.rule)) endLesson(ctx, l.id);
    for (const rule of then) if (!now.some((l) => l.rule === rule)) insert(ctx, rule, null);
  })();
  return listLessons(ctx);
}

/** What the AI is told when it writes, or '' without lessons. */
export function lessonNote(ctx: Ctx): string {
  const all = listLessons(ctx);
  return all.length === 0
    ? ''
    : `The team always corrects these, so do it right at once:\n${all.map((l) => `- ${l.rule}`).join('\n')}`;
}

// ---------------------------------------------------------------- Examples

export interface Example {
  id: string;
  question: string;
  draft: string | null;
  sent: string;
  createdAt: string;
}

const EXAMPLES =
  'SELECT id, question, draft, sent, created_at AS createdAt FROM ai_drafts WHERE sent IS NOT NULL';

export const listExamples = (ctx: Ctx, limit = 100): Example[] =>
  ctx.db.prepare(`${EXAMPLES} ORDER BY created_at DESC, id LIMIT ?`).all(limit) as Example[];

export function deleteExample(ctx: Ctx, id: string): void {
  if (ctx.db.prepare('DELETE FROM ai_drafts WHERE id = ?').run(id).changes === 0) {
    throw notFound('Example', id);
  }
}

/** The answers people sent before to questions like this one, the best first. */
export function examplesFor(ctx: Ctx, question: string, most = 3): Example[] {
  const main = mainWords(question);
  if (main.length === 0) return [];
  // shortcut: compares with the newest 1,000 answers, move to a search index when that is slow
  return listExamples(ctx, 1000)
    .map((e) => ({ e, fit: sharesMeaning(question, e.question) }))
    .filter((x) => x.fit >= 0.5)
    .sort((a, b) => b.fit - a.fit)
    .slice(0, most)
    .map((x) => x.e);
}

/** Forgets everything learned from one customer: their examples, and what they changed. */
export function forgetCustomer(ctx: Ctx, contactId: string): number {
  return ctx.db.prepare('DELETE FROM ai_drafts WHERE contact_id = ?').run(contactId).changes;
}

// ---------------------------------------------------------------- Not sure

/** Counts a question the business's own texts and records don't answer. */
export function noteUnsure(ctx: Ctx, question: string): void {
  const text = short(ctx, question).replace(/\s+/g, ' ').slice(0, 300);
  if (text === '') return;
  ctx.db
    .prepare('INSERT INTO ai_unsure (id, question, at) VALUES (?, ?, ?)')
    .run(ctx.newId(), text, timestamp(ctx));
}

export interface UnsureTopic {
  ids: string[];
  question: string;
  times: number;
  lastAt: string;
}

/** What the AI could not answer, like questions together, the most asked first. */
export function unsureTopics(ctx: Ctx): UnsureTopic[] {
  const rows = ctx.db
    .prepare('SELECT id, question, at FROM ai_unsure ORDER BY at DESC, id DESC LIMIT 500')
    .all() as { id: string; question: string; at: string }[];
  const topics: UnsureTopic[] = [];
  for (const r of rows) {
    const same = topics.find((t) => sharesMeaning(r.question, t.question) >= 0.6);
    if (same === undefined) {
      topics.push({ ids: [r.id], question: r.question, times: 1, lastAt: r.at });
    } else {
      same.ids.push(r.id);
      same.times++;
    }
  }
  return topics.sort((a, b) => b.times - a.times).slice(0, 50);
}

/** An article now answers them, or nobody needs them. */
export function clearUnsure(ctx: Ctx, ids: string[]): void {
  ctx.db
    .prepare('DELETE FROM ai_unsure WHERE id IN (SELECT value FROM json_each(?))')
    .run(JSON.stringify(ids));
}

// ---------------------------------------------------------------- Take it with you

const fileSchema = z.object({
  format: z.literal('sam-ai-lessons'),
  version: z.literal(1),
  lessons: z.array(z.string().trim().min(3).max(300)).max(1000),
  skills: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(100),
        useWhen: z.string().trim().min(4).max(300),
        instructions: z.string().trim().min(10).max(4000),
      }),
    )
    .max(500),
  facts: z.array(z.string().trim().min(3).max(200)).max(500),
  writingStyle: z.string().max(1000).nullable(),
  examples: z
    .array(
      z.object({ question: z.string().max(MAX_TEXT), answer: z.string().min(1).max(MAX_TEXT) }),
    )
    .max(20_000),
});
export type LessonFile = z.output<typeof fileSchema>;
export const readLessonFile = (input: unknown): LessonFile =>
  parseInput(fileSchema, input, 'AI file');

/** Adds the examples of a file; those that are here already stay as they are. */
export function addExamples(ctx: Ctx, examples: LessonFile['examples']): number {
  const add = ctx.db.prepare(
    `INSERT INTO ai_drafts (id, kind, question, sent, created_at) SELECT ?, 'mail', ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM ai_drafts WHERE question = ? AND sent = ?)`,
  );
  let added = 0;
  for (const e of examples) {
    const [q, a] = [short(ctx, e.question), short(ctx, e.answer)];
    added += add.run(ctx.newId(), q, a, timestamp(ctx), q, a).changes;
  }
  return added;
}
