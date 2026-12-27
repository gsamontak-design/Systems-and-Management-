import { z } from 'zod';
import { aiStopped } from '../ai/aiSwitch.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { audit } from '../team/audit.js';

/**
 * AI answers to texts and WhatsApp messages, with the rules of the website chat
 * (chatAnswers.ts): off at first, a switch for each channel, only from the owner's published
 * articles and files. Here is everything except the asking and sending (ai/answerTexts.ts).
 */
const KEY = 'text_answers';

const settingsInput = z
  .object({
    sms: z.boolean(),
    whatsapp: z.boolean(),
    /** Most answers in one conversation before a person takes over. */
    most: z.number().int().min(1).max(10),
  })
  .strict();
export type TextAnswerSettings = z.infer<typeof settingsInput>;

export function getTextAnswers(ctx: Ctx): TextAnswerSettings {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row === undefined
    ? { sms: false, whatsapp: false, most: 3 }
    : (JSON.parse(row.value) as TextAnswerSettings);
}

/** Saves the settings. Only an owner may let the AI answer customers by itself. */
export function saveTextAnswers(
  ctx: Ctx,
  input: TextAnswerSettings,
  options: { isOwner: boolean },
): TextAnswerSettings {
  const v = parseInput(settingsInput, input, 'answers to texts');
  const before = getTextAnswers(ctx);
  if (((v.sms && !before.sms) || (v.whatsapp && !before.whatsapp)) && !options.isOwner) {
    throw new SamError('FORBIDDEN', 'Only an owner can let the AI answer customers by itself');
  }
  const on = [v.sms ? 'texts' : '', v.whatsapp ? 'WhatsApp messages' : ''].filter((x) => x !== '');
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(KEY, JSON.stringify(v));
    audit(ctx, {
      action: 'text_answers.changed',
      summary:
        on.length === 0
          ? 'Switched off AI answers to texts and WhatsApp'
          : `Let the AI answer ${on.join(' and ')} by itself, at most ${String(v.most)} in one conversation`,
    });
  })();
  return v;
}

export interface TextAnswer {
  id: string;
  conversationId: string;
  messageId: string;
  question: string;
  answer: string | null;
  /** Names of the articles and files it is based on. */
  sources: string[];
  status: 'waiting' | 'sent' | 'no_article' | 'skipped';
  wrong: boolean;
  createdAt: string;
}

const answers = (ctx: Ctx, where: string, ...params: unknown[]): TextAnswer[] =>
  (
    ctx.db
      .prepare(
        `SELECT id, conversation_id AS conversationId, message_id AS messageId, question, answer,
           sources, status, wrong, created_at AS createdAt FROM text_answers ${where}`,
      )
      .all(...params) as (Omit<TextAnswer, 'sources' | 'wrong'> & {
      sources: string;
      wrong: number;
    })[]
  ).map((r) => ({ ...r, sources: JSON.parse(r.sources) as string[], wrong: r.wrong === 1 }));

export const waitingTexts = (ctx: Ctx): TextAnswer[] =>
  answers(ctx, "WHERE status = 'waiting' ORDER BY created_at, id LIMIT 50");

export type TextHandover = 'customer' | 'team' | 'unknown' | 'upset' | 'limit';

export function textHandover(
  ctx: Ctx,
  conversationId: string,
): { why: TextHandover; at: string } | null {
  const row = ctx.db
    .prepare('SELECT why, at FROM text_handovers WHERE conversation_id = ?')
    .get(conversationId) as { why: TextHandover; at: string } | undefined;
  return row ?? null;
}

/** A new text: it waits for the AI when that is on for its channel and nobody took over. */
export function queueText(
  ctx: Ctx,
  m: {
    conversationId: string;
    messageId: string;
    via: 'sms' | 'whatsapp';
    text: string;
    at: string;
  },
): void {
  if (m.text.trim() === '' || !getTextAnswers(ctx)[m.via] || aiStopped(ctx) !== null) return;
  if (textHandover(ctx, m.conversationId) !== null) return;
  ctx.db
    .prepare(
      `INSERT INTO text_answers (id, conversation_id, message_id, question, status, created_at)
       VALUES (?, ?, ?, ?, 'waiting', ?)`,
    )
    .run(ctx.newId(), m.conversationId, m.messageId, m.text, m.at);
}

/** A person answers from here on; the AI stays quiet until the conversation is done. */
export function handOverText(ctx: Ctx, conversationId: string, why: TextHandover): void {
  if (
    ctx.db.prepare('SELECT 1 FROM mail_conversations WHERE id = ?').get(conversationId) ===
    undefined
  ) {
    throw notFound('Conversation', conversationId);
  }
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'INSERT INTO text_handovers (conversation_id, why, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
      )
      .run(conversationId, why, timestamp(ctx));
    ctx.db
      .prepare(
        "UPDATE text_answers SET status = 'skipped' WHERE conversation_id = ? AND status = 'waiting'",
      )
      .run(conversationId);
  })();
}

/** Lets the AI answer this conversation again, from the next message on. */
export function giveTextToAi(ctx: Ctx, conversationId: string): void {
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM text_handovers WHERE conversation_id = ?').run(conversationId);
    ctx.db
      .prepare('UPDATE text_answers SET counts = 0 WHERE conversation_id = ?')
      .run(conversationId);
  })();
}

/** How many answers the AI gave since the conversation was last done or given back to it. */
export const textAnswerCount = (ctx: Ctx, conversationId: string): number =>
  ctx.db
    .prepare(
      "SELECT count(*) FROM text_answers WHERE conversation_id = ? AND status = 'sent' AND counts = 1",
    )
    .pluck()
    .get(conversationId) as number;

export function finishTextAnswer(
  ctx: Ctx,
  id: string,
  result:
    { status: 'no_article' | 'skipped' } | { status: 'sent'; answer: string; sources: string[] },
): void {
  ctx.db
    .prepare('UPDATE text_answers SET status = ?, answer = ?, sources = ? WHERE id = ?')
    .run(
      result.status,
      result.status === 'sent' ? result.answer : null,
      JSON.stringify(result.status === 'sent' ? result.sources : []),
      id,
    );
}

/** The team says an answer was wrong, or takes that back. */
export function markTextAnswerWrong(ctx: Ctx, id: string, wrong: boolean): TextAnswer {
  const done = ctx.db
    .prepare("UPDATE text_answers SET wrong = ? WHERE id = ? AND status = 'sent'")
    .run(wrong ? 1 : 0, id);
  const [a] = answers(ctx, 'WHERE id = ?', id);
  if (done.changes === 0 || a === undefined) throw notFound('AI answer', id);
  return a;
}

/** What the AI did in one conversation, for the team. */
export const textAi = (ctx: Ctx, conversationId: string) => ({
  handover: textHandover(ctx, conversationId),
  answers: answers(
    ctx,
    "WHERE conversation_id = ? AND status = 'sent' ORDER BY created_at, id",
    conversationId,
  ),
});

export interface TextAnswerResults {
  sent: number;
  wrong: number;
  /** Conversations a person took over, or was asked to. */
  handedOver: number;
  /** The newest answers, with what they are based on. */
  latest: TextAnswer[];
  /** Questions no article answered, newest first. */
  noArticle: TextAnswer[];
}

export function textAnswerResults(ctx: Ctx, days = 30): TextAnswerResults {
  const span = parseInput(z.number().int().min(1).max(366), days, 'number of days');
  const since = new Date(ctx.now().getTime() - span * 86_400_000).toISOString();
  const rows = answers(ctx, 'WHERE created_at >= ? ORDER BY created_at DESC, id DESC', since);
  const sent = rows.filter((r) => r.status === 'sent');
  return {
    sent: sent.length,
    wrong: sent.filter((r) => r.wrong).length,
    handedOver: ctx.db
      .prepare('SELECT count(*) FROM text_handovers WHERE at >= ?')
      .pluck()
      .get(since) as number,
    latest: sent.slice(0, 20),
    noArticle: rows.filter((r) => r.status === 'no_article').slice(0, 50),
  };
}
