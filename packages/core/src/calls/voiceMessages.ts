import { z } from 'zod';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { audit } from '../team/audit.js';
import { callBlocker, callChoice } from './callChoices.js';
import { HANG_UP, play, say, twiml, type PhoneLine } from './phoneLine.js';
import { getPhoneCall, ownOngoing, type PhoneCall } from './phoneCalls.js';
import { needTwilioPhone, ownPhone } from './phoneSettings.js';

/**
 * Messages to leave when a call somebody made themselves reaches a voicemail. Only in that call,
 * one person at a time: there is no way to leave them without calling, or for many people at once.
 */
export interface VoiceMessage {
  id: string;
  name: string;
  kind: 'typed' | 'recorded';
  words: string | null;
  /** It advertises something. */
  marketing: boolean;
  /** False while its recording is not there yet. */
  ready: boolean;
  createdAt: string;
}

const SELECT = `SELECT id, name, kind, words, marketing, created_at AS createdAt,
    (kind = 'typed' OR recording_sid IS NOT NULL) AS ready FROM voice_messages`;
const fromRow = (r: unknown): VoiceMessage => {
  const row = r as Omit<VoiceMessage, 'marketing' | 'ready'> & { marketing: number; ready: number };
  return { ...row, marketing: row.marketing === 1, ready: row.ready === 1 };
};

export const voiceMessages = (ctx: Ctx): VoiceMessage[] =>
  ctx.db.prepare(`${SELECT} ORDER BY id DESC LIMIT 100`).all().map(fromRow);

function getMessage(ctx: Ctx, id: string): VoiceMessage {
  const row = ctx.db.prepare(`${SELECT} WHERE id = ?`).get(id);
  if (row === undefined) throw notFound('Voicemail message', id);
  return fromRow(row);
}

const schema = z
  .object({
    name: z.string().trim().min(1).max(100),
    /** The words, for a computer's voice; left out: they are spoken on the person's own phone. */
    words: z.string().trim().min(10).max(1000).optional(),
    marketing: z.boolean(),
  })
  .strict();

const MOST_SECONDS = 90;

/** Saves typed words, or rings the person's own phone so that they can speak the message. */
export async function addVoiceMessage(
  ctx: Ctx,
  line: PhoneLine,
  userId: string,
  input: unknown,
): Promise<VoiceMessage> {
  const v = parseInput(schema, input, 'voicemail message');
  const { number } = needTwilioPhone(ctx);
  let callSid: string | null = null;
  if (v.words === undefined) {
    const mine = ownPhone(ctx, userId);
    if (mine === null) {
      throw new SamError('CONFLICT', 'Add your own phone number first, under Calls > Set up');
    }
    callSid = await line.call({
      to: mine,
      from: number,
      ringSeconds: 25,
      twiml: twiml(
        say('Speak your message now, and hang up when you are done.'),
        '<Start><Recording channels="mono"/></Start>',
        `<Pause length="${String(MOST_SECONDS)}"/>`,
      ),
    });
  }
  const id = ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO voice_messages (id, name, kind, words, marketing, call_sid, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      v.name,
      v.words === undefined ? 'recorded' : 'typed',
      v.words ?? null,
      v.marketing ? 1 : 0,
      callSid,
      userId,
      timestamp(ctx),
    );
  return getMessage(ctx, id);
}

/** Looks for the recordings of messages just spoken; asks nothing when none is awaited. */
export async function findSpokenMessages(ctx: Ctx, line: PhoneLine): Promise<void> {
  const since = new Date(ctx.now().getTime() - 3_600_000).toISOString();
  const waiting = ctx.db
    .prepare(
      `SELECT id, call_sid AS sid FROM voice_messages
       WHERE kind = 'recorded' AND recording_sid IS NULL AND created_at > ?`,
    )
    .all(since) as { id: string; sid: string }[];
  for (const m of waiting) {
    if ((await line.get(m.sid)).status !== 'completed') continue;
    const recording = (await line.recordings(m.sid))[0];
    if (recording === undefined) continue;
    ctx.db.prepare('UPDATE voice_messages SET recording_sid = ? WHERE id = ?').run(recording, m.id);
  }
}

export async function deleteVoiceMessage(ctx: Ctx, line: PhoneLine, id: string): Promise<void> {
  getMessage(ctx, id);
  const sid = ctx.db
    .prepare('SELECT recording_sid FROM voice_messages WHERE id = ?')
    .pluck()
    .get(id) as string | null;
  if (sid !== null) await line.deleteRecording(sid);
  ctx.db.prepare('DELETE FROM voice_messages WHERE id = ?').run(id);
}

/** Why this message may not be left for this person, or null. */
export function messageBlocker(ctx: Ctx, m: VoiceMessage, contactId: string): string | null {
  const blocked = callBlocker(ctx, getContact(ctx, contactId));
  if (blocked !== null) return blocked;
  if (!m.ready) return 'The recording of this message is not there yet';
  if ((m.kind === 'typed' || m.marketing) && callChoice(ctx, contactId).agreed === null) {
    return m.marketing
      ? 'It advertises something, and they have not agreed to that'
      : 'It is read by a computer’s voice, and they have not agreed to that';
  }
  return null;
}

/** Leaves the message in the call this person is in now, and hangs up after it. */
export async function leaveMessage(
  ctx: Ctx,
  line: PhoneLine,
  userId: string,
  callId: string,
  messageId: string,
): Promise<PhoneCall> {
  const m = getMessage(ctx, messageId);
  const going = ownOngoing(ctx, userId, callId);
  const call = getPhoneCall(ctx, callId);
  if (going.status !== 'talking' || going.customer_sid === null) {
    throw new SamError('CONFLICT', 'Wait until their voicemail has answered');
  }
  if (call.leftMessage !== null) throw new SamError('CONFLICT', 'A message was left already');
  const blocked = messageBlocker(ctx, m, call.contactId);
  if (blocked !== null) throw new SamError('CONFLICT', `${blocked}.`);
  const recording = ctx.db
    .prepare('SELECT recording_sid FROM voice_messages WHERE id = ?')
    .pluck()
    .get(m.id) as string | null;
  await line.change(
    going.customer_sid,
    twiml(
      m.kind === 'typed' ? say(m.words ?? '') : play(line.recordingUrl(recording ?? '')),
      HANG_UP,
    ),
  );
  ctx.db
    .prepare("UPDATE phone_calls SET left_message = ?, outcome = 'left voicemail' WHERE id = ?")
    .run(m.name, callId);
  audit(ctx, {
    action: 'phone.message_left',
    objectType: 'contact',
    objectId: call.contactId,
    summary: `Left the voicemail message “${m.name}” in a call`,
  });
  return getPhoneCall(ctx, callId);
}
