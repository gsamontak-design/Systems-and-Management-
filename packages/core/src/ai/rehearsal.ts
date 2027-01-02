import { createHash } from 'node:crypto';
import { z } from 'zod';
import { BOT_MARK } from '../channels/chatMarks.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { isSamError, SamError } from '../errors.js';
import { sealedFor } from '../security/sealed.js';
import { teamLanguage } from '../service/articleVersions.js';
import { guessLanguage } from '../util/languages.js';
import { readMeta, writeMeta } from '../util/meta.js';
import { answerInWords } from './answerChats.js';
import type { ChatModel } from './model.js';
import { aiTopics, topicOf } from './topics.js';
import { translateText, within } from './visitorTalk.js';

/**
 * A rehearsal: the AI answers questions customers really asked, as it would answer them live,
 * without being shown what the team answered. A person puts both side by side and marks the AI's.
 * Nothing here can reach a customer: this file only reads messages, asks the model, and writes
 * to rehearsal_items.
 */

const MARKS = ['same', 'better', 'worse', 'wrong'] as const;
export type RehearsalMark = (typeof MARKS)[number];
/** "On" is suggested above this share of good answers, and not before this many are marked. */
const GOOD_ENOUGH = 0.95;
const ENOUGH_MARKS = 10;
/** After an article changes, wait for the writer to finish before testing again. */
const SETTLE_MS = 30 * 60_000;
const LIMIT_MS = 120_000;
const KEY = 'rehearsal';

const startSchema = z
  .object({ from: z.iso.date(), to: z.iso.date(), most: z.int().min(1).max(200).default(30) })
  .strict()
  .refine((v) => v.from <= v.to, 'The first day is after the last');

interface Run {
  from: string;
  to: string;
  startedAt: string;
  /** What the answers depend on: the model and the texts customers may see. */
  basis: string;
}

interface Said {
  id: string;
  record: string;
  contactId: string | null;
  /** From the customer, from a person on the team, or from the AI. */
  from: 'customer' | 'us' | 'ai';
  text: string;
  at: string;
}

const TALKS = [
  `SELECT m.id, 'ticket:' || t.id AS record, t.contact_id AS contactId, m.body AS text, m.created_at AS at,
     CASE m.kind WHEN 'customer' THEN 'customer' ELSE 'us' END AS "from"
   FROM ticket_messages m JOIN tickets t ON t.id = m.ticket_id WHERE m.kind <> 'note'`,
  `SELECT m.id, 'chat:' || c.id AS record, c.contact_id AS contactId, m.text, m.created_at AS at,
     CASE WHEN m.direction = 'in' THEN 'customer' WHEN substr(m.text, 1, 1) = substr('${BOT_MARK}', 1, 1) THEN 'ai' ELSE 'us' END AS "from"
   FROM chat_messages m JOIN chats c ON c.id = m.chat_id`,
  `SELECT m.id, 'mail:' || c.id AS record, c.contact_id AS contactId, m.body AS text, m.created_at AS at,
     CASE WHEN m.kind = 'in' THEN 'customer' WHEN m.body LIKE 'AI: %' OR m.body LIKE 'AI assistant of %' THEN 'ai' ELSE 'us' END AS "from"
   FROM mail_messages m JOIN mail_conversations c ON c.id = m.conversation_id WHERE m.kind <> 'note' AND m.problem IS NULL`,
];

/** Questions a person answered in the period, with what was said before, the newest first. */
function realAnswers(ctx: Ctx, from: string, to: string, most: number) {
  const found: { q: Said; question: string; before: unknown[]; real: string }[] = [];
  for (const sql of TALKS) {
    const all = ctx.db
      .prepare(
        `SELECT * FROM (${sql}) WHERE at >= ? AND at <= ? AND trim(text) <> '' ORDER BY record, at, id`,
      )
      .all(from, `${to}T23:59:59.999Z`) as Said[];
    let asked: Said[] = [];
    let before: Said[] = [];
    for (const [i, m] of all.entries()) {
      if (m.record !== all[i - 1]?.record) [asked, before] = [[], []];
      if (m.from === 'customer') {
        asked.push(m);
        continue;
      }
      const q = asked[0];
      if (q !== undefined && m.from === 'us') {
        found.push({
          q,
          question: asked.map((a) => a.text).join('\n').slice(0, 1000), // prettier-ignore
          before: before
            .slice(-6)
            .map((b) => ({ from: b.from === 'customer' ? 'customer' : 'us', text: b.text.slice(0, 500) })), // prettier-ignore
          real: m.text.slice(0, 4000),
        });
      }
      before = [...before, ...asked, m];
      asked = [];
    }
  }
  return found
    .filter((f) => !sealedFor(ctx, 'ai', { contactId: f.q.contactId }))
    .sort((a, b) => b.q.at.localeCompare(a.q.at))
    .slice(0, most);
}

function basis(ctx: Ctx, model: string): string {
  const texts = ctx.db
    .prepare(
      `SELECT title || '|' || body || '|' || coalesce(category, '') FROM kb_articles WHERE status = 'published'
       UNION ALL SELECT f.name || '|' || p.body FROM knowledge_passages p JOIN knowledge_files f ON f.id = p.file_id
         WHERE f.audience = 'customers' ORDER BY 1`,
    )
    .pluck()
    .all() as string[];
  return createHash('sha256').update([model, ...texts].join('\n')).digest('hex'); // prettier-ignore
}

/** Picks the questions. The answering is done one by one, in the background. */
export function startRehearsal(ctx: Ctx, model: string, input: unknown): { questions: number } {
  const v = parseInput(startSchema, input, 'rehearsal');
  const found = realAnswers(ctx, v.from, v.to, v.most);
  if (found.length === 0) {
    throw new SamError('CONFLICT', 'Nobody answered a customer in this time. Choose more days.');
  }
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM rehearsal_items').run();
    const add = ctx.db.prepare(
      `INSERT INTO rehearsal_items (id, record, contact_id, asked_at, question, before, real_answer, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting')`,
    );
    for (const f of found) {
      add.run(ctx.newId(), f.q.record, f.q.contactId, f.q.at, f.question, JSON.stringify(f.before), f.real); // prettier-ignore
    }
    const run: Run = { from: v.from, to: v.to, startedAt: timestamp(ctx), basis: basis(ctx, model) }; // prettier-ignore
    writeMeta(ctx, KEY, run);
  })();
  return { questions: found.length };
}

export function stopRehearsal(ctx: Ctx): void {
  ctx.db.prepare("DELETE FROM rehearsal_items WHERE status = 'waiting' AND answer IS NULL").run();
  ctx.db.prepare("UPDATE rehearsal_items SET status = 'done' WHERE status = 'waiting'").run();
}

/**
 * Asks everything once more when the model or an article changed since. An answer that stays the
 * same keeps its mark; one that changes has to be looked at again.
 */
export function retestRehearsal(ctx: Ctx, model: string, o: { now?: boolean } = {}): boolean {
  const run = readMeta(ctx, KEY) as Run | null;
  if (run === null) return false;
  const newest = ctx.db.prepare('SELECT max(updated_at) FROM kb_articles').pluck().get() as
    string | null;
  if (o.now !== true && newest !== null) {
    if (ctx.now().getTime() - Date.parse(newest) < SETTLE_MS) return false;
  }
  const now = basis(ctx, model);
  if (now === run.basis && o.now !== true) return false;
  ctx.db.transaction(() => {
    ctx.db.prepare("UPDATE rehearsal_items SET status = 'waiting'").run();
    writeMeta(ctx, KEY, { ...run, basis: now });
  })();
  return true;
}

export const rehearsalWaiting = (ctx: Ctx): number =>
  ctx.db
    .prepare("SELECT count(*) FROM rehearsal_items WHERE status = 'waiting'")
    .pluck()
    .get() as number;

interface Row {
  id: string;
  record: string;
  asked_at: string;
  question: string;
  before: string;
  real_answer: string;
  answer: string | null;
  sources: string;
  topic: string | null;
  status: 'waiting' | 'done';
  mark: RehearsalMark | null;
}

/** Answers the next question. False when there is none, or the AI doesn't work now. */
export async function rehearseNext(ctx: Ctx, model: ChatModel): Promise<boolean> {
  const row = ctx.db
    .prepare(
      "SELECT * FROM rehearsal_items WHERE status = 'waiting' ORDER BY asked_at DESC, id LIMIT 1",
    )
    .get() as Row | undefined;
  if (row === undefined) return false;
  const mine = teamLanguage(ctx);
  const theirs = guessLanguage(row.question) ?? mine;
  let written: Awaited<ReturnType<typeof answerInWords>>;
  try {
    written = await within(LIMIT_MS, async (signal) =>
      answerInWords(
        ctx,
        model,
        {
          question:
            theirs === mine
              ? row.question
              : (await translateText(model, row.question, mine, signal)).text,
          who: 'customers',
          before: JSON.parse(row.before) as { from: string; text: string }[],
        },
        // In the team's language, so a person can compare the two.
        { native: [], theirs: mine },
        signal,
      ),
    );
  } catch (error) {
    if (!isSamError(error)) throw error;
    return false; // Slow or not running: it stays waiting, for the next time.
  }
  const answer = written?.answer ?? '';
  const sources = written?.sources ?? [];
  ctx.db
    .prepare(
      `UPDATE rehearsal_items SET status = 'done', mark = CASE WHEN answer = ? THEN mark END,
         answer = ?, sources = ?, topic = ? WHERE id = ?`,
    )
    .run(answer, answer, JSON.stringify(sources), topicOf(ctx, sources), row.id);
  return true;
}

export function markRehearsal(ctx: Ctx, id: string, mark: unknown): void {
  const v = parseInput(z.enum(MARKS).nullable(), mark, 'mark');
  const done = ctx.db
    .prepare("UPDATE rehearsal_items SET mark = ? WHERE id = ? AND status = 'done' AND answer <> ''")
    .run(v, id); // prettier-ignore
  if (done.changes === 0) throw notFound('Answer', id);
}

export interface RehearsalTopic {
  topic: string;
  answers: number;
  marked: number;
  good: number;
  wrong: number;
  /** Good enough, often enough, to let the AI answer this by itself. */
  suggest: boolean;
  on: boolean;
}

export interface Rehearsal {
  run: { from: string; to: string; startedAt: string } | null;
  /** An article or the model changed since; SAM tests again by itself. */
  outdated: boolean;
  waiting: number;
  /** Questions the AI would have left to a person. */
  left: number;
  only: boolean;
  topics: RehearsalTopic[];
  items: {
    id: string;
    record: string;
    askedAt: string;
    question: string;
    realAnswer: string;
    /** Null while it waits; '' when the AI would have left it to a person. */
    answer: string | null;
    sources: string[];
    topic: string | null;
    mark: RehearsalMark | null;
  }[];
}

export function rehearsal(ctx: Ctx, model: string | null): Rehearsal {
  const run = readMeta(ctx, KEY) as Run | null;
  const rows = ctx.db
    .prepare('SELECT * FROM rehearsal_items ORDER BY asked_at DESC, id')
    .all() as Row[];
  const { only, on } = aiTopics(ctx);
  const answered = rows.filter((r) => r.answer !== null && r.answer !== '');
  const names = new Set([...answered.map((r) => r.topic ?? ''), ...on]);
  const topics = [...names].sort().map((topic) => {
    const mine = answered.filter((r) => r.topic === topic);
    const marked = mine.filter((r) => r.mark !== null);
    const good = marked.filter((r) => r.mark === 'same' || r.mark === 'better').length;
    return {
      topic,
      answers: mine.length,
      marked: marked.length,
      good,
      wrong: marked.filter((r) => r.mark === 'wrong').length,
      suggest: marked.length >= ENOUGH_MARKS && good / marked.length > GOOD_ENOUGH,
      on: on.includes(topic),
    };
  });
  return {
    run: run === null ? null : { from: run.from, to: run.to, startedAt: run.startedAt },
    outdated: run !== null && model !== null && basis(ctx, model) !== run.basis,
    waiting: rows.filter((r) => r.status === 'waiting').length,
    left: rows.filter((r) => r.answer === '').length,
    only,
    topics,
    items: rows.map((r) => ({
      id: r.id,
      record: r.record,
      askedAt: r.asked_at,
      question: r.question,
      realAnswer: r.real_answer,
      answer: r.answer,
      sources: JSON.parse(r.sources) as string[],
      topic: r.topic,
      mark: r.mark,
    })),
  };
}
