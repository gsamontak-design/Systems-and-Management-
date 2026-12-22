import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { SamError } from '../errors.js';
import { sendBlocker } from '../channels/consent.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { needSettings, sendDocumentEmail } from '../revenue/documents.js';
import { hashPassword, verifyPassword } from '../team/users.js';
import type { AnswerDeps } from './ticketChannels.js';
import { getTicket } from './tickets.js';

/**
 * Is the caller really the customer? SAM sends a one-time code to the email or phone already
 * on file and the caller reads it out, or they answer a question they chose earlier. Codes and
 * answers are only kept as salted hashes: nobody on the team can look them up, and SAM only
 * says right or wrong. Few tries, few checks an hour, and every check is on record.
 */
const CODE_MINUTES = 10;
const TRIES = 3;
const CHECKS_AN_HOUR = 5;

export interface CallerCheck {
  id: string;
  contactId: string;
  ticketId: string | null;
  /** Who on the team asked. */
  by: string | null;
  method: 'email' | 'text' | 'question';
  status: 'waiting' | 'passed' | 'failed';
  triesLeft: number;
  createdAt: string;
  expiresAt: string;
  finishedAt: string | null;
}

interface CheckRow {
  id: string;
  contact_id: string;
  ticket_id: string | null;
  user_name: string | null;
  method: CallerCheck['method'];
  code_hash: string | null;
  tries: number;
  status: CallerCheck['status'];
  created_at: string;
  expires_at: string;
  finished_at: string | null;
}

/** One nobody finished in time has failed, whenever it is looked at. */
const fromRow = (ctx: Ctx, r: CheckRow): CallerCheck => ({
  id: r.id,
  contactId: r.contact_id,
  ticketId: r.ticket_id,
  by: r.user_name,
  method: r.method,
  status: r.status === 'waiting' && r.expires_at <= timestamp(ctx) ? 'failed' : r.status,
  triesLeft: Math.max(0, TRIES - r.tries),
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  finishedAt: r.finished_at,
});

function checkRow(ctx: Ctx, id: string): CheckRow {
  const row = ctx.db.prepare('SELECT * FROM caller_checks WHERE id = ?').get(id) as
    CheckRow | undefined;
  if (row === undefined) throw notFound('Check', id);
  return row;
}

export interface CallerCheckView {
  /** Where a code can go. */
  email: string | null;
  phone: string | null;
  /** The question to ask; its answer is never given out. */
  question: string | null;
  /** The last checks, newest first. */
  checks: CallerCheck[];
}

const questionRow = (ctx: Ctx, contactId: string) =>
  ctx.db
    .prepare('SELECT question, answer_hash FROM caller_questions WHERE contact_id = ?')
    .get(contactId) as { question: string; answer_hash: string } | undefined;

export function callerChecks(ctx: Ctx, contactId: string): CallerCheckView {
  const c = getContact(ctx, contactId);
  return {
    email: c.email,
    phone: c.phone,
    question: questionRow(ctx, contactId)?.question ?? null,
    checks: (
      ctx.db
        .prepare(
          'SELECT * FROM caller_checks WHERE contact_id = ? ORDER BY created_at DESC, id DESC LIMIT 10',
        )
        .all(contactId) as CheckRow[]
    ).map((r) => fromRow(ctx, r)),
  };
}

/** Said aloud, so capitals, spaces and full stops make no difference. */
const plain = (said: string) =>
  said
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');

const questionSchema = z
  .object({
    question: z.string().trim().min(1).max(200),
    secretAnswer: z
      .string()
      .max(200)
      .refine((a) => plain(a).length >= 3, 'needs at least 3 letters or numbers'),
  })
  .strict();

/** Keeps the question a customer chose, with its answer as a hash; null takes it off. */
export function setCallerQuestion(
  ctx: Ctx,
  contactId: string,
  input: z.input<typeof questionSchema> | null,
): CallerCheckView {
  getContact(ctx, contactId);
  if (input === null) {
    ctx.db.prepare('DELETE FROM caller_questions WHERE contact_id = ?').run(contactId);
    return callerChecks(ctx, contactId);
  }
  const v = parseInput(questionSchema, input, 'question');
  if (plain(v.question).includes(plain(v.secretAnswer))) {
    throw new SamError('VALIDATION', 'The question gives its own answer away');
  }
  ctx.db
    .prepare(
      `INSERT INTO caller_questions (id, contact_id, question, answer_hash, created_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT (contact_id) DO UPDATE SET question = excluded.question,
         answer_hash = excluded.answer_hash, created_at = excluded.created_at`,
    )
    .run(ctx.newId(), contactId, v.question, hashPassword(plain(v.secretAnswer)), timestamp(ctx));
  return callerChecks(ctx, contactId);
}

function begin(
  ctx: Ctx,
  input: { contactId: string; ticketId?: string | null; by: string },
  method: CallerCheck['method'],
  hash: string,
): CheckRow {
  if (input.ticketId != null) getTicket(ctx, input.ticketId);
  const now = ctx.now().getTime();
  const lately = ctx.db
    .prepare('SELECT count(*) FROM caller_checks WHERE contact_id = ? AND created_at > ?')
    .pluck()
    .get(input.contactId, new Date(now - 3_600_000).toISOString()) as number;
  if (lately >= CHECKS_AN_HOUR) {
    throw new SamError(
      'CONFLICT',
      `This customer was checked ${String(CHECKS_AN_HOUR)} times in the last hour. Try again later.`,
    );
  }
  const id = ctx.newId();
  ctx.db.transaction(() => {
    // Only the newest code works.
    ctx.db
      .prepare(
        `UPDATE caller_checks SET status = 'failed', code_hash = NULL, finished_at = ?
         WHERE contact_id = ? AND status = 'waiting'`,
      )
      .run(timestamp(ctx), input.contactId);
    ctx.db
      .prepare(
        `INSERT INTO caller_checks (id, contact_id, ticket_id, user_name, method, code_hash,
           status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?, ?)`,
      )
      .run(
        id,
        input.contactId,
        input.ticketId ?? null,
        input.by,
        method,
        hash,
        timestamp(ctx),
        new Date(now + CODE_MINUTES * 60_000).toISOString(),
      );
  })();
  return checkRow(ctx, id);
}

/** Sends a one-time code to the address on file. The code itself is never shown or kept. */
export async function sendCallerCode(
  ctx: Ctx,
  input: {
    contactId: string;
    ticketId?: string | null;
    by: string;
    method: 'email' | 'text';
    /** The customer's own AI assistant asks, not a caller. */
    forAssistant?: boolean;
  },
  deps: AnswerDeps,
): Promise<CallerCheck> {
  const contact = getContact(ctx, input.contactId);
  const { businessName } = needSettings(ctx);
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const works = `It works for ${String(CODE_MINUTES)} minutes.`;
  const says =
    input.forAssistant === true
      ? `Your code for ${businessName} is ${code}. An AI assistant asked for it, to look up your invoices or orders with us. Give it the code only if you asked it to. ${works} If you did not ask, you can ignore this email: don't give the code to anyone.`
      : `Your code for ${businessName} is ${code}. Read it out to the person you are talking to. ` +
        `${works} If you are not talking to us right now, someone may be pretending to be you: don't give the code to anyone.`;
  if (input.method === 'email') {
    if (contact.email === null) throw new SamError('CONFLICT', 'No email address is on file');
    if (deps.email === undefined) throw new SamError('CONFLICT', 'Connect your email first');
  } else {
    if (contact.phone === null) throw new SamError('CONFLICT', 'No phone number is on file');
    if (deps.sms === undefined) throw new SamError('CONFLICT', 'Connect your text messages first');
    const blocker = sendBlocker(ctx, contact.id, 'sms', 'transactional');
    if (blocker !== null) throw new SamError('CONFLICT', `Can't text this contact: ${blocker}`);
  }
  const check = begin(ctx, input, input.method, hashPassword(code));
  try {
    if (deps.email !== undefined && input.method === 'email') {
      // Only the subject of these is kept with the customer's messages.
      await sendDocumentEmail(ctx, deps.email, {
        contactId: contact.id,
        subject: `Your code for ${businessName}`,
        intro: [says],
        table: { text: '', html: '' },
        outro: [],
      });
    } else if (deps.sms !== undefined) {
      // Not sendSms: that keeps the words, and the team could read the code there.
      const id = ctx.newId();
      const { providerMessageId } = await deps.sms.send({
        to: contact.phone ?? '',
        text: says,
        via: 'sms',
        messageId: id,
      });
      ctx.db
        .prepare(
          `INSERT INTO messages (id, channel, contact_id, to_address, subject, status,
             provider_message_id, created_at, sent_at, via)
           VALUES (?, 'sms', ?, ?, 'A one-time code (not kept)', 'sent', ?, ?, ?, 'sms')`,
        )
        .run(id, contact.id, contact.phone, providerMessageId, timestamp(ctx), timestamp(ctx));
    }
  } catch (error) {
    ctx.db.prepare('DELETE FROM caller_checks WHERE id = ?').run(check.id);
    throw new SamError(
      'CONFLICT',
      `The code could not be sent: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return fromRow(ctx, check);
}

/** Starts a check with the question the customer chose. */
export function askCallerQuestion(
  ctx: Ctx,
  input: { contactId: string; ticketId?: string | null; by: string },
): CallerCheck {
  getContact(ctx, input.contactId);
  const q = questionRow(ctx, input.contactId);
  if (q === undefined) {
    throw new SamError('CONFLICT', 'This customer has not chosen a question yet');
  }
  return fromRow(ctx, begin(ctx, input, 'question', q.answer_hash));
}

/** Compares what the caller said. Too many wrong ones, or too late, and the check has failed. */
export function answerCallerCheck(ctx: Ctx, id: string, said: string): CallerCheck {
  const row = checkRow(ctx, id);
  if (fromRow(ctx, row).status !== 'waiting' || row.code_hash === null) {
    throw new SamError('CONFLICT', 'This check is over. Start a new one.');
  }
  const right = verifyPassword(plain(said.slice(0, 200)), row.code_hash);
  const tries = row.tries + 1;
  const status = right ? 'passed' : tries >= TRIES ? 'failed' : 'waiting';
  const over = status !== 'waiting';
  ctx.db
    .prepare(
      'UPDATE caller_checks SET tries = ?, status = ?, code_hash = ?, finished_at = ? WHERE id = ?',
    )
    .run(tries, status, over ? null : row.code_hash, over ? timestamp(ctx) : null, id);
  return fromRow(ctx, checkRow(ctx, id));
}
