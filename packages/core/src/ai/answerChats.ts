import { sealedFor } from '../security/sealed.js';
import { chatMessages, getChat } from '../channels/chat.js';
import {
  answersAlone,
  answerWithoutAi,
  chatAi,
  getAiAnswers,
  handOver,
  markSent,
  replyAsAi,
  saveSuggestion,
  setAnswerStatus,
  setTeamText,
  unknownWords,
  waitingQuestions,
  type AiAnswer,
} from '../channels/chatAnswers.js';
import { BOT_MARK, CHECKED_MARK } from '../channels/chatMarks.js';
import type { Ctx } from '../crm/context.js';
import { isSamError, SamError } from '../errors.js';
import { getRelayConnection, relayPublicBaseUrl } from '../relay/relay.js';
import { inLanguage, searchArticleVersions, teamLanguage } from '../service/articleVersions.js';
import { getArticle, searchArticles, type ArticleMatch } from '../service/knowledge.js';
import { searchFiles } from '../service/knowledgeFiles.js';
import { mainWords } from '../service/searchWords.js';
import { getSettings } from '../settings/settings.js';
import { guessLanguage, languageName } from '../util/languages.js';
import { aiStopped } from './aiSwitch.js';
import { asData } from './assistant.js';
import { visitorTurn, type Turn } from './askVisitors.js';
import { businessFacts, tidyWriting } from './guard.js';
import { noteUnsure } from './lessons.js';
import type { ChatModel } from './model.js';
import { mayAnswerAlone } from './topics.js';
import {
  askJson,
  DATA_RULE,
  keepsFacts,
  saysTooMuch,
  translateText,
  within,
  type Translation,
} from './visitorTalk.js';

/**
 * Asks the on-device AI to answer visitors, from published help articles and files marked OK for
 * customers and nothing else. The model gets no tools and no records: only those texts, this
 * chat, and the question, all marked as data. What it writes is then checked here, by plain
 * rules, against the texts it was given; anything not in them is not sent.
 */

/** How long a visitor may wait for the AI before the instant answers take over. */
export const ANSWER_LIMIT_MS = 30_000;
/** Nobody is waiting on screen for a suggestion or a translation. */
const QUIET_LIMIT_MS = 120_000;

// ---------------------------------------------------------------- Searching by meaning

/** Other words an article about this might use, from the AI. */
async function otherWords(
  ctx: Ctx,
  model: ChatModel,
  text: string,
  signal?: AbortSignal,
): Promise<string> {
  const r = await askJson(
    model,
    [
      {
        role: 'system',
        content: `You help search a small business's help articles, written in ${languageName(teamLanguage(ctx))}. ${DATA_RULE}`,
      },
      {
        role: 'user',
        content: `List up to 8 single words, in ${languageName(teamLanguage(ctx))}, that an article answering this could use. Think of what is meant, not only of the words used.\n${asData(text.slice(0, 500))}`,
      },
    ],
    { words: { type: 'array', items: { type: 'string' }, maxItems: 8 } },
    signal,
  );
  const words = Array.isArray(r.words) ? r.words : [];
  return words
    .filter((w): w is string => typeof w === 'string')
    .slice(0, 8)
    .join(' ');
}

/** Finds articles by what is meant: the words typed, and others the AI thinks of. */
export async function searchByMeaning(
  ctx: Ctx,
  model: ChatModel,
  text: string,
): Promise<ArticleMatch[]> {
  const words = await within(ANSWER_LIMIT_MS, (signal) => otherWords(ctx, model, text, signal));
  const both = [...searchArticles(ctx, words), ...searchArticles(ctx, text)];
  return both.filter((m, i) => both.findIndex((x) => x.article.id === m.article.id) === i);
}

// ---------------------------------------------------------------- Translating

export { keepsFacts, translateText, type Translation };

/** A reply in the visitor's language, for the person sending it to look at first. */
export function translateReply(
  ctx: Ctx,
  model: ChatModel,
  chatId: string,
  text: string,
): Promise<Translation & { language: string }> {
  const { language } = chatAi(ctx, chatId);
  if (language === null || language === teamLanguage(ctx)) {
    throw new SamError('CONFLICT', 'The visitor writes in your own language');
  }
  return within(QUIET_LIMIT_MS, async (signal) => ({
    ...(await translateText(model, text, language, signal)),
    language,
  }));
}

/** A first translation of a help article, to read and correct before saving. */
export async function draftArticleVersion(
  ctx: Ctx,
  model: ChatModel,
  articleId: string,
  language: string,
): Promise<{ title: string; body: string; exact: boolean }> {
  const a = getArticle(ctx, articleId);
  if (a.body.length > 3000) {
    throw new SamError(
      'CONFLICT',
      'This article is too long for the AI to translate in one go. Paste your own translation.',
    );
  }
  const title = await within(QUIET_LIMIT_MS, (s) => translateText(model, a.title, language, s));
  const body = await within(QUIET_LIMIT_MS, (s) => translateText(model, a.body, language, s));
  return { title: title.text, body: body.text, exact: title.exact && body.exact };
}

/**
 * Puts what visitors wrote in another language into the team's, a few at a time. Returns how many
 * it did. One the AI can't do is only tried again when someone asks for that chat.
 */
export async function translateChats(ctx: Ctx, model: ChatModel, chatId?: string): Promise<number> {
  const mine = teamLanguage(ctx);
  const rows = ctx.db
    .prepare(
      `SELECT m.id, m.text FROM chat_messages m JOIN chats c ON c.id = m.chat_id
       WHERE m.direction = 'in' AND (m.team_text IS NULL OR (m.team_text = '' AND c.id = ?)) AND c.language IS NOT NULL
         AND c.language <> ? AND c.status = 'open' AND (? IS NULL OR c.id = ?)
         AND m.id NOT IN (SELECT message_id FROM chat_files)
         AND NOT EXISTS (SELECT 1 FROM sealed_clients s WHERE s.ai_may_read = 0 AND (s.contact_id = c.contact_id
           OR s.company_id = (SELECT company_id FROM contacts WHERE id = c.contact_id)))
       ORDER BY m.created_at DESC LIMIT ?`,
    )
    .all(chatId ?? null, mine, chatId ?? null, chatId ?? null, chatId === undefined ? 3 : 20) as {
    id: string;
    text: string;
  }[];
  let done = 0;
  for (const m of rows) {
    // "OK" in a Spanish chat may well be in the team's language already.
    const own = guessLanguage(m.text) === mine;
    try {
      const text = own
        ? m.text
        : (await within(QUIET_LIMIT_MS, (signal) => translateText(model, m.text, mine, signal)))
            .text;
      setTeamText(ctx, m.id, text);
      done++;
    } catch (error) {
      if (!isSamError(error)) throw error;
      setTeamText(ctx, m.id, '');
    }
  }
  return done;
}

// ---------------------------------------------------------------- Answering

/** Why an answer may not be sent, or null when all of it comes from the texts. */
export function notInTexts(answer: string, texts: readonly string[], own: string): string | null {
  const tooMuch = saysTooMuch(answer, texts, own);
  if (tooMuch !== null) return tooMuch;
  const all = texts.join('\n').toLowerCase();
  const words = mainWords(answer).filter((w) => w.length > 3);
  const known = words.filter((w) => all.includes(w.slice(0, 5)));
  return known.length < words.length * 0.6 ? 'not from the articles' : null;
}

export interface Written {
  answer: string;
  teamAnswer: string | null;
  sources: string[];
}

export interface Asked {
  question: string;
  /** What was said before, oldest first. */
  before: { from: string; text: string }[];
  /** Who asks, e.g. "visitors on the website". */
  who: string;
}

/** Asks once with these texts. Null when they don't hold the answer, or it didn't pass. */
async function answerFrom(
  ctx: Ctx,
  model: ChatModel,
  asked: Asked,
  articles: ArticleMatch[],
  signal: AbortSignal,
): Promise<{ text: string; used: ArticleMatch[]; files: string[] } | null> {
  const files = searchFiles(ctx, asked.question, 'customers', 3);
  if (articles.length + files.length === 0) return null;
  const texts = [
    ...articles.map((m) => ({ title: m.article.title, text: m.article.body.slice(0, 3000) })),
    ...files.map((f) => ({ title: f.file, text: f.text })),
  ];
  const r = await askJson(
    model,
    [
      {
        role: 'system',
        content:
          `You answer ${asked.who} of ${getSettings(ctx)?.businessName ?? 'a small business'}. ${DATA_RULE} ` +
          'Use only what the numbered texts say. If they do not clearly answer the question, set found to false and leave answer empty. ' +
          'Never add prices, promises, discounts, links, or anything else that is not in the texts. Never say you will do something. ' +
          `Answer in one to three short, friendly sentences in ${languageName(teamLanguage(ctx))}, without markdown.`,
      },
      {
        role: 'user',
        content: asData({
          texts: texts.map((t, i) => ({ number: i + 1, ...t })),
          earlierInThisChat: asked.before,
          question: asked.question,
        }),
      },
    ],
    {
      found: { type: 'boolean' },
      usedTexts: { type: 'array', items: { type: 'integer' }, maxItems: 6 },
      answer: { type: 'string' },
    },
    signal,
  );
  const text = typeof r.answer === 'string' ? tidyWriting(r.answer, { plain: true }) : '';
  if (r.found !== true || text === '') return null;
  const sources = texts.map((t) => `${t.title}\n${t.text}`);
  if (notInTexts(text, sources, businessFacts(ctx)) !== null) return null;
  const used = Array.isArray(r.usedTexts) ? (r.usedTexts as unknown[]) : [];
  const names = files.filter((_f, i) => used.includes(articles.length + i + 1)).map((f) => f.file);
  return {
    text,
    used: articles.filter((_a, i) => used.includes(i + 1)),
    files: [...new Set(names)],
  };
}

async function writeAnswer(
  ctx: Ctx,
  model: ChatModel,
  a: AiAnswer,
  signal: AbortSignal,
): Promise<Written | null> {
  const mine = teamLanguage(ctx);
  const theirs = chatAi(ctx, a.chatId).language ?? mine;
  const messages = chatMessages(ctx, a.chatId);
  const at = messages.findIndex((m) => m.id === a.messageId);
  let question = a.question.slice(0, 1000);
  const native = theirs === mine ? [] : searchArticleVersions(ctx, question, 2);
  if (theirs !== mine) {
    question = (await translateText(model, question, mine, signal)).text;
    setTeamText(ctx, a.messageId, question);
  }
  return answerInWords(
    ctx,
    model,
    {
      question,
      who: 'visitors on the website',
      before: messages.slice(Math.max(0, at - 6), at).map((m) => ({
        from: m.direction === 'in' ? 'visitor' : 'us',
        text: m.text.slice(0, 500),
      })),
    },
    { native, theirs },
    signal,
  );
}

/**
 * The answer to a question in the team's language, in the asker's own (`theirs`), with links to
 * the articles it came from; null when the articles and files don't hold it.
 */
export async function answerInWords(
  ctx: Ctx,
  model: ChatModel,
  asked: Asked,
  { native, theirs }: { native: ArticleMatch[]; theirs: string },
  signal: AbortSignal,
): Promise<Written | null> {
  const mine = teamLanguage(ctx);
  const { question } = asked;
  const direct = searchArticles(ctx, question, { publishedOnly: true, limit: 3 });
  const first = [...native, ...direct]
    .filter((m, i, all) => all.findIndex((x) => x.article.id === m.article.id) === i)
    .slice(0, 3);
  let found = await answerFrom(ctx, model, asked, first, signal);
  if (found === null) {
    // Perhaps the articles call it something else.
    const words = await otherWords(ctx, model, question, signal);
    const more = searchArticles(ctx, words, { publishedOnly: true, limit: 3 }).filter(
      (m) => !first.some((f) => f.article.id === m.article.id),
    );
    if (more.length > 0) found = await answerFrom(ctx, model, asked, more, signal);
  }
  if (found === null) return null;
  let answer = found.text;
  if (theirs !== mine) {
    const t = await translateText(model, answer, theirs, signal);
    if (!t.exact) return null;
    answer = t.text;
  }
  // Links are added here, from SAM's own records: the model never writes one.
  const conn = getRelayConnection(ctx);
  const links =
    conn === null
      ? []
      : inLanguage(ctx, found.used, theirs).map((m) => {
          const lang = m.version === undefined ? '' : `?lang=${m.version.language}`;
          const title = m.version?.title ?? m.article.title;
          return `${title}: ${relayPublicBaseUrl(conn)}/help/${m.article.slug}${lang}`;
        });
  return {
    answer: [answer, ...links].join('\n'),
    teamAnswer: theirs === mine ? null : found.text,
    sources: [...found.used.map((m) => m.article.title), ...found.files],
  };
}

/** Whether this question no longer needs the AI: a person answered, or the chat moved on. */
function settled(ctx: Ctx, a: AiAnswer): boolean {
  if (getChat(ctx, a.chatId).status !== 'open') return true;
  if (chatAi(ctx, a.chatId).handedOverAt !== null) return true;
  const messages = chatMessages(ctx, a.chatId);
  const after = messages.slice(messages.findIndex((m) => m.id === a.messageId) + 1);
  const files = new Set(
    (ctx.db.prepare('SELECT message_id AS id FROM chat_files').all() as { id: string }[]).map(
      (r) => r.id,
    ),
  );
  return after.some((m) =>
    m.direction === 'in'
      ? !files.has(m.id)
      : !m.text.startsWith(BOT_MARK) || m.text.startsWith(CHECKED_MARK),
  );
}

/** Nothing in the articles: say so and offer a person; the second time in a row, get one. */
function sayUnknown(ctx: Ctx, a: AiAnswer, turn: Turn | null = null): void {
  noteUnsure(ctx, a.question);
  setAnswerStatus(ctx, a.id, 'no_article');
  const before = ctx.db
    .prepare(
      "SELECT status FROM ai_answers WHERE chat_id = ? AND id <> ? AND status IN ('sent', 'no_article') ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .get(a.chatId, a.id) as { status: string } | undefined;
  if (before?.status === 'no_article') handOver(ctx, a.chatId, 'ai');
  else {
    const words = [unknownWords(chatAi(ctx, a.chatId).language), turn?.say() ?? ''];
    replyAsAi(ctx, a.chatId, words.filter((w) => w !== '').join('\n\n'));
  }
}

/** Goes on with the owner's questions, after answering what the visitor asked, if anything. */
function takeTurn(ctx: Ctx, a: AiAnswer, turn: Turn, written: Written | null): void {
  ctx.db.transaction(() => {
    if (written === null && turn.asks && a.question.includes('?')) {
      sayUnknown(ctx, a, turn);
      return;
    }
    const text = [written?.answer ?? '', turn.say()].filter((t) => t !== '').join('\n\n');
    const reply = text === '' ? null : replyAsAi(ctx, a.chatId, text, written?.teamAnswer ?? null);
    if (written === null || reply === null) setAnswerStatus(ctx, a.id, 'skipped');
    else {
      saveSuggestion(ctx, a.id, written);
      markSent(ctx, a.id, reply.id);
    }
  })();
}

/**
 * Works through the questions waiting for the AI. Without a model, with all AI switched off, or
 * once it proves too slow, visitors get the instant answers at once instead.
 */
export async function answerChats(
  ctx: Ctx,
  model: ChatModel | null,
  options: { limitMs?: number } = {},
): Promise<{ answered: number; suggested: number; unknown: number; without: number }> {
  const result = { answered: 0, suggested: 0, unknown: 0, without: 0 };
  let ai = model;
  for (const a of waitingQuestions(ctx)) {
    if (settled(ctx, a)) {
      setAnswerStatus(ctx, a.id, 'skipped');
      continue;
    }
    const settings = getAiAnswers(ctx);
    const alone = answersAlone(settings);
    const sealed = sealedFor(ctx, 'ai', { contactId: getChat(ctx, a.chatId).contactId });
    if (ai === null || !settings.on || aiStopped(ctx) !== null || sealed) {
      answerWithoutAi(ctx, a);
      result.without++;
      continue;
    }
    const usable = ai;
    let written: Written | null;
    let turn: Turn | null;
    try {
      [written, turn] = await within(
        options.limitMs ?? (alone ? ANSWER_LIMIT_MS : QUIET_LIMIT_MS),
        async (signal) => {
          const next = alone ? await visitorTurn(ctx, usable, a.chatId, signal) : null;
          const asks = next === null || next.asks;
          return [asks ? await writeAnswer(ctx, usable, a, signal) : null, next] as const;
        },
      );
    } catch (error) {
      if (!isSamError(error)) throw error;
      ai = null; // Slow or not running: nobody else in this round has to wait for it.
      if (chatStillWaits(ctx, a)) answerWithoutAi(ctx, a);
      result.without++;
      continue;
    }
    // Someone may have joined, or switched the AI off, while it was thinking.
    if (!chatStillWaits(ctx, a) || settled(ctx, a)) continue;
    const now = getAiAnswers(ctx);
    if (!now.on || aiStopped(ctx) !== null) {
      answerWithoutAi(ctx, a);
      result.without++;
    } else if (written !== null && answersAlone(now) && !mayAnswerAlone(ctx, written.sources)) {
      // The owner keeps this topic for people: one is asked for, with the AI's answer ready.
      handOver(ctx, a.chatId, 'ai');
      saveSuggestion(ctx, a.id, written);
      result.suggested++;
    } else if (turn !== null && answersAlone(now)) {
      takeTurn(ctx, a, turn, written);
      result.answered++;
    } else if (written === null) {
      if (answersAlone(now)) sayUnknown(ctx, a);
      else {
        noteUnsure(ctx, a.question);
        setAnswerStatus(ctx, a.id, 'no_article');
      }
      result.unknown++;
    } else {
      saveSuggestion(ctx, a.id, written);
      if (answersAlone(now)) {
        const reply = replyAsAi(ctx, a.chatId, written.answer, written.teamAnswer);
        markSent(ctx, a.id, reply.id);
        result.answered++;
      } else result.suggested++;
    }
  }
  return result;
}

/** The question is still in the queue (the chat may have been erased or handed over). */
const chatStillWaits = (ctx: Ctx, a: AiAnswer): boolean =>
  ctx.db.prepare("SELECT 1 FROM ai_answers WHERE id = ? AND status = 'waiting'").get(a.id) !==
  undefined;
