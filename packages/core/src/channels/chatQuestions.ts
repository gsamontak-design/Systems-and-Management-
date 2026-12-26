import { z } from 'zod';
import { addNote, createTask } from '../crm/activities.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { normalizeEmail } from '../crm/normalize.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { contactForEmail } from '../inbound/inbound.js';
import { getRelayConnection, relayPublicBaseUrl } from '../relay/relay.js';
import { teamLanguage } from '../service/articleVersions.js';
import { availableSlots, getBookingPage } from '../service/booking.js';
import { getSettings } from '../settings/settings.js';
import { audit } from '../team/audit.js';
import { fitsAnswer } from '../util/fitsAnswer.js';
import type { Language } from '../util/languages.js';
import { getChat } from './chat.js';

/**
 * The owner's own questions to someone new in the website chat ("What is your budget?"), and
 * which answers make them a good fit. The AI (ai/askVisitors.ts) only leads the talk and reads
 * the answers; here is what must not depend on it: the settings, whose turn it is, what counts
 * as a good fit, and what the visitor and the team are told. What SAM already knows about
 * someone goes to the team only: anyone can type anyone's email address in a chat.
 */
const KEY = 'chat_questions';
export const MOST_QUESTIONS = 5;

const question = z
  .object({
    ask: z.string().trim().min(3, 'write the question').max(200),
    /** What a good answer is. "any": just nice to know. */
    rule: z.enum(['any', 'yes', 'no', 'least', 'most', 'words']),
    value: z.string().trim().max(200).default(''),
  })
  .strict()
  .refine((q) => (q.rule !== 'least' && q.rule !== 'most') || /^\d+(\.\d+)?$/.test(q.value), {
    error: 'type a number for what a good answer is, like 500',
    path: ['value'],
  })
  .refine((q) => q.rule !== 'words' || q.value !== '', {
    error: 'type the words a good answer has in it',
    path: ['value'],
  });
export type ChatQuestion = z.output<typeof question>;

const settingsInput = z
  .object({
    on: z.boolean(),
    questions: z.array(question).max(MOST_QUESTIONS),
    /** Where a good fit can book a time; null offers a person. */
    bookingPage: z.string().min(1).nullable(),
  })
  .strict()
  .refine((s) => !s.on || s.questions.length > 0, {
    error: 'write at least one question first',
    path: ['questions'],
  });
export type ChatQuestionSettings = z.output<typeof settingsInput>;

export function getChatQuestions(ctx: Ctx): ChatQuestionSettings {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row === undefined
    ? { on: false, questions: [], bookingPage: null }
    : (JSON.parse(row.value) as ChatQuestionSettings);
}

/** Saves the questions. Only an owner lets the AI ask them: it writes to visitors by itself. */
export function saveChatQuestions(
  ctx: Ctx,
  input: z.input<typeof settingsInput>,
  options: { isOwner: boolean },
): ChatQuestionSettings {
  const v = parseInput(settingsInput, input, 'questions');
  if (v.on && !getChatQuestions(ctx).on && !options.isOwner) {
    throw new SamError('FORBIDDEN', 'Only an owner can let the AI ask visitors questions');
  }
  if (v.bookingPage !== null) getBookingPage(ctx, v.bookingPage);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(KEY, JSON.stringify(v));
    audit(ctx, {
      action: 'chat_questions.changed',
      summary: v.on
        ? `The AI asks new website visitors ${String(v.questions.length)} question(s)`
        : 'The AI asks website visitors no questions',
    });
  })();
  return v;
}

// ---------------------------------------------------------------- Fixed words

interface Words {
  intro: string;
  again: string;
  email: string;
  thanks: string;
  times: string;
  book: string;
  person: string;
  stop: string;
}
const WORDS: Partial<Record<Language, Words>> & { en: Words } = {
  en: {
    intro:
      'I’m an AI assistant. A few short questions help our team to help you. You can write “person” at any time to talk to a person.',
    again: 'Back to my question:',
    email: 'Which email address can we reach you on?',
    thanks: 'Thank you, that is all I wanted to ask.',
    times: 'These times are free:',
    book: 'Book one here:',
    person: 'Someone on our team will read your answers. To talk to a person here, write “person”.',
    stop: 'No problem, no more questions. What would you like to know?',
  },
  es: {
    intro:
      'Soy un asistente de IA. Unas preguntas breves ayudan a nuestro equipo a ayudarle. Escriba “persona” en cualquier momento para hablar con una persona.',
    again: 'Volviendo a mi pregunta:',
    email: '¿En qué correo electrónico podemos escribirle?',
    thanks: 'Gracias, eso es todo lo que quería preguntar.',
    times: 'Estas horas están libres:',
    book: 'Reserve una aquí:',
    person:
      'Alguien de nuestro equipo leerá sus respuestas. Para hablar aquí con una persona, escriba “persona”.',
    stop: 'No hay problema, no hago más preguntas. ¿Qué le gustaría saber?',
  },
  fr: {
    intro:
      'Je suis un assistant IA. Quelques questions courtes aident notre équipe à vous aider. Écrivez « personne » à tout moment pour parler à une personne.',
    again: 'Je reviens à ma question :',
    email: 'À quelle adresse e-mail pouvons-nous vous écrire ?',
    thanks: 'Merci, c’est tout ce que je voulais demander.',
    times: 'Ces horaires sont libres :',
    book: 'Réservez ici :',
    person:
      'Quelqu’un de notre équipe lira vos réponses. Pour parler ici à une personne, écrivez « personne ».',
    stop: 'Pas de problème, plus de questions. Que souhaitez-vous savoir ?',
  },
  de: {
    intro:
      'Ich bin ein KI-Assistent. Ein paar kurze Fragen helfen unserem Team, Ihnen zu helfen. Schreiben Sie jederzeit „Mensch“, um mit einem Menschen zu sprechen.',
    again: 'Zurück zu meiner Frage:',
    email: 'Unter welcher E-Mail-Adresse erreichen wir Sie?',
    thanks: 'Danke, das war alles, was ich fragen wollte.',
    times: 'Diese Zeiten sind frei:',
    book: 'Hier können Sie buchen:',
    person:
      'Jemand aus unserem Team liest Ihre Antworten. Um hier mit einem Menschen zu sprechen, schreiben Sie „Mensch“.',
    stop: 'Kein Problem, keine weiteren Fragen. Was möchten Sie wissen?',
  },
  it: {
    intro:
      'Sono un assistente IA. Qualche breve domanda aiuta il nostro team ad aiutarla. Scriva “persona” in qualsiasi momento per parlare con una persona.',
    again: 'Torno alla mia domanda:',
    email: 'A quale indirizzo e-mail possiamo scriverle?',
    thanks: 'Grazie, è tutto quello che volevo chiedere.',
    times: 'Questi orari sono liberi:',
    book: 'Prenoti qui:',
    person:
      'Qualcuno del nostro team leggerà le sue risposte. Per parlare qui con una persona, scriva “persona”.',
    stop: 'Nessun problema, niente altre domande. Che cosa vorrebbe sapere?',
  },
  pt: {
    intro:
      'Sou um assistente de IA. Algumas perguntas curtas ajudam a nossa equipa a ajudá-lo. Escreva “pessoa” a qualquer momento para falar com uma pessoa.',
    again: 'Voltando à minha pergunta:',
    email: 'Em que endereço de e-mail podemos contactá-lo?',
    thanks: 'Obrigado, era tudo o que queria perguntar.',
    times: 'Estes horários estão livres:',
    book: 'Reserve aqui:',
    person:
      'Alguém da nossa equipa vai ler as suas respostas. Para falar aqui com uma pessoa, escreva “pessoa”.',
    stop: 'Sem problema, não faço mais perguntas. O que gostaria de saber?',
  },
  nl: {
    intro:
      'Ik ben een AI-assistent. Een paar korte vragen helpen ons team om u te helpen. Schrijf op elk moment “mens” om met een mens te praten.',
    again: 'Terug naar mijn vraag:',
    email: 'Op welk e-mailadres kunnen we u bereiken?',
    thanks: 'Dank u, dat was alles wat ik wilde vragen.',
    times: 'Deze tijden zijn vrij:',
    book: 'Boek hier:',
    person:
      'Iemand van ons team leest uw antwoorden. Schrijf “mens” om hier met een mens te praten.',
    stop: 'Geen probleem, geen vragen meer. Wat wilt u weten?',
  },
};

/** What is said around the questions, in the visitor's language where SAM has it. */
export const askingWords = (language: string | null): Words =>
  WORDS[(language ?? 'en') as Language] ?? WORDS.en;

// ---------------------------------------------------------------- Whose turn it is

export type LeadFit = 'good' | 'unsure' | 'no';

export interface ChatLead {
  status: 'asking' | 'email' | 'done' | 'stopped';
  fit: LeadFit | null;
  /** What was asked so far, in the visitor's own words; good: null when it can't be told. */
  answers: { ask: string; answer: string; good: boolean | null }[];
  /** How many questions there are. */
  questions: number;
  finishedAt: string | null;
}

interface LeadRow {
  questions: string;
  answers: string;
  repeats: number;
  status: ChatLead['status'];
  fit: LeadFit | null;
  finished_at: string | null;
}

const leadRow = (ctx: Ctx, chatId: string) =>
  ctx.db.prepare('SELECT * FROM chat_leads WHERE chat_id = ?').get(chatId) as LeadRow | undefined;

/** The questions and answers of one chat, for the team; null when nothing was asked. */
export function chatLead(ctx: Ctx, chatId: string): ChatLead | null {
  const r = leadRow(ctx, chatId);
  if (r === undefined) return null;
  return {
    status: r.status,
    fit: r.fit,
    answers: JSON.parse(r.answers) as ChatLead['answers'],
    questions: (JSON.parse(r.questions) as unknown[]).length,
    finishedAt: r.finished_at,
  };
}

/** Starts the questions in a chat that had none, when the owner wants them asked. */
export function startQuestions(ctx: Ctx, chatId: string): boolean {
  const s = getChatQuestions(ctx);
  if (!s.on || leadRow(ctx, chatId) !== undefined) return false;
  ctx.db
    .prepare(
      "INSERT INTO chat_leads (chat_id, questions, status, created_at) VALUES (?, ?, 'asking', ?)",
    )
    .run(chatId, JSON.stringify(s.questions), timestamp(ctx));
  return true;
}

/** Whether a question is open in this chat, or its first message starts them. */
export const asksQuestions = (ctx: Ctx, chatId: string): boolean =>
  currentQuestion(ctx, chatId) !== null ||
  (getChatQuestions(ctx).on && leadRow(ctx, chatId) === undefined);

export interface CurrentQuestion {
  /** The question, or null when it is the email address SAM asks for. */
  question: ChatQuestion | null;
  /** The one after it, or null. */
  next: ChatQuestion | null;
  repeats: number;
}

/** What the visitor was asked last and hasn't answered, or null when nothing is open. */
export function currentQuestion(ctx: Ctx, chatId: string): CurrentQuestion | null {
  const r = leadRow(ctx, chatId);
  if (r === undefined || (r.status !== 'asking' && r.status !== 'email')) return null;
  const all = JSON.parse(r.questions) as ChatQuestion[];
  const at = (JSON.parse(r.answers) as unknown[]).length;
  return {
    question: r.status === 'email' ? null : (all[at] ?? null),
    next: all[at + 1] ?? null,
    repeats: r.repeats,
  };
}

/** No more questions in this chat: a person took over, or the visitor would rather not. */
export function stopQuestions(ctx: Ctx, chatId: string): void {
  ctx.db
    .prepare(
      "UPDATE chat_leads SET status = 'stopped', finished_at = ? WHERE chat_id = ? AND status IN ('asking', 'email')",
    )
    .run(timestamp(ctx), chatId);
}

/** The same question again, after the visitor asked something else first. */
export function countRepeat(ctx: Ctx, chatId: string): void {
  ctx.db.prepare('UPDATE chat_leads SET repeats = repeats + 1 WHERE chat_id = ?').run(chatId);
}

const EMAIL = /[^\s@()<>,;:"']+@[^\s@()<>,;:"']+\.[\p{L}\d-]{2,}/u;
/** An email address somewhere in a message, or null. */
export function emailIn(text: string): string | null {
  const found = EMAIL.exec(text)?.[0].replace(/[.!?]+$/, '');
  return found === undefined ? null : normalizeEmail(found);
}

/**
 * Keeps an answer in the visitor's own words and moves on. Whether it is a good one follows from
 * those words; only when they leave it open does the AI's short version of them (`short`) count.
 */
export function keepAnswer(ctx: Ctx, chatId: string, text: string, short = ''): void {
  const now = currentQuestion(ctx, chatId);
  if (now?.question == null) return;
  const { ask, rule, value } = now.question;
  const row = leadRow(ctx, chatId);
  const answers = JSON.parse(row?.answers ?? '[]') as ChatLead['answers'];
  const fits = (t: string) => fitsAnswer(rule, value, t);
  answers.push({ ask, answer: text.trim().slice(0, 500), good: fits(text) ?? fits(short) });
  const last = answers.length === (JSON.parse(row?.questions ?? '[]') as unknown[]).length;
  ctx.db
    .prepare('UPDATE chat_leads SET answers = ?, repeats = 0, status = ? WHERE chat_id = ?')
    .run(JSON.stringify(answers), last ? 'email' : 'asking', chatId);
}

/** Links the visitor to a contact by the address they typed. */
export function keepEmail(ctx: Ctx, chatId: string, email: string): void {
  const { visitorName } = getChat(ctx, chatId);
  const contact = contactForEmail(
    ctx,
    email,
    visitorName === null ? {} : { firstName: visitorName },
    'website_chat',
  );
  ctx.db
    .prepare(
      'UPDATE chats SET contact_id = coalesce(contact_id, ?), visitor_email = coalesce(visitor_email, ?) WHERE id = ?',
    )
    .run(contact.id, email, chatId);
}

/** What SAM already has about someone, for the team's eyes. */
function alreadyKnown(ctx: Ctx, contactId: string, since: string): string {
  const c = getContact(ctx, contactId);
  if (c.createdAt >= since) return 'New: this person was not in SAM before.';
  const count = (sql: string) => ctx.db.prepare(sql).pluck().get(contactId) as number;
  const parts = [
    [
      count(
        'SELECT count(*) FROM deals WHERE contact_id = ? AND closed_at IS NULL AND archived_at IS NULL',
      ),
      'open deal',
    ],
    [count('SELECT count(*) FROM invoices WHERE contact_id = ?'), 'invoice'],
    [
      count("SELECT count(*) FROM tickets WHERE contact_id = ? AND status <> 'closed'"),
      'open ticket',
    ],
  ] as const;
  const found = parts
    .filter(([n]) => n > 0)
    .map(([n, what]) => `${String(n)} ${what}${n === 1 ? '' : 's'}`);
  const name = [c.firstName, c.lastName].filter((x) => x !== null).join(' ') || (c.email ?? '');
  return `Already in SAM as ${name} (${c.lifecycleStage})${found.length === 0 ? '' : `, with ${found.join(', ')}`}. The email address was typed in the chat, so check that it is really them.`;
}

const FIT_WORDS: Record<LeadFit, string> = {
  good: 'Good fit',
  unsure: 'Maybe a fit',
  no: 'Not a fit by your rules',
};

/**
 * Closes the questions: works out the fit, puts the answers on the contact, makes a task, and
 * returns what the visitor reads. That never says what the fit was, or what SAM knows of them.
 */
export function finishQuestions(ctx: Ctx, chatId: string, language: string | null): string {
  const lead = chatLead(ctx, chatId);
  const words = askingWords(language);
  if (lead?.status !== 'email') return words.thanks;
  const goods = lead.answers.map((a) => a.good);
  const fit: LeadFit = goods.includes(false) ? 'no' : goods.includes(null) ? 'unsure' : 'good';
  const chat = getChat(ctx, chatId);
  ctx.db.transaction(() => {
    ctx.db
      .prepare("UPDATE chat_leads SET status = 'done', fit = ?, finished_at = ? WHERE chat_id = ?")
      .run(fit, timestamp(ctx), chatId);
    const said = lead.answers.map((a) => `${a.ask}\n${a.answer}`).join('\n\n');
    const { contactId } = chat;
    const who = chat.visitorName ?? chat.visitorEmail ?? 'a website visitor';
    if (contactId !== null) {
      addNote(ctx, {
        body: `Answers from website chat (${FIT_WORDS[fit].toLowerCase()})\n\n${said}`,
        contactId,
      });
    }
    createTask(ctx, {
      title: `${FIT_WORDS[fit]}: ${who} answered your questions in website chat`.slice(0, 200),
      details: `${said}\n\n${contactId === null ? 'They left no email address. Answer in Tickets > Website chat.' : alreadyKnown(ctx, contactId, chat.createdAt)}`,
      contactId,
      priority: fit === 'good' ? 'high' : 'normal',
      dueAt: timestamp(ctx),
    });
  })();
  const times = fit === 'good' ? freeTimes(ctx, language) : null;
  return times === null
    ? `${words.thanks} ${words.person}`
    : `${words.thanks} ${words.times}\n${times.when.map((t) => `- ${t}`).join('\n')}\n${words.book} ${times.link}\n${words.person}`;
}

/** The next free times on the page the owner chose, or null when there is nothing to offer. */
function freeTimes(ctx: Ctx, language: string | null): { when: string[]; link: string } | null {
  const { bookingPage } = getChatQuestions(ctx);
  const conn = getRelayConnection(ctx);
  if (bookingPage === null || conn === null) return null;
  let page;
  try {
    page = getBookingPage(ctx, bookingPage);
  } catch (error) {
    if (!(error instanceof SamError)) throw error;
    return null; // The page was removed since.
  }
  const timeZone = getSettings(ctx)?.timezone ?? 'UTC';
  const when = (page.active ? availableSlots(ctx, page.id) : []).slice(0, 3).map((s) =>
    new Intl.DateTimeFormat(language ?? teamLanguage(ctx), {
      ...{ weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' },
      timeZone,
      timeZoneName: 'short',
    }).format(new Date(s.start)),
  );
  return when.length === 0 ? null : { when, link: `${relayPublicBaseUrl(conn)}/book/${page.slug}` };
}
