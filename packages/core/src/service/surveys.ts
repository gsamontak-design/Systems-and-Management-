import { z } from 'zod';
import { SamError } from '../errors.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { sendBlocker } from '../channels/consent.js';
import { getMessage, type EmailTransport, type Message } from '../channels/email.js';
import { escapeHtml } from '../channels/templates.js';
import { recordEvent } from '../events/events.js';
import { signTrackingToken, verifyTrackingToken } from '../security/tracking.js';
import { getSettings } from '../settings/settings.js';
import { getTicket } from './tickets.js';

/**
 * Customer satisfaction (CSAT, 1 to 5) and Net Promoter Score (NPS, 0 to 10) surveys by
 * email. Each number in the email is a link; the answer is only saved when the person
 * presses Send on the page it opens (email scanners click every link, people don't press
 * buttons), and they can add a comment there.
 */
export type SurveyKind = 'csat' | 'nps';

export const SURVEY_SCALES: Record<SurveyKind, { min: number; max: number; question: string }> = {
  csat: { min: 1, max: 5, question: 'How satisfied are you with our help?' },
  nps: { min: 0, max: 10, question: 'How likely are you to recommend us to a friend?' },
};

const SCALE_ENDS: Record<SurveyKind, string> = {
  csat: '1 = very unhappy, 5 = very happy',
  nps: '0 = not at all likely, 10 = extremely likely',
};

export interface SurveyResponse {
  id: string;
  messageId: string;
  survey: SurveyKind;
  contactId: string | null;
  ticketId: string | null;
  score: number;
  comment: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ResponseRow {
  id: string;
  message_id: string;
  survey: SurveyKind;
  contact_id: string | null;
  ticket_id: string | null;
  score: number;
  comment: string | null;
  created_at: string;
  updated_at: string;
}

const fromRow = (r: ResponseRow): SurveyResponse => ({
  id: r.id,
  messageId: r.message_id,
  survey: r.survey,
  contactId: r.contact_id,
  ticketId: r.ticket_id,
  score: r.score,
  comment: r.comment,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const sendSchema = z
  .object({
    contactId: z.string().min(1),
    survey: z.enum(['csat', 'nps']),
    ticketId: z.string().min(1).optional(),
    /** Replaces the standard question. */
    question: z.string().trim().min(5).max(300).optional(),
    idempotencyKey: z.string().min(1).max(200).optional(),
  })
  .strict();

const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

/** Emails a survey. Needs a public address (the relay) for the answer links. */
export async function sendSurvey(
  ctx: Ctx,
  transport: EmailTransport,
  input: z.input<typeof sendSchema>,
): Promise<Message> {
  const v = parseInput(sendSchema, input, 'survey');
  if (v.idempotencyKey !== undefined) {
    const existing = ctx.db
      .prepare("SELECT id FROM messages WHERE idempotency_key = ? AND status != 'failed'")
      .get(v.idempotencyKey) as { id: string } | undefined;
    if (existing !== undefined) return getMessage(ctx, existing.id);
    ctx.db.prepare('DELETE FROM messages WHERE idempotency_key = ?').run(v.idempotencyKey);
  }
  const settings = getSettings(ctx);
  const base = settings?.publicBaseUrl?.replace(/\/+$/, '');
  if (settings === null || base === undefined) {
    throw new SamError('VALIDATION', 'Surveys need your business details and a public address');
  }
  const contact = getContact(ctx, v.contactId);
  if (v.ticketId !== undefined) getTicket(ctx, v.ticketId);
  const id = ctx.newId();
  const scale = SURVEY_SCALES[v.survey];
  const question = v.question ?? scale.question;
  const subject = oneLine(`${question} (${settings.businessName})`);
  const insert = (status: Message['status'], reason: string | null) =>
    ctx.db
      .prepare(
        `INSERT INTO messages (id, channel, contact_id, to_address, subject, status, status_reason, idempotency_key, ticket_id, created_at)
         VALUES (?, 'email', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        contact.id,
        contact.email ?? '',
        subject,
        status,
        reason,
        v.idempotencyKey ?? null,
        v.ticketId ?? null,
        timestamp(ctx),
      );
  // A survey is a service message, but the do-not-send list always wins.
  const blocker = sendBlocker(ctx, contact.id, 'email', 'transactional');
  if (blocker !== null) {
    insert('suppressed', blocker);
    return getMessage(ctx, id);
  }
  const token = signTrackingToken(ctx, {
    kind: 'survey',
    contactId: contact.id,
    messageId: id,
    survey: v.survey,
    ...(v.ticketId === undefined ? {} : { ticketId: v.ticketId }),
  });
  const link = (n: number) => `${base}/r/${token}?s=${String(n)}`;
  const numbers: number[] = [];
  for (let n = scale.min; n <= scale.max; n++) numbers.push(n);
  const ends = SCALE_ENDS[v.survey];
  const text =
    `${question}\n${ends}\n\n` +
    numbers.map((n) => `${String(n)}: ${link(n)}`).join('\n') +
    `\n\nThank you!\n${settings.businessName}`;
  const cell = (n: number) =>
    `<a href="${escapeHtml(link(n))}" style="display:inline-block;min-width:2.2em;padding:.5em 0;margin:2px;text-align:center;border:1px solid #ccc;border-radius:6px;color:#222;text-decoration:none">${String(n)}</a>`;
  const html =
    `<!doctype html><html><body>\n<p>${escapeHtml(question)}</p>\n` +
    `<p>${numbers.map(cell).join('')}</p>\n<p style="font-size:13px;color:#666">${escapeHtml(ends)}</p>\n` +
    `<p>Thank you!<br>${escapeHtml(settings.businessName)}</p>\n</body></html>`;
  insert('sending', null);
  try {
    const { providerMessageId } = await transport.send({
      from: { name: oneLine(settings.fromName), address: settings.fromEmail },
      ...(settings.replyTo === undefined ? {} : { replyTo: settings.replyTo }),
      to: contact.email ?? '',
      subject,
      text,
      html,
      headers: { 'X-SAM-Message-Id': id },
      messageId: id,
    });
    ctx.db.transaction(() => {
      ctx.db
        .prepare(
          "UPDATE messages SET status = 'sent', provider_message_id = ?, sent_at = ? WHERE id = ?",
        )
        .run(providerMessageId, timestamp(ctx), id);
      recordEvent(ctx, {
        type: 'survey.sent',
        contactId: contact.id,
        source: 'system',
        properties: { messageId: id, survey: v.survey, ticketId: v.ticketId ?? null },
      });
    })();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.db
      .prepare("UPDATE messages SET status = 'failed', status_reason = ? WHERE id = ?")
      .run(reason.slice(0, 500), id);
    throw new SamError('CONFLICT', `The survey could not be sent: ${reason}`, { cause: error });
  }
  return getMessage(ctx, id);
}

/** What a survey link is for, or null if it isn't a genuine survey link. */
export function surveyLink(
  ctx: Ctx,
  token: string,
): { survey: SurveyKind; min: number; max: number; question: string } | null {
  const p = verifyTrackingToken(ctx, token);
  return p?.kind === 'survey' ? { survey: p.survey, ...SURVEY_SCALES[p.survey] } : null;
}

/**
 * Saves an answer. Answering again (a changed mind, or a comment added) updates the same
 * response; the `survey.answered` event is recorded once, with the first score.
 */
export function recordSurveyAnswer(
  ctx: Ctx,
  token: string,
  input: { score: number; comment?: string | null; at?: Date },
): SurveyResponse {
  const p = verifyTrackingToken(ctx, token);
  if (p?.kind !== 'survey') throw new SamError('VALIDATION', 'This survey link is not valid');
  const scale = SURVEY_SCALES[p.survey];
  if (!Number.isInteger(input.score) || input.score < scale.min || input.score > scale.max) {
    throw new SamError(
      'VALIDATION',
      `Pick a number from ${String(scale.min)} to ${String(scale.max)}`,
    );
  }
  const trimmed = input.comment?.trim().slice(0, 2000) ?? '';
  const comment = trimmed === '' ? null : trimmed;
  const at = (input.at ?? ctx.now()).toISOString();
  return ctx.db.transaction(() => {
    const contactExists =
      ctx.db.prepare('SELECT 1 FROM contacts WHERE id = ?').get(p.contactId) !== undefined;
    const ticketExists =
      p.ticketId !== undefined &&
      ctx.db.prepare('SELECT 1 FROM tickets WHERE id = ?').get(p.ticketId) !== undefined;
    const existing = ctx.db
      .prepare('SELECT * FROM survey_responses WHERE message_id = ?')
      .get(p.messageId) as ResponseRow | undefined;
    if (existing !== undefined) {
      ctx.db
        .prepare(
          'UPDATE survey_responses SET score = ?, comment = coalesce(?, comment), updated_at = ? WHERE id = ?',
        )
        .run(input.score, comment, at, existing.id);
      return fromRow(
        ctx.db
          .prepare('SELECT * FROM survey_responses WHERE id = ?')
          .get(existing.id) as ResponseRow,
      );
    }
    const id = ctx.newId();
    ctx.db
      .prepare(
        `INSERT INTO survey_responses (id, message_id, survey, contact_id, ticket_id, score, comment, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        p.messageId,
        p.survey,
        contactExists ? p.contactId : null,
        ticketExists ? p.ticketId : null,
        input.score,
        comment,
        at,
        at,
      );
    if (contactExists) {
      recordEvent(ctx, {
        type: 'survey.answered',
        contactId: p.contactId,
        source: 'tracking',
        occurredAt: at,
        properties: {
          survey: p.survey,
          score: input.score,
          comment,
          messageId: p.messageId,
          ticketId: ticketExists ? (p.ticketId ?? null) : null,
        },
        idempotencyKey: `survey:${p.messageId}`,
      });
    }
    return fromRow(
      ctx.db.prepare('SELECT * FROM survey_responses WHERE id = ?').get(id) as ResponseRow,
    );
  })();
}

export interface SurveyResults {
  survey: SurveyKind;
  responses: number;
  average: number | null;
  /** NPS: % promoters (9-10) minus % detractors (0-6), from -100 to 100. */
  nps?: number | null;
  promoters?: number;
  passives?: number;
  detractors?: number;
  /** CSAT: % of answers that are 4 or 5. */
  satisfied?: number | null;
  /** How many people gave each score. */
  byScore: Record<string, number>;
}

/** The headline numbers for a survey, optionally since a date. */
export function surveyResults(
  ctx: Ctx,
  survey: SurveyKind,
  options: { since?: Date } = {},
): SurveyResults {
  const rows = ctx.db
    .prepare('SELECT score FROM survey_responses WHERE survey = ? AND created_at >= ?')
    .all(survey, options.since?.toISOString() ?? '') as { score: number }[];
  const n = rows.length;
  const scale = SURVEY_SCALES[survey];
  const byScore: Record<string, number> = {};
  for (let s = scale.min; s <= scale.max; s++) byScore[String(s)] = 0;
  let sum = 0;
  for (const r of rows) {
    sum += r.score;
    byScore[String(r.score)] = (byScore[String(r.score)] ?? 0) + 1;
  }
  const pct = (k: number) => (n === 0 ? null : Math.round((k / n) * 1000) / 10);
  const average = n === 0 ? null : Math.round((sum / n) * 100) / 100;
  if (survey === 'nps') {
    const promoters = rows.filter((r) => r.score >= 9).length;
    const detractors = rows.filter((r) => r.score <= 6).length;
    return {
      survey,
      responses: n,
      average,
      nps: n === 0 ? null : Math.round(((promoters - detractors) / n) * 100),
      promoters,
      passives: n - promoters - detractors,
      detractors,
      byScore,
    };
  }
  return {
    survey,
    responses: n,
    average,
    satisfied: pct(rows.filter((r) => r.score >= 4).length),
    byScore,
  };
}

/** The answer page's content (the number picked in the email, a comment box and Send). */
export function surveyFormHtml(
  survey: SurveyKind,
  picked: number | null,
  business: string,
): string {
  const s = SURVEY_SCALES[survey];
  const ends = SCALE_ENDS[survey];
  let options = '';
  for (let n = s.min; n <= s.max; n++) {
    options +=
      `<label style="display:inline-block;margin:3px;padding:.4em .6em;border:1px solid #ccc;border-radius:6px">` +
      `<input type="radio" name="s" value="${String(n)}" required${n === picked ? ' checked' : ''}> ${String(n)}</label>`;
  }
  return (
    `<h1>${escapeHtml(s.question)}</h1><form method="post"><p>${options}</p>` +
    `<p style="font-size:14px;color:#666">${escapeHtml(ends)}</p>` +
    `<p><label>Anything to add? (optional)<br><textarea name="comment" maxlength="2000" rows="4" style="width:100%;font:inherit"></textarea></label></p>` +
    `<button type="submit">Send</button></form><p style="font-size:14px;color:#666">${escapeHtml(business)}</p>`
  );
}
