import { z } from 'zod';
import { aiStopped } from '../ai/aiSwitch.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { getRelayConnection } from '../relay/relay.js';
import { teamLanguage } from '../service/articleVersions.js';
import { getSettings } from '../settings/settings.js';
import { audit } from '../team/audit.js';
import { guessLanguage, type Language } from '../util/languages.js';
import {
  chatMessages,
  getChat,
  receiveChatMessage,
  replyToChat,
  type ChatMessage,
} from './chat.js';
import { answerVisitor } from './chatBot.js';
import { AI_MARK, BOT_MARK, CHECKED_MARK } from './chatMarks.js';
import { chatFiles, expectChatFile, type ChatFile } from './chatFiles.js';
import { asksQuestions, chatLead, stopQuestions, type ChatLead } from './chatQuestions.js';

/**
 * AI answers for people on the website. This is a switch of its own, apart from the rule that a
 * person approves what AI writes in automations: off at first; once on, the AI only suggests and
 * someone on the team presses Send, unless the owner lets it answer by itself. Here is everything
 * except the asking itself (ai/answerChats.ts): the settings, the questions waiting, handing over
 * to a person, and how the answers did.
 */
const KEY = 'ai_answers';

const settingsInput = z
  .object({
    on: z.boolean(),
    /** suggest: someone presses Send. auto: the AI answers visitors by itself. */
    mode: z.enum(['suggest', 'auto']),
    /** Translate what visitors write for the team. */
    translate: z.boolean(),
  })
  .strict();
export type AiAnswerSettings = z.infer<typeof settingsInput>;

export function getAiAnswers(ctx: Ctx): AiAnswerSettings {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row === undefined
    ? { on: false, mode: 'suggest', translate: false }
    : (JSON.parse(row.value) as AiAnswerSettings);
}

/** Whether the AI may answer visitors without anyone pressing Send. */
export const answersAlone = (s: AiAnswerSettings): boolean => s.on && s.mode === 'auto';

/** Saves the settings. Only an owner may let the AI answer customers by itself. */
export function saveAiAnswers(
  ctx: Ctx,
  input: AiAnswerSettings,
  options: { isOwner: boolean },
): AiAnswerSettings {
  const v = parseInput(settingsInput, input, 'AI answers');
  const before = getAiAnswers(ctx);
  if (answersAlone(v) && !answersAlone(before) && !options.isOwner) {
    throw new SamError('FORBIDDEN', 'Only an owner can let the AI answer customers by itself');
  }
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(KEY, JSON.stringify(v));
    audit(ctx, {
      action: 'ai_answers.changed',
      summary: !v.on
        ? 'Switched off AI answers for website visitors'
        : answersAlone(v)
          ? 'Let the AI answer website visitors by itself'
          : 'AI suggests answers for website visitors; the team sends them',
    });
  })();
  return v;
}

/**
 * Tells the chat bubble whether an AI answers first, so visitors read that before they write.
 * Safe to repeat. A relay from before this answers 404: then only each message says so.
 */
export async function publishChatAi(ctx: Ctx, fetchImpl: typeof fetch = fetch): Promise<void> {
  const conn = getRelayConnection(ctx);
  if (conn === null) return;
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/chat`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ai: answersAlone(getAiAnswers(ctx)) && aiStopped(ctx) === null }),
  });
  if (!res.ok && res.status !== 404 && res.status !== 405) {
    throw new SamError('CONFLICT', `The relay answered ${String(res.status)}`);
  }
}

// ---------------------------------------------------------------- Fixed words, in no need of AI

interface Phrases {
  /** Back to someone who only says hello. */
  hello: string;
  /** Nothing in the articles. */
  unknown: string;
  /** A person takes over. */
  handover: (business: string) => string;
}
const PHRASES: Partial<Record<Language, Phrases>> & { en: Phrases } = {
  en: {
    hello: 'Hi! What would you like to know?',
    unknown:
      'I can’t find the answer to that in our help articles. Would you like to talk to a person? Press “Talk to a person” or write “person”.',
    handover: (b) => `I’ve passed this chat to our team. Someone from ${b} will reply here.`,
  },
  es: {
    hello: '¡Hola! ¿Qué le gustaría saber?',
    unknown:
      'No encuentro la respuesta en nuestros artículos de ayuda. ¿Quiere hablar con una persona? Pulse “Talk to a person” o escriba “persona”.',
    handover: (b) => `He pasado este chat a nuestro equipo. Alguien de ${b} le responderá aquí.`,
  },
  fr: {
    hello: 'Bonjour ! Que souhaitez-vous savoir ?',
    unknown:
      'Je ne trouve pas la réponse dans nos articles d’aide. Voulez-vous parler à une personne ? Appuyez sur « Talk to a person » ou écrivez « personne ».',
    handover: (b) =>
      `J’ai transmis cette discussion à notre équipe. Quelqu’un de ${b} vous répondra ici.`,
  },
  de: {
    hello: 'Hallo! Was möchten Sie wissen?',
    unknown:
      'Ich finde die Antwort nicht in unseren Hilfeartikeln. Möchten Sie mit einem Menschen sprechen? Drücken Sie „Talk to a person“ oder schreiben Sie „Mensch“.',
    handover: (b) =>
      `Ich habe diesen Chat an unser Team übergeben. Jemand von ${b} antwortet Ihnen hier.`,
  },
  it: {
    hello: 'Buongiorno! Che cosa vorrebbe sapere?',
    unknown:
      'Non trovo la risposta nei nostri articoli di aiuto. Vuole parlare con una persona? Prema “Talk to a person” o scriva “persona”.',
    handover: (b) => `Ho passato questa chat al nostro team. Qualcuno di ${b} le risponderà qui.`,
  },
  pt: {
    hello: 'Olá! O que gostaria de saber?',
    unknown:
      'Não encontro a resposta nos nossos artigos de ajuda. Quer falar com uma pessoa? Carregue em “Talk to a person” ou escreva “pessoa”.',
    handover: (b) => `Passei esta conversa à nossa equipa. Alguém de ${b} vai responder aqui.`,
  },
  nl: {
    hello: 'Hallo! Wat wilt u weten?',
    unknown:
      'Ik kan het antwoord niet vinden in onze hulpartikelen. Wilt u met een mens praten? Druk op “Talk to a person” of schrijf “mens”.',
    handover: (b) => `Ik heb deze chat aan ons team doorgegeven. Iemand van ${b} antwoordt u hier.`,
  },
};
const phrases = (language: string | null): Phrases =>
  PHRASES[(language ?? 'en') as Language] ?? PHRASES.en;

export const handoverWords = (language: string | null, business: string): string =>
  phrases(language).handover(business);
export const unknownWords = (language: string | null): string => phrases(language).unknown;

const PERSON =
  /\b(?:(?:talk|speak|chat|connect me|put me through)\b.{0,20}\b(?:person|human|someone|agent|advisor|representative|manager|staff)|real (?:person|human)|human (?:please|agent)|customer service)\b|^\W*(?:an? )?(?:person|human|agent|persona|personne|mensch|pessoa|mens)\W*$/i;

/** Whether a message only says hello. */
export const saysHello = (text: string): boolean => HELLO.test(text);
/** Whether a message only says thanks, OK or bye. */
export const saysThanks = (text: string): boolean => THANKS.test(text);

/** Whether a message asks for a person instead of the AI. */
export const asksForPerson = (text: string): boolean => PERSON.test(text);

const HELLO =
  /^\W*(?:hi|hello|hey|good (?:morning|afternoon|evening)|hola|buenos días|bonjour|salut|hallo|guten (?:tag|morgen)|ciao|buongiorno|olá|bom dia|goedendag)(?: there)?\W*$/iu;
const THANKS =
  /^\W*(?:(?:ok(?:ay)?|great|perfect|thanks?(?: you)?|thx|bye|gracias|merci|danke|grazie|obrigad[oa]|bedankt)(?:[\s,.!]+|$)|(?:so|very) much\W*)+$/iu;

// ---------------------------------------------------------------- What the AI looked at

export interface AiAnswer {
  id: string;
  chatId: string;
  messageId: string;
  question: string;
  /** What the visitor gets, in their language. */
  answer: string | null;
  /** The same in the team's language, when that is another one. */
  teamAnswer: string | null;
  /** Names of the articles and files it is based on. */
  sources: string[];
  status: 'waiting' | 'suggested' | 'sent' | 'dismissed' | 'no_article' | 'skipped';
  result: 'solved' | 'handed_over' | 'wrong' | null;
  replyId: string | null;
  createdAt: string;
}

const SELECT = `SELECT id, chat_id AS chatId, message_id AS messageId, question, answer,
    team_answer AS teamAnswer, sources, status, result, reply_id AS replyId,
    created_at AS createdAt FROM ai_answers`;

const answers = (ctx: Ctx, where: string, ...params: unknown[]): AiAnswer[] =>
  (
    ctx.db.prepare(`${SELECT} ${where}`).all(...params) as (Omit<AiAnswer, 'sources'> & {
      sources: string;
    })[]
  ).map((r) => ({ ...r, sources: JSON.parse(r.sources) as string[] }));

export function getAiAnswer(ctx: Ctx, id: string): AiAnswer {
  const [a] = answers(ctx, 'WHERE id = ?', id);
  if (a === undefined) throw notFound('AI answer', id);
  return a;
}

/** Questions the AI still has to look at, oldest first. */
export const waitingQuestions = (ctx: Ctx): AiAnswer[] =>
  answers(ctx, "WHERE status = 'waiting' ORDER BY created_at, id LIMIT 50");

export function setAnswerStatus(ctx: Ctx, id: string, status: AiAnswer['status']): void {
  ctx.db.prepare('UPDATE ai_answers SET status = ? WHERE id = ?').run(status, id);
}

/** Keeps what the AI wrote for someone on the team to send. */
export function saveSuggestion(
  ctx: Ctx,
  id: string,
  a: { answer: string; teamAnswer: string | null; sources: string[] },
): void {
  ctx.db
    .prepare(
      "UPDATE ai_answers SET answer = ?, team_answer = ?, sources = ?, status = 'suggested' WHERE id = ?",
    )
    .run(a.answer, a.teamAnswer, JSON.stringify(a.sources), id);
}

/** Sends an answer (or a fixed sentence) marked as the AI's. The chat still shows as unread. */
export function replyAsAi(
  ctx: Ctx,
  chatId: string,
  text: string,
  teamText: string | null = null,
  mark: string = AI_MARK,
): ChatMessage {
  const { unread } = getChat(ctx, chatId);
  const reply = replyToChat(ctx, chatId, `${mark}${text}`.slice(0, 2000));
  setTeamText(ctx, reply.id, teamText);
  ctx.db.prepare('UPDATE chats SET unread = ? WHERE id = ?').run(unread, chatId);
  return reply;
}

/** Keeps a message in the team's language; an empty text means the AI could not translate it. */
export function setTeamText(ctx: Ctx, messageId: string, teamText: string | null): void {
  ctx.db.prepare('UPDATE chat_messages SET team_text = ? WHERE id = ?').run(teamText, messageId);
}

export function markSent(ctx: Ctx, id: string, replyId: string): void {
  ctx.db
    .prepare("UPDATE ai_answers SET status = 'sent', reply_id = ? WHERE id = ?")
    .run(replyId, id);
}

/** Sends a suggestion, as it is or changed by the person who sends it. */
export function sendSuggestion(ctx: Ctx, id: string, changed?: string): ChatMessage {
  const a = getAiAnswer(ctx, id);
  if (a.status !== 'suggested' || a.answer === null) {
    throw new SamError('CONFLICT', 'This suggestion has already been used');
  }
  const answer = changed?.trim() ?? a.answer;
  if (answer === '') throw new SamError('VALIDATION', 'The answer is empty');
  return ctx.db.transaction(() => {
    const same = answer === a.answer;
    const reply = replyAsAi(ctx, a.chatId, answer, same ? a.teamAnswer : null, CHECKED_MARK);
    ctx.db.prepare('UPDATE ai_answers SET answer = ? WHERE id = ?').run(answer, id);
    markSent(ctx, id, reply.id);
    ctx.db.prepare('UPDATE chats SET unread = 0 WHERE id = ?').run(a.chatId);
    return reply;
  })();
}

export function dismissSuggestion(ctx: Ctx, id: string): void {
  if (getAiAnswer(ctx, id).status === 'suggested') setAnswerStatus(ctx, id, 'dismissed');
}

/** The team says an answer was wrong, or takes that back. */
export function markAnswerWrong(ctx: Ctx, id: string, wrong: boolean): AiAnswer {
  if (getAiAnswer(ctx, id).status !== 'sent') {
    throw new SamError('CONFLICT', 'Only an answer that was sent can be marked');
  }
  ctx.db.prepare('UPDATE ai_answers SET result = ? WHERE id = ?').run(wrong ? 'wrong' : null, id);
  return getAiAnswer(ctx, id);
}

// ---------------------------------------------------------------- A person takes over

export type HandoverReason = 'visitor' | 'team' | 'ai';

/**
 * Gives the chat to a person: the AI stays quiet in it from now on. The team sees the whole chat
 * and, unless one of them took it over, gets a notification.
 */
export function handOver(ctx: Ctx, chatId: string, why: HandoverReason): void {
  const state = chatAi(ctx, chatId);
  if (state.handedOverAt !== null) return;
  ctx.db.transaction(() => {
    ctx.db
      .prepare('UPDATE chats SET handed_over_at = ?, handed_over_why = ? WHERE id = ?')
      .run(timestamp(ctx), why, chatId);
    stopQuestions(ctx, chatId);
    ctx.db
      .prepare(
        "UPDATE ai_answers SET status = 'skipped' WHERE chat_id = ? AND status IN ('waiting', 'suggested')",
      )
      .run(chatId);
    ctx.db
      .prepare(
        `UPDATE ai_answers SET result = 'handed_over' WHERE result IS NULL AND id =
           (SELECT id FROM ai_answers WHERE chat_id = ? AND status IN ('sent', 'no_article')
            ORDER BY created_at DESC, id DESC LIMIT 1)`,
      )
      .run(chatId);
    if (why === 'team') return;
    replyAsAi(
      ctx,
      chatId,
      phrases(state.language).handover(getSettings(ctx)?.businessName ?? 'the team'),
    );
    const { contactId, visitorName, visitorEmail } = getChat(ctx, chatId);
    recordEvent(ctx, {
      type: 'team.notified',
      ...(contactId === null ? { anonymousId: `chat:${chatId}` } : { contactId }),
      source: 'system',
      properties: {
        message: `${visitorName ?? visitorEmail ?? 'A website visitor'} is waiting for a person in Website chat`,
      },
    });
  })();
}

/** Lets the AI look at this chat again. */
export function giveBackToAi(ctx: Ctx, chatId: string): void {
  getChat(ctx, chatId);
  ctx.db
    .prepare('UPDATE chats SET handed_over_at = NULL, handed_over_why = NULL WHERE id = ?')
    .run(chatId);
}

/** A reply typed by someone on the team. With AI answers on, the chat is theirs from then on. */
export function replyAsTeam(
  ctx: Ctx,
  chatId: string,
  text: string,
  teamText: string | null = null,
): ChatMessage {
  return ctx.db.transaction(() => {
    if (text.trimStart().startsWith(BOT_MARK)) {
      throw new SamError('VALIDATION', 'A reply can’t start with the mark of the AI');
    }
    const reply = replyToChat(ctx, chatId, text);
    setTeamText(ctx, reply.id, teamText);
    if (getAiAnswers(ctx).on) handOver(ctx, chatId, 'team');
    return reply;
  })();
}

export interface ChatAi {
  language: string | null;
  handedOverAt: string | null;
  handedOverWhy: HandoverReason | null;
}

export function chatAi(ctx: Ctx, chatId: string): ChatAi {
  getChat(ctx, chatId);
  return ctx.db
    .prepare(
      'SELECT language, handed_over_at AS handedOverAt, handed_over_why AS handedOverWhy FROM chats WHERE id = ?',
    )
    .get(chatId) as ChatAi;
}

export interface ChatExtras extends ChatAi {
  teamLanguage: string;
  /** Messages in the team's language, by message id. */
  teamText: Record<string, string>;
  files: ChatFile[];
  answers: AiAnswer[];
  /** The owner's questions, and what this visitor answered. */
  lead: ChatLead | null;
}

/** What the chat's page shows next to the messages. */
export function chatExtras(ctx: Ctx, chatId: string): ChatExtras {
  const texts = ctx.db
    .prepare("SELECT id, team_text AS t FROM chat_messages WHERE chat_id = ? AND team_text <> ''")
    .all(chatId) as { id: string; t: string }[];
  return {
    ...chatAi(ctx, chatId),
    teamLanguage: teamLanguage(ctx),
    teamText: Object.fromEntries(texts.map((r) => [r.id, r.t])),
    files: chatFiles(ctx, chatId),
    answers: answers(ctx, 'WHERE chat_id = ? ORDER BY created_at, id', chatId),
    lead: chatLead(ctx, chatId),
  };
}

// ---------------------------------------------------------------- Messages coming in

const visitorSchema = z.object({
  chat: z.string(),
  text: z.string(),
  email: z.string().nullish(),
  name: z.string().nullish(),
  page: z.string().nullish(),
  secret: z.string().max(200).nullish(),
  /** The visitor pressed "Yes, that helped". */
  solved: z.literal(true).optional(),
  /** The visitor pressed "Talk to a person". */
  person: z.literal(true).optional(),
  file: z.unknown().optional(),
});

/**
 * One thing a visitor did in the chat bubble. A question goes to the AI when it is on; else, and
 * whenever the AI can't help, the visitor gets the instant answers (chatBot.ts) as before.
 */
export function receiveFromVisitor(ctx: Ctx, raw: unknown, at: { key: string; at: Date }): void {
  const v = parseInput(visitorSchema, raw, 'chat message');
  if (v.solved === true) {
    ctx.db
      .prepare(
        `UPDATE ai_answers SET result = 'solved' WHERE result IS NULL AND id =
           (SELECT id FROM ai_answers WHERE chat_id = ? AND status = 'sent'
            ORDER BY created_at DESC, id DESC LIMIT 1)`,
      )
      .run(v.chat);
    return;
  }
  const message = receiveChatMessage(ctx, {
    chat: v.chat,
    text: v.text,
    email: v.email ?? null,
    name: v.name ?? null,
    page: v.page ?? null,
    ...at,
  });
  ctx.db
    .prepare(
      'UPDATE chats SET secret = coalesce(?, secret), language = coalesce(?, language) WHERE id = ?',
    )
    .run(v.secret ?? null, v.file === undefined ? guessLanguage(v.text) : null, v.chat);
  if (v.file !== undefined) {
    expectChatFile(ctx, message.id, v.file);
    return;
  }
  const settings = getAiAnswers(ctx);
  const on = settings.on && aiStopped(ctx) === null;
  if (v.person === true || (on && asksForPerson(v.text))) {
    handOver(ctx, v.chat, 'visitor');
    return;
  }
  if (chatAi(ctx, v.chat).handedOverAt !== null) return;
  // While the owner's questions are asked, even "OK" may be an answer.
  const asking = on && answersAlone(settings) && asksQuestions(ctx, v.chat);
  if (on && !asking && saysThanks(v.text)) return; // Nothing to answer.
  if (on && !asking && answersAlone(settings) && saysHello(v.text)) {
    replyAsAi(ctx, v.chat, phrases(chatAi(ctx, v.chat).language).hello);
    return;
  }
  if (on) {
    ctx.db
      .prepare(
        `INSERT INTO ai_answers (id, chat_id, message_id, question, status, created_at)
         VALUES (?, ?, ?, ?, 'waiting', ?) ON CONFLICT(message_id) DO NOTHING`,
      )
      .run(ctx.newId(), v.chat, message.id, message.text, timestamp(ctx));
    // Answering by itself, the AI goes first; answerChats falls back to the instant answers.
    if (answersAlone(settings)) return;
  }
  answerVisitor(ctx, message);
}

/** The instant answers for a question the AI could not take. */
export function answerWithoutAi(ctx: Ctx, a: AiAnswer): void {
  setAnswerStatus(ctx, a.id, 'skipped');
  const message = chatMessages(ctx, a.chatId).find((m) => m.id === a.messageId);
  if (message !== undefined) answerVisitor(ctx, message);
}

// ---------------------------------------------------------------- How the answers did

export interface AiResults {
  days: number;
  sent: number;
  solved: number;
  handedOver: number;
  wrong: number;
  /** Sent, and the visitor hasn't said whether it helped. */
  open: number;
  /** Questions no article answered, newest first. */
  noArticle: { id: string; chatId: string; question: string; at: string }[];
  /** Answers the team marked wrong, newest first. */
  wrongAnswers: AiAnswer[];
}

export function aiResults(ctx: Ctx, days = 30): AiResults {
  const span = parseInput(z.number().int().min(1).max(366), days, 'number of days');
  const since = new Date(ctx.now().getTime() - span * 86_400_000).toISOString();
  const rows = answers(ctx, 'WHERE created_at >= ? ORDER BY created_at DESC, id DESC', since);
  const sent = rows.filter((r) => r.status === 'sent');
  const count = (result: AiAnswer['result']) => sent.filter((r) => r.result === result).length;
  return {
    days: span,
    sent: sent.length,
    solved: count('solved'),
    handedOver: count('handed_over'),
    wrong: count('wrong'),
    open: count(null),
    noArticle: rows
      .filter((r) => r.status === 'no_article')
      .slice(0, 50)
      .map((r) => ({ id: r.id, chatId: r.chatId, question: r.question, at: r.createdAt })),
    wrongAnswers: sent.filter((r) => r.result === 'wrong').slice(0, 50),
  };
}
