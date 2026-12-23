import { z } from 'zod';
import type { EmailTransport, Message } from '../channels/email.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { getRelayConnection, oldRelay } from '../relay/relay.js';
import { relayCan } from '../relay/relayCan.js';
import { sendDocumentEmail } from '../revenue/documents.js';
import { signTrackingToken, verifyTrackingToken } from '../security/tracking.js';
import { getSettings } from '../settings/settings.js';

/**
 * Surveys with the business's own questions, next to the two fixed ones in surveys.ts. People
 * answer on a page of the relay: from their own link in an email (so SAM knows who answered),
 * or from one open link anybody can use, whose answers have no name.
 */
export const SURVEY_QUESTION_TYPES = [
  'stars',
  'score',
  'yesno',
  'choice',
  'choices',
  'text',
] as const;
export type QuestionType = (typeof SURVEY_QUESTION_TYPES)[number];
export interface SurveyQuestion {
  id: string;
  type: QuestionType;
  label: string;
  options: string[];
  required: boolean;
}
export interface OwnSurvey {
  id: string;
  name: string;
  intro: string | null;
  thankYou: string;
  questions: SurveyQuestion[];
  /** Off: the page says the survey is closed. */
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

const option = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\r\n]*$/, 'must be on one line');
const surveySchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    intro: z.string().trim().max(1000).nullable().optional(),
    thankYou: z.string().trim().min(1).max(500).optional(),
    active: z.boolean().optional(),
    questions: z
      .array(
        z
          .object({
            /** Kept when a question is changed, so its answers stay with it. */
            id: z
              .string()
              .regex(/^q\d{1,4}$/)
              .optional(),
            type: z.enum(SURVEY_QUESTION_TYPES),
            label: z.string().trim().min(1).max(300),
            options: z.array(option).max(20).optional(),
            required: z.boolean().optional(),
          })
          .strict()
          .refine(
            (q) =>
              (q.type !== 'choice' && q.type !== 'choices') ||
              new Set((q.options ?? []).map((o) => o.toLowerCase())).size >= 2,
            'needs at least two different answers to pick from',
          ),
      )
      .min(1)
      .max(20),
  })
  .strict();
export type OwnSurveyInput = z.input<typeof surveySchema>;

interface Row {
  id: string;
  name: string;
  intro: string | null;
  thank_you: string;
  questions: string;
  active: number;
  created_at: string;
  updated_at: string;
}
const fromRow = (r: Row): OwnSurvey => ({
  id: r.id,
  name: r.name,
  intro: r.intro,
  thankYou: r.thank_you,
  questions: JSON.parse(r.questions) as SurveyQuestion[],
  active: r.active === 1,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export function getOwnSurvey(ctx: Ctx, id: string): OwnSurvey {
  const row = ctx.db.prepare('SELECT * FROM own_surveys WHERE id = ?').get(id) as Row | undefined;
  if (row === undefined) throw notFound('Survey', id);
  return fromRow(row);
}

export const listOwnSurveys = (ctx: Ctx): (OwnSurvey & { answers: number })[] =>
  (
    ctx.db
      .prepare(
        `SELECT s.*, (SELECT count(*) FROM own_survey_answers a WHERE a.survey_id = s.id) AS answers
         FROM own_surveys s ORDER BY s.created_at DESC, s.id DESC`,
      )
      .all() as (Row & { answers: number })[]
  ).map((r) => ({ ...fromRow(r), answers: r.answers }));

/** Saves a new survey, or changes one. */
export function saveOwnSurvey(ctx: Ctx, input: OwnSurveyInput, id?: string): OwnSurvey {
  const v = parseInput(surveySchema, input, 'survey');
  const had = id === undefined ? null : getOwnSurvey(ctx, id);
  const known = new Set(had?.questions.map((q) => q.id));
  // Numbers of removed questions are not used again, or their old answers would come back.
  let last = Number(
    ctx.db.prepare('SELECT last_question FROM own_surveys WHERE id = ?').pluck().get(id) ?? 0,
  );
  const used = new Set<string>();
  const questions = v.questions.map((q): SurveyQuestion => {
    const keep = q.id !== undefined && known.has(q.id) && !used.has(q.id);
    const qid = keep ? (q.id ?? '') : `q${String(++last)}`;
    used.add(qid);
    const picks = q.type === 'choice' || q.type === 'choices';
    return {
      id: qid,
      type: q.type,
      label: q.label,
      options: picks ? [...new Set(q.options)] : [],
      required: q.required ?? false,
    };
  });
  const now = timestamp(ctx);
  const row = {
    id: had?.id ?? ctx.newId(),
    name: v.name,
    intro: v.intro === undefined || v.intro === '' ? null : v.intro,
    thankYou: v.thankYou ?? 'Thank you! Your answers help us.',
    questions: JSON.stringify(questions),
    last,
    active: (v.active ?? had?.active ?? true) ? 1 : 0,
    now,
  };
  ctx.db
    .prepare(
      `INSERT INTO own_surveys (id, name, intro, thank_you, questions, last_question, active, created_at, updated_at)
       VALUES (@id, @name, @intro, @thankYou, @questions, @last, @active, @now, @now)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, intro = excluded.intro,
         thank_you = excluded.thank_you, questions = excluded.questions,
         last_question = excluded.last_question, active = excluded.active, updated_at = excluded.updated_at`,
    )
    .run(row);
  return getOwnSurvey(ctx, row.id);
}

/** Deletes a survey and everything people answered. */
export function deleteOwnSurvey(ctx: Ctx, id: string): void {
  getOwnSurvey(ctx, id);
  ctx.db.prepare('DELETE FROM own_surveys WHERE id = ?').run(id);
}

/** Where people answer: the open link, whose answers have no name. Null without a new relay. */
export function ownSurveyLink(ctx: Ctx, id: string, token?: string): string | null {
  const base = getSettings(ctx)?.publicBaseUrl?.replace(/\/+$/, '');
  return base === undefined || !relayCan(ctx, 'surveys') ? null : `${base}/ask/${token ?? id}`;
}

/** Emails someone their own link. The email names the business and never shows an answer. */
export async function sendOwnSurvey(
  ctx: Ctx,
  transport: EmailTransport,
  id: string,
  contactId: string,
): Promise<Message> {
  const survey = getOwnSurvey(ctx, id);
  if (!survey.active) throw new SamError('CONFLICT', 'This survey is closed. Open it first.');
  const contact = getContact(ctx, contactId);
  const token = signTrackingToken(ctx, {
    kind: 'ask',
    contactId: contact.id,
    messageId: ctx.newId(),
    survey: survey.id,
  });
  const url = ownSurveyLink(ctx, survey.id, token);
  if (url === null) throw oldRelay('your own surveys');
  const business = getSettings(ctx)?.businessName ?? '';
  const count = survey.questions.length;
  const message = await sendDocumentEmail(ctx, transport, {
    contactId: contact.id,
    subject: `${business} has ${count === 1 ? 'a question' : 'some questions'} for you`,
    intro: [
      `Hi ${contact.firstName ?? 'there'},`,
      survey.intro ??
        `Would you answer ${count === 1 ? 'one question' : `${String(count)} questions`} for us?`,
      { label: 'Answer', url },
    ],
    table: { text: '', html: '' },
    outro: [`${business} sees your answers with your name.`],
  });
  recordEvent(ctx, {
    type: 'own_survey.sent',
    contactId: contact.id,
    source: 'system',
    properties: { surveyId: survey.id, name: survey.name },
  });
  return message;
}

/** One answer as typed, checked against its question; null when it doesn't fit. */
export function cleanSurveyAnswer(
  q: SurveyQuestion,
  typed: string,
): string | number | string[] | null {
  const text = typed.trim();
  if (text === '') return null;
  switch (q.type) {
    case 'stars':
      return /^[1-5]$/.test(text) ? Number(text) : null;
    case 'score':
      return /^(\d|10)$/.test(text) ? Number(text) : null;
    case 'yesno':
      return text === 'yes' || text === 'no' ? text : null;
    case 'choice':
      return q.options.includes(text) ? text : null;
    case 'choices': {
      const picked = q.options.filter((o) => text.split('\n').includes(o));
      return picked.length === 0 ? null : picked;
    }
    case 'text':
      return text.slice(0, 2000);
  }
}

/** Saves what someone sent from the page. Their own link used again replaces the answers. */
export function receiveOwnSurvey(
  ctx: Ctx,
  data: unknown,
  options: { key: string; at: Date },
): void {
  const o = (data ?? {}) as { survey?: unknown; token?: unknown; answers?: unknown };
  const p = typeof o.token === 'string' ? verifyTrackingToken(ctx, o.token) : null;
  if (typeof o.token === 'string' && p?.kind !== 'ask') {
    throw new SamError('VALIDATION', 'Not a genuine survey link');
  }
  const own = p?.kind === 'ask' ? p : null;
  const id = own?.survey ?? (typeof o.survey === 'string' ? o.survey : '');
  const survey = getOwnSurvey(ctx, id);
  const typed = (o.answers ?? {}) as Record<string, unknown>;
  const answers: Record<string, string | number | string[]> = {};
  for (const q of survey.questions) {
    const given = typed[q.id];
    const clean = typeof given === 'string' ? cleanSurveyAnswer(q, given) : null;
    if (clean !== null) answers[q.id] = clean;
  }
  if (Object.keys(answers).length === 0) throw new SamError('VALIDATION', 'An empty survey answer');
  const known =
    own !== null &&
    ctx.db.prepare('SELECT 1 FROM contacts WHERE id = ?').get(own.contactId) !== undefined;
  // Someone who was erased is not brought back by an old link.
  if (own !== null && !known) return;
  const at = options.at.toISOString();
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO own_survey_answers (id, survey_id, contact_id, source_ref, answers, created_at, updated_at)
         VALUES (@id, @survey, @contact, @ref, @answers, @at, @at)
         ON CONFLICT(source_ref) DO UPDATE SET answers = excluded.answers, updated_at = excluded.updated_at`,
      )
      .run({
        id: ctx.newId(),
        survey: survey.id,
        contact: own?.contactId ?? null,
        ref: own?.messageId ?? options.key,
        answers: JSON.stringify(answers),
        at,
      });
    if (own === null) return;
    recordEvent(ctx, {
      type: 'own_survey.answered',
      contactId: own.contactId,
      source: 'tracking',
      occurredAt: at,
      properties: {
        surveyId: survey.id,
        name: survey.name,
        answers: Object.fromEntries(
          survey.questions.flatMap((q) => {
            const a = answers[q.id];
            return a === undefined ? [] : [[q.label, Array.isArray(a) ? a.join(', ') : a]];
          }),
        ),
      },
      idempotencyKey: `own-survey:${own.messageId}`,
    });
  })();
}

export interface QuestionResult {
  question: SurveyQuestion;
  answered: number;
  /** For stars and scores. */
  average: number | null;
  /** How many gave each answer, in the order of the page. */
  counts: { answer: string; n: number }[];
  /** The newest written answers. */
  texts: { text: string; contactId: string | null; name: string | null; at: string }[];
}

const RANGE: Partial<Record<QuestionType, string[]>> = {
  stars: ['1', '2', '3', '4', '5'],
  score: ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
  yesno: ['yes', 'no'],
};

/** What people said, question by question. */
export function ownSurveyResults(
  ctx: Ctx,
  id: string,
): { survey: OwnSurvey; link: string | null; people: number; questions: QuestionResult[] } {
  const survey = getOwnSurvey(ctx, id);
  const rows = (
    ctx.db
      .prepare(
        `SELECT a.answers, a.contact_id AS contactId, a.updated_at AS at,
           nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), '') AS name, c.email
         FROM own_survey_answers a LEFT JOIN contacts c ON c.id = a.contact_id
         WHERE a.survey_id = ? ORDER BY a.updated_at DESC, a.id DESC`,
      )
      .all(id) as {
      answers: string;
      contactId: string | null;
      at: string;
      name: string | null;
      email: string | null;
    }[]
  ).map((r) => ({
    ...r,
    answers: JSON.parse(r.answers) as Record<string, string | number | string[]>,
  }));
  const questions = survey.questions.map((q): QuestionResult => {
    const given = rows.flatMap((r) => {
      const a = r.answers[q.id];
      return a === undefined ? [] : [{ ...r, a }];
    });
    const numbers = given.map((g) => g.a).filter((a) => typeof a === 'number');
    const said = given.flatMap((g) => (Array.isArray(g.a) ? g.a : [String(g.a)]));
    const listed = RANGE[q.type] ?? q.options;
    // An answer that was taken off the list later still counts.
    const options = q.type === 'text' ? [] : [...new Set([...listed, ...said])];
    return {
      question: q,
      answered: given.length,
      average:
        numbers.length === 0
          ? null
          : Math.round((numbers.reduce((x, y) => x + y, 0) / numbers.length) * 10) / 10,
      counts: options.map((o) => ({ answer: o, n: said.filter((s) => s === o).length })),
      texts:
        q.type === 'text'
          ? given.slice(0, 100).map((g) => ({
              text: String(g.a),
              contactId: g.contactId,
              name: g.contactId === null ? null : (g.name ?? g.email),
              at: g.at,
            }))
          : [],
    };
  });
  return {
    survey,
    link: survey.active ? ownSurveyLink(ctx, id) : null,
    people: rows.length,
    questions,
  };
}

/** Sends the open surveys to the relay. One from before this is left alone. */
export async function publishOwnSurveys(ctx: Ctx, fetchImpl: typeof fetch = fetch): Promise<void> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'The relay is not connected yet');
  if (!relayCan(ctx, 'surveys')) return;
  const surveys = listOwnSurveys(ctx)
    .filter((s) => s.active)
    .map(({ id, name, intro, thankYou, questions }) => ({ id, name, intro, thankYou, questions }));
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/surveys`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ surveys }),
  });
  if (!res.ok) {
    throw new SamError('CONFLICT', `The relay did not take the surveys: ${String(res.status)}`);
  }
}
