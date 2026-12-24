import type { Workspace } from '../config/workspace.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { wallTime, zonedTime } from '../service/calendar.js';
import { getSettings } from '../settings/settings.js';
import { callBlocker } from './callChoices.js';
import { addCallNote } from './callNotes.js';
import { calledBack } from './missedCalls.js';
import {
  dial,
  HANG_UP,
  RECORD,
  room,
  say,
  twiml,
  type LineCall,
  type PhoneLine,
} from './phoneLine.js';
import { dialNumber, refusedNumber } from './phoneNumbers.js';
import { needTwilioPhone, ownPhone, phoneSettings } from './phoneSettings.js';
import { talkSeconds } from './talkSeconds.js';

/**
 * Calls placed through the business's own Twilio number: it rings the person's own phone, then
 * the customer. SAM asks Twilio how the call goes, so nothing has to reach this computer.
 */
export interface PhoneCall {
  id: string;
  contactId: string;
  contactName: string | null;
  number: string;
  userId: string | null;
  userName: string | null;
  status: 'ringing_you' | 'ringing_them' | 'talking' | 'ended';
  outcome: string | null;
  problem: string | null;
  recording: 'none' | 'waiting' | 'saved' | 'removed' | 'missing';
  seconds: number | null;
  costMicros: number | null;
  currency: string | null;
  ourSeconds: number | null;
  theirSeconds: number | null;
  leftMessage: string | null;
  noteId: string | null;
  startedAt: string;
  endedAt: string | null;
}

const SELECT = `SELECT p.id, p.contact_id AS contactId,
    coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''),
      c.email) AS contactName,
    p.number, p.user_id AS userId, u.name AS userName, p.status, p.outcome, p.problem, p.recording,
    p.seconds, p.cost_micros AS costMicros, p.currency, p.our_seconds AS ourSeconds,
    p.their_seconds AS theirSeconds, p.left_message AS leftMessage, p.note_id AS noteId,
    p.started_at AS startedAt, p.ended_at AS endedAt
  FROM phone_calls p JOIN contacts c ON c.id = p.contact_id LEFT JOIN users u ON u.id = p.user_id`;

export function getPhoneCall(ctx: Ctx, id: string): PhoneCall {
  const row = ctx.db.prepare(`${SELECT} WHERE p.id = ?`).get(id);
  if (row === undefined) throw notFound('Call', id);
  return row as PhoneCall;
}

export const phoneCalls = (ctx: Ctx, about: { contactId?: string } = {}): PhoneCall[] =>
  ctx.db
    .prepare(
      `${SELECT} WHERE (@id IS NULL OR p.contact_id = @id) ORDER BY p.started_at DESC, p.id DESC LIMIT 100`,
    )
    .all({ id: about.contactId ?? null }) as PhoneCall[];

/** The call this person has going on now, or null. */
export function ongoingCall(ctx: Ctx, userId: string): PhoneCall | null {
  return (
    (ctx.db
      .prepare(`${SELECT} WHERE p.user_id = ? AND p.status <> 'ended' ORDER BY p.id DESC LIMIT 1`)
      .get(userId) as PhoneCall | undefined) ?? null
  );
}

/** Calls SAM placed since midnight, where the business is. */
export function callsToday(ctx: Ctx): number {
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  const midnight = zonedTime({ ...wallTime(ctx.now(), zone), h: 0, mi: 0 }, zone).toISOString();
  return ctx.db
    .prepare('SELECT count(*) FROM phone_calls WHERE started_at >= ?')
    .pluck()
    .get(midnight) as number;
}

const RING_YOU = 20; // Before most phones' own voicemail picks up.
const RING_THEM = 35;
const roomOf = (id: string) => `sam-${id}`;

/** Rings this person's own phone, and then the contact. */
export async function startCall(
  ctx: Ctx,
  line: PhoneLine,
  userId: string,
  contactId: string,
): Promise<PhoneCall> {
  const settings = needTwilioPhone(ctx);
  const contact = getContact(ctx, contactId);
  const blocked = callBlocker(ctx, contact);
  if (blocked !== null) throw new SamError('CONFLICT', `${blocked}.`);
  const { country } = phoneSettings(ctx);
  const refused = refusedNumber(contact.phone ?? '', country);
  if (refused !== null) throw new SamError('CONFLICT', refused);
  const number = dialNumber(contact.phone ?? '', country) ?? '';
  const mine = ownPhone(ctx, userId);
  if (mine === null) {
    throw new SamError('CONFLICT', 'Add your own phone number first, under Calls > Set up');
  }
  if (number === mine || number === settings.number) {
    throw new SamError('CONFLICT', 'That is your own number');
  }
  const id = ctx.newId();
  // Looked up and saved in one go, so two clicks never place two calls.
  ctx.db
    .transaction(() => {
      if (ongoingCall(ctx, userId) !== null) {
        throw new SamError('CONFLICT', 'You have a call going on already');
      }
      if (callsToday(ctx) >= settings.dailyLimit) {
        throw new SamError(
          'CONFLICT',
          `Today’s limit of ${String(settings.dailyLimit)} calls is reached. An owner or admin can change it under Calls > Set up.`,
        );
      }
      ctx.db
        .prepare(
          `INSERT INTO phone_calls (id, contact_id, number, user_id, status, notice, recording, started_at)
           VALUES (?, ?, ?, ?, 'ringing_you', ?, ?, ?)`,
        )
        .run(
          id,
          contactId,
          number,
          userId,
          settings.record ? settings.notice : null,
          settings.record ? 'waiting' : 'none',
          timestamp(ctx),
        );
    })
    .immediate();
  try {
    const sid = await line.call({
      to: mine,
      from: settings.number,
      ringSeconds: RING_YOU,
      twiml: settings.record
        ? // Both hear the notice; theirs, and the recording after it, are in their own call.
          twiml(say(settings.notice), room(roomOf(id)))
        : twiml(say('Calling them now.'), dial(number, settings.number)),
    });
    ctx.db.prepare('UPDATE phone_calls SET sid = ? WHERE id = ?').run(sid, id);
  } catch (error) {
    finish(ctx, id, { outcome: null, seconds: 0, problem: words(error) });
    throw new SamError('CONFLICT', words(error), { cause: error });
  }
  return getPhoneCall(ctx, id);
}

const words = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 500);

/** Hangs up a call that is going on. */
export async function endCall(ctx: Ctx, line: PhoneLine, userId: string, id: string) {
  const sids = ownOngoing(ctx, userId, id);
  for (const sid of [sids.customer_sid, sids.sid]) if (sid !== null) await line.end(sid);
}

/** The Twilio ids of a call this person made themselves and is still in. */
export function ownOngoing(ctx: Ctx, userId: string, id: string) {
  const row = ctx.db
    .prepare('SELECT sid, customer_sid, status, user_id FROM phone_calls WHERE id = ?')
    .get(id) as
    | { sid: string | null; customer_sid: string | null; status: string; user_id: string | null }
    | undefined;
  if (row?.user_id !== userId) throw notFound('Call', id);
  if (row.status === 'ended') throw new SamError('CONFLICT', 'That call has ended');
  return row;
}

interface Open {
  id: string;
  sid: string | null;
  customer_sid: string | null;
  contact_id: string;
  number: string;
  status: PhoneCall['status'];
  notice: string | null;
  started_at: string;
}

const OVER = new Set(['completed', 'busy', 'failed', 'no-answer', 'canceled']);
/** What Twilio says about the customer's phone, as people log it. */
const outcomeOf = (call: LineCall | null): string | null => {
  if (call === null) return null;
  if (call.status === 'completed') return call.seconds > 0 ? 'connected' : 'no answer';
  return call.status === 'busy' ? 'busy' : 'no answer';
};

const LONGEST = 5 * 3_600_000;

/** How the calls that are going on are doing. Asks nothing when there are none. */
export async function followCalls(ctx: Ctx, line: PhoneLine): Promise<void> {
  const open = ctx.db
    .prepare("SELECT * FROM phone_calls WHERE status <> 'ended' ORDER BY id")
    .all() as Open[];
  let wrong: unknown = null;
  for (const call of open) {
    try {
      await followOne(ctx, line, call);
    } catch (error) {
      wrong ??= error;
      if (ctx.now().getTime() - Date.parse(call.started_at) > LONGEST) {
        finish(ctx, call.id, { outcome: null, seconds: 0, problem: words(error) });
      }
    }
  }
  if (wrong !== null) throw wrong as Error;
}

async function followOne(ctx: Ctx, line: PhoneLine, call: Open): Promise<void> {
  if (call.sid === null) {
    // SAM was closed while it asked Twilio to call.
    if (ctx.now().getTime() - Date.parse(call.started_at) > 60_000) {
      finish(ctx, call.id, { outcome: null, seconds: 0, problem: 'The call was not placed.' });
    }
    return;
  }
  const ours = await line.get(call.sid);
  const over = OVER.has(ours.status);
  let theirs =
    call.customer_sid === null
      ? call.notice === null && ours.status !== 'queued' && ours.status !== 'ringing'
        ? ((await line.through(call.sid))[0] ?? null)
        : null
      : await line.get(call.customer_sid);
  if (theirs === null && !over && call.notice !== null && ours.status === 'in-progress') {
    const { number: from } = needTwilioPhone(ctx);
    let sid: string;
    try {
      sid = await line.call({
        to: call.number,
        from,
        ringSeconds: RING_THEM,
        twiml: twiml(say(call.notice), RECORD, room(roomOf(call.id))),
      });
    } catch (error) {
      // Never tried again: when only the answer was lost, their phone would ring twice.
      finish(ctx, call.id, { outcome: null, seconds: 0, problem: words(error) });
      await line.end(ours.sid);
      return;
    }
    ctx.db
      .prepare("UPDATE phone_calls SET customer_sid = ?, status = 'ringing_them' WHERE id = ?")
      .run(sid, call.id);
    return;
  }
  if (theirs !== null && call.customer_sid === null) {
    ctx.db.prepare('UPDATE phone_calls SET customer_sid = ? WHERE id = ?').run(theirs.sid, call.id);
  }
  const theyLeft = theirs !== null && OVER.has(theirs.status);
  if (over || theyLeft) {
    if (over && theirs !== null && !theyLeft) {
      // We hung up first: their phone must not go on ringing, or be answered by nobody.
      await line.end(theirs.sid);
      theirs = await line.get(theirs.sid);
    } else if (!over && call.notice === null) {
      return; // The last seconds of our own side: it ends by itself.
    } else if (!over && outcomeOf(theirs) !== 'connected') {
      await line.change(ours.sid, twiml(say('They did not answer.'), HANG_UP));
    } else if (!over) {
      // They may have hung up during the notice, before the room opened: nobody waits there.
      await line.end(ours.sid);
    }
    const outcome = outcomeOf(theirs);
    finish(ctx, call.id, {
      outcome,
      seconds: outcome === 'connected' ? (theirs?.seconds ?? 0) : 0,
      problem: outcome === null ? 'Your own phone was not answered, so nobody was called.' : null,
    });
    return;
  }
  const status =
    theirs === null ? call.status : theirs.status === 'in-progress' ? 'talking' : 'ringing_them';
  if (status !== call.status) {
    ctx.db.prepare('UPDATE phone_calls SET status = ? WHERE id = ?').run(status, call.id);
  }
}

/** Puts an ended call on the timeline, once. */
function finish(
  ctx: Ctx,
  id: string,
  end: { outcome: string | null; seconds: number; problem: string | null },
): void {
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    const row = ctx.db
      .prepare('SELECT outcome, contact_id, recording, sid FROM phone_calls WHERE id = ?')
      .get(id) as {
      outcome: string | null;
      contact_id: string;
      recording: PhoneCall['recording'];
      sid: string | null;
    };
    const { userId, userName, number, startedAt } = getPhoneCall(ctx, id);
    // Somebody left a message during the call: that is what came of it.
    const outcome = row.outcome ?? end.outcome;
    const eventId =
      outcome === null
        ? null
        : recordEvent(ctx, {
            type: 'call.logged',
            contactId: row.contact_id,
            source: 'user',
            occurredAt: startedAt,
            properties: {
              outcome,
              minutes: Math.round(end.seconds / 60),
              seconds: end.seconds,
              by: userName,
              byId: userId,
              phoneCallId: id,
              recorded: row.recording !== 'none' && end.seconds > 0,
            },
          }).id;
    ctx.db
      .prepare(
        `UPDATE phone_calls SET status = 'ended', outcome = ?, problem = ?, seconds = ?, event_id = ?,
           recording = ?, ended_at = ?, look_at = ? WHERE id = ?`,
      )
      .run(
        outcome,
        end.problem,
        end.seconds,
        eventId,
        end.seconds > 0 ? row.recording : 'none',
        at,
        row.sid === null ? null : at,
        id,
      );
    if (outcome === 'connected' || outcome === 'left voicemail') {
      calledBack(ctx, { contactId: row.contact_id, number }, at);
    }
  })();
}

/* ------------------------------------------------------------------ price and recording */

/** Twilio works out the price, and gets the recording ready, some time after the call. */
const LOOKS = [30, 60, 300, 1800, 7200, 43_200, 86_400];

/** The price and the recording of calls that have ended. */
export async function settleCalls(
  ctx: Ctx,
  line: PhoneLine,
  workspace: Workspace | undefined,
): Promise<void> {
  const due = ctx.db
    .prepare('SELECT * FROM phone_calls WHERE look_at <= ? ORDER BY look_at LIMIT 10')
    .all(timestamp(ctx)) as (Open & {
    looks: number;
    recording: PhoneCall['recording'];
    recording_sid: string | null;
    cost_micros: number | null;
    event_id: string | null;
    user_id: string | null;
  })[];
  let wrong: unknown = null;
  for (const call of due) {
    let done = false;
    try {
      const priced = call.cost_micros !== null || (await price(ctx, line, call));
      done = (await fetchRecording(ctx, line, workspace, call)) && priced;
    } catch (error) {
      wrong ??= error;
    }
    const wait = LOOKS[call.looks];
    ctx.db
      .prepare('UPDATE phone_calls SET look_at = ?, looks = looks + 1 WHERE id = ?')
      .run(
        done || wait === undefined
          ? null
          : new Date(ctx.now().getTime() + wait * 1000).toISOString(),
        call.id,
      );
    if (!done && wait === undefined) {
      ctx.db
        .prepare(
          "UPDATE phone_calls SET recording = 'missing' WHERE id = ? AND recording = 'waiting'",
        )
        .run(call.id);
    }
  }
  if (wrong !== null) throw wrong as Error;
}

/** Both calls together; false while Twilio has not said what one of them cost. */
async function price(
  ctx: Ctx,
  line: PhoneLine,
  call: { id: string; sid: string | null; customer_sid: string | null },
): Promise<boolean> {
  let total = 0;
  let currency: string | null = null;
  for (const sid of [call.sid, call.customer_sid]) {
    if (sid === null) continue;
    const leg = await line.get(sid);
    if (leg.costMicros === null) return false;
    total += leg.costMicros;
    currency = leg.currency ?? currency;
  }
  ctx.db
    .prepare('UPDATE phone_calls SET cost_micros = ?, currency = ? WHERE id = ?')
    .run(total, currency, call.id);
  return true;
}

/** Brings the recording to this Mac, and deletes it at Twilio when the owner chose that. */
async function fetchRecording(
  ctx: Ctx,
  line: PhoneLine,
  workspace: Workspace | undefined,
  call: Open & {
    recording: PhoneCall['recording'];
    recording_sid: string | null;
    event_id: string | null;
    user_id: string | null;
  },
): Promise<boolean> {
  const { twilio } = phoneSettings(ctx);
  const remove = async (sid: string) => {
    if (twilio?.removeAtTwilio !== true) return true;
    await line.deleteRecording(sid);
    ctx.db.prepare("UPDATE phone_calls SET recording = 'removed' WHERE id = ?").run(call.id);
    return true;
  };
  if (call.recording === 'saved' && call.recording_sid !== null) return remove(call.recording_sid);
  if (call.recording !== 'waiting' || call.customer_sid === null) return true;
  if (workspace === undefined) return true;
  const sid = (await line.recordings(call.customer_sid))[0];
  if (sid === undefined) return false;
  const bytes = await line.sound(sid);
  if (bytes === null) return false;
  // The two sides are only counted here; without them the notes are still made.
  const sides = await line
    .sides(sid)
    .then((s) => (s === null ? null : talkSeconds(s)))
    .catch(() => null);
  const { contactName, userId, userName } = getPhoneCall(ctx, call.id);
  const by: Ctx =
    userId === null ? ctx : { ...ctx, actor: { kind: 'user', id: userId, name: userName ?? '' } };
  const note = addCallNote(
    by,
    workspace,
    {
      kind: 'call',
      title: `Call with ${contactName ?? call.number}`,
      contactId: call.contact_id,
      happenedAt: call.started_at,
      sound: { name: 'call.mp3', data: bytes.toString('base64') },
      keepSound: twilio?.keepSound === true,
    },
    call.event_id ?? undefined,
  );
  ctx.db
    .prepare(
      `UPDATE phone_calls SET recording = 'saved', recording_sid = ?, note_id = ?,
         their_seconds = ?, our_seconds = ? WHERE id = ?`,
    )
    .run(sid, note.id, sides?.first ?? null, sides?.second ?? null, call.id);
  return remove(sid);
}

/** Recordings of calls and voicemails that are on this Mac and not written down yet. */
export const soundsToWrite = (ctx: Ctx): string[] =>
  ctx.db
    .prepare(
      `SELECT n.id FROM call_notes n JOIN call_sounds s ON s.note_id = n.id
       WHERE n.transcript IS NULL AND (n.id IN (SELECT note_id FROM phone_calls)
         OR n.id IN (SELECT note_id FROM missed_calls)) ORDER BY n.id`,
    )
    .pluck()
    .all() as string[];
