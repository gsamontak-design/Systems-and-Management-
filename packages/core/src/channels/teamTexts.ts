import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { normalizePhone } from '../crm/normalize.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { reachSettings } from '../ai/reachSettings.js';
import { safeEqual, sha256 } from '../security/secrets.js';
import { audit } from '../team/audit.js';
import type { User } from '../team/users.js';
import { suppressionReason } from './consent.js';
import type { SmsTransport } from './sms.js';

/**
 * Team members who ask SAM from their phone or from Slack, and what they asked. A phone number
 * counts only after a code sent to it was typed in SAM; a Slack person only after they sent the
 * bot a code that SAM showed them. The sender of a text can still be faked, so:
 *   answers only ever go to the confirmed number, never back to wherever a text came from;
 *   nothing asked this way changes anything until someone approves it inside SAM.
 * (The answers are made in ai/reach.ts.)
 */
export type ReachVia = 'text' | 'slack';

const CODE_MS = 10 * 60_000;
const MAX_TRIES = 5;
const CODES_AN_HOUR = 3;
export const REACH_PER_HOUR = 20;
export const REACH_PER_DAY = 60;
/** Older ones (this computer was off) are not answered: the moment has passed. */
const TOO_OLD_MS = 6 * 3_600_000;
const MAX_QUESTION = 1000;
/** These are for the provider's own rules, whoever sends them (see sms.ts). */
const STOP = /^\W*(stop|stopall|unsubscribe|cancel|end|quit|optout)\W*$/i;
const START = /^\W*(start|unstop)\W*$/i;

export interface ReachPerson {
  id: string;
  userId: string;
  name: string;
  via: ReachVia;
  /** The phone number; for Slack nothing people would know. */
  address: string;
  since: string;
  /** Questions in the last day. */
  asked: number;
}

/** Who may ask from outside, everyone's or one person's own. */
export function reachPeople(ctx: Ctx, userId?: string): ReachPerson[] {
  const dayAgo = new Date(ctx.now().getTime() - 86_400_000).toISOString();
  return ctx.db
    .prepare(
      `SELECT p.id, p.user_id AS userId, u.name, p.via, p.address, p.created_at AS since,
         (SELECT count(*) FROM reach_messages m WHERE m.person_id = p.id AND m.created_at >= ?) AS asked
       FROM reach_people p JOIN users u ON u.id = p.user_id
       WHERE ? IS NULL OR p.user_id = ? ORDER BY u.name, p.via`,
    )
    .all(dayAgo, userId ?? null, userId ?? null) as ReachPerson[];
}

export function removeReachPerson(ctx: Ctx, id: string, userId?: string): void {
  const person = reachPeople(ctx, userId).find((p) => p.id === id);
  if (person === undefined) throw notFound('Connection', id);
  ctx.db.prepare('DELETE FROM reach_people WHERE id = ?').run(id);
  audit(ctx, {
    action: 'ai_reach.person_removed',
    summary: `${person.name} can no longer ask SAM ${person.via === 'text' ? 'by text' : 'in Slack'}`,
  });
}

function connect(ctx: Ctx, userId: string, via: ReachVia, address: string): void {
  const taken = ctx.db
    .prepare('SELECT user_id FROM reach_people WHERE via = ? AND address = ?')
    .pluck()
    .get(via, address) as string | undefined;
  if (taken !== undefined && taken !== userId) {
    throw new SamError('CONFLICT', 'Someone else in your team uses this already');
  }
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM reach_codes WHERE user_id = ? AND via = ?').run(userId, via);
    ctx.db.prepare('DELETE FROM reach_people WHERE user_id = ? AND via = ?').run(userId, via);
    ctx.db
      .prepare(
        'INSERT INTO reach_people (id, user_id, via, address, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(ctx.newId(), userId, via, address, timestamp(ctx));
    audit(ctx, {
      action: 'ai_reach.person_added',
      objectType: 'user',
      objectId: userId,
      summary: `Can ask SAM ${via === 'text' ? 'by text' : 'in Slack'} now`,
    });
  })();
}

function newCode(ctx: Ctx, userId: string, via: ReachVia, address: string | null): string {
  const code = String(randomInt(10 ** 7, 10 ** 8));
  ctx.db
    .prepare(
      `INSERT INTO reach_codes (user_id, via, address, code_hash, expires_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id, via) DO UPDATE SET address = excluded.address,
         code_hash = excluded.code_hash, tries = 0, expires_at = excluded.expires_at`,
    )
    .run(userId, via, address, sha256(code), new Date(ctx.now().getTime() + CODE_MS).toISOString());
  return code;
}

interface CodeRow {
  user_id: string;
  address: string | null;
  code_hash: string;
  tries: number;
}

/** Texts a code to the number someone says is theirs. */
export async function startPhone(
  ctx: Ctx,
  user: User,
  typed: string,
  transport: SmsTransport,
): Promise<{ phone: string }> {
  if (!reachSettings(ctx).texts) {
    throw new SamError('CONFLICT', 'Asking SAM by text is off. The owner can turn it on.');
  }
  const phone = normalizePhone(typed);
  if (phone?.startsWith('+') !== true) {
    throw new SamError(
      'VALIDATION',
      'Type your mobile number with its country, like +44 7700 900123',
    );
  }
  if (suppressionReason(ctx, 'sms', phone) !== null) {
    throw new SamError(
      'CONFLICT',
      'This number asked for no more texts. Text START to your business number first.',
    );
  }
  const hourAgo = new Date(ctx.now().getTime() - 3_600_000).toISOString();
  const sent = ctx.db
    .prepare(
      "SELECT count(*) FROM audit_log WHERE action = 'ai_reach.code_sent' AND object_id = ? AND at >= ?",
    )
    .pluck()
    .get(user.id, hourAgo) as number;
  if (sent >= CODES_AN_HOUR) {
    throw new SamError('CONFLICT', 'Too many codes were sent. Try again in an hour.');
  }
  const code = newCode(ctx, user.id, 'text', phone);
  audit(ctx, {
    action: 'ai_reach.code_sent',
    objectType: 'user',
    objectId: user.id,
    summary: 'Asked for a code to confirm a phone number',
  });
  try {
    await transport.send({
      to: phone,
      text: `Your code for SAM is ${code}. Type it in SAM within 10 minutes. Didn't ask for it? Ignore this text.`,
      via: 'sms',
      messageId: ctx.newId(),
    });
  } catch (error) {
    throw new SamError(
      'CONFLICT',
      `The code could not be sent: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return { phone };
}

/** The code that arrived on the phone, typed in SAM. */
export function confirmPhone(ctx: Ctx, user: User, typed: string): ReachPerson[] {
  const code = typed.replace(/\s/g, '');
  const row = ctx.db
    .prepare("SELECT * FROM reach_codes WHERE user_id = ? AND via = 'text' AND expires_at > ?")
    .get(user.id, timestamp(ctx)) as CodeRow | undefined;
  if (row?.address == null || row.tries >= MAX_TRIES) {
    throw new SamError('CONFLICT', 'That code no longer works. Ask for a new one.');
  }
  if (!safeEqual(sha256(code), row.code_hash)) {
    ctx.db
      .prepare("UPDATE reach_codes SET tries = tries + 1 WHERE user_id = ? AND via = 'text'")
      .run(user.id);
    throw new SamError('VALIDATION', 'That is not the code in the text');
  }
  connect(ctx, user.id, 'text', row.address);
  return reachPeople(ctx, user.id);
}

/** A code to send to the bot in Slack, which shows whose Slack account it is. */
export function startSlackPerson(ctx: Ctx, user: User): { code: string } {
  if (!reachSettings(ctx).slack) {
    throw new SamError('CONFLICT', 'Asking SAM in Slack is off. The owner can turn it on.');
  }
  return { code: newCode(ctx, user.id, 'slack', null) };
}

/** Connects a Slack person who sent a code from SAM; false when it is none. */
export function confirmSlackPerson(ctx: Ctx, address: string, text: string): boolean {
  const code = /^\D{0,20}(\d{8})\D{0,5}$/.exec(text.trim())?.[1];
  if (code === undefined) return false;
  const row = ctx.db
    .prepare("SELECT * FROM reach_codes WHERE via = 'slack' AND code_hash = ? AND expires_at > ?")
    .get(sha256(code), timestamp(ctx)) as CodeRow | undefined;
  if (row === undefined) return false;
  connect(ctx, row.user_id, 'slack', address);
  return true;
}

const askedSchema = z.object({
  via: z.enum(['text', 'slack']),
  address: z.string().min(1),
  /** Where the answer goes: "sms", "whatsapp", or a Slack conversation. */
  channel: z.string().min(1).max(200),
  key: z.string().min(1).max(200),
  text: z.string(),
  at: z.date().optional(),
});

/**
 * Keeps a question from a confirmed person until it is answered. "unknown" when nobody is
 * confirmed there, so the caller treats it like anyone's message.
 */
export function takeQuestion(
  ctx: Ctx,
  input: z.input<typeof askedSchema>,
): 'taken' | 'too_many' | 'unknown' {
  const v = parseInput(askedSchema, input, 'question');
  const person = ctx.db
    .prepare('SELECT id FROM reach_people WHERE via = ? AND address = ?')
    .pluck()
    .get(v.via, v.address) as string | undefined;
  if (person === undefined) return 'unknown';
  const now = ctx.now().getTime();
  const since = (ms: number) =>
    ctx.db
      .prepare(
        "SELECT count(*) FROM reach_messages WHERE person_id = ? AND status <> 'left' AND created_at >= ?",
      )
      .pluck()
      .get(person, new Date(now - ms).toISOString()) as number;
  const tooMany = since(3_600_000) >= REACH_PER_HOUR || since(86_400_000) >= REACH_PER_DAY;
  const old = v.at !== undefined && now - v.at.getTime() > TOO_OLD_MS;
  const text = v.text.trim().slice(0, MAX_QUESTION);
  const answer = !tooMany && !old && text !== '';
  ctx.db
    .prepare(
      `INSERT INTO reach_messages (id, external_id, person_id, channel, body, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (external_id) DO NOTHING`,
    )
    .run(
      ctx.newId(),
      `${v.via}:${v.key}`,
      person,
      v.channel,
      answer ? text : '',
      answer ? 'waiting' : 'left',
      timestamp(ctx),
    );
  return tooMany ? 'too_many' : 'taken';
}

/** Whether a text to the business is a team member's question; then it is no customer's. */
export function takeTeamText(
  ctx: Ctx,
  input: { from: string; text: string; via: 'sms' | 'whatsapp'; key: string; at?: Date },
): boolean {
  if (!reachSettings(ctx).texts || START.test(input.text)) return false;
  const phone = normalizePhone(input.from);
  if (phone === null) return false;
  if (STOP.test(input.text)) {
    // Then no more answers either; the caller puts the number on the do-not-text list.
    ctx.db.prepare("DELETE FROM reach_people WHERE via = 'text' AND address = ?").run(phone);
    return false;
  }
  return (
    takeQuestion(ctx, {
      via: 'text',
      address: phone,
      channel: input.via,
      key: input.key,
      text: input.text,
      ...(input.at === undefined ? {} : { at: input.at }),
    }) !== 'unknown'
  );
}
