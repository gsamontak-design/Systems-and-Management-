import { z } from 'zod';
import { suppressionReason, getSubscription, isErasedAddress } from '../channels/consent.js';
import { sendSms, type SmsTransport } from '../channels/sms.js';
import type { Workspace } from '../config/workspace.js';
import { createTask, setTaskDone, updateTask } from '../crm/activities.js';
import { createContact, getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { normalizeEmail } from '../crm/normalize.js';
import { notFound, parseInput } from '../crm/validation.js';
import { isSamError, SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { availableSlots, listBookingPages } from '../service/booking.js';
import { wallTime, zonedTime } from '../service/calendar.js';
import { addWorkingMinutes, closedDates } from '../service/hours.js';
import { getSettings } from '../settings/settings.js';
import { spokenClock } from '../util/spokenClock.js';
import { spokenDate } from '../util/spokenDate.js';
import { addCallNote, MAX_SOUND_BYTES } from './callNotes.js';
import { callChoice } from './callChoices.js';
import { dialNumber, numbersIn, refusedNumber } from './phoneNumbers.js';
import { firstTime, phoneSettings } from './phoneSettings.js';
import { propose } from './suggestions.js';

/**
 * No missed call is forgotten: each becomes a line in the call-back list and a task with the time
 * it is due by, until somebody calls back. They come from a person who types one in, from the
 * emails a phone company sends, or from the business's own Twilio number.
 */
export type MissedSource = 'typed' | 'email' | 'twilio';

export interface MissedCall {
  id: string;
  contactId: string | null;
  name: string | null;
  number: string | null;
  source: MissedSource;
  /** How often they tried since the first missed call. */
  times: number;
  cameAt: string;
  lastAt: string;
  dueAt: string;
  taskId: string | null;
  noteId: string | null;
  /** What they said on the voicemail, once it is written down. */
  message: string | null;
  remark: string | null;
  calledBackAt: string | null;
  textedAt: string | null;
  doNotCall: boolean;
}

// A call logged by hand and a task ticked off count too, not only the buttons of this list.
const BACK = `coalesce(m.called_back_at, CASE WHEN t.status = 'done' THEN t.completed_at END,
  (SELECT min(e.occurred_at) FROM events e WHERE e.contact_id = m.contact_id
     AND e.type = 'call.logged' AND e.occurred_at > m.last_at
     AND e.id IS NOT (SELECT event_id FROM call_notes WHERE id = m.note_id)
     AND json_extract(e.properties, '$.outcome') IN ('connected', 'left voicemail')))`;
const SELECT = `SELECT m.id, m.contact_id AS contactId,
    coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''),
      c.email) AS name,
    m.number, m.source, m.times, m.came_at AS cameAt, m.last_at AS lastAt, m.due_at AS dueAt,
    m.task_id AS taskId, m.note_id AS noteId, n.transcript AS message, m.remark,
    ${BACK} AS calledBackAt, m.texted_at AS textedAt,
    coalesce(h.do_not_call, 0) AS doNotCall
  FROM missed_calls m LEFT JOIN contacts c ON c.id = m.contact_id
    LEFT JOIN tasks t ON t.id = m.task_id LEFT JOIN call_notes n ON n.id = m.note_id
    LEFT JOIN call_choices h ON h.contact_id = m.contact_id`;

const fromRow = (r: Omit<MissedCall, 'doNotCall'> & { doNotCall: number }): MissedCall => ({
  ...r,
  doNotCall: r.doNotCall === 1,
});
type Row = Parameters<typeof fromRow>[0];

export function getMissedCall(ctx: Ctx, id: string): MissedCall {
  const row = ctx.db.prepare(`${SELECT} WHERE m.id = ?`).get(id) as Row | undefined;
  if (row === undefined) throw notFound('Missed call', id);
  return fromRow(row);
}

/** Who still waits to be called back, the longest wait first. */
export const missedCalls = (ctx: Ctx): MissedCall[] =>
  (
    ctx.db
      .prepare(`SELECT * FROM (${SELECT}) WHERE calledBackAt IS NULL ORDER BY cameAt, id LIMIT 500`)
      .all() as Row[]
  ).map(fromRow);

export interface MissedFigures {
  days: number;
  missed: number;
  calledBack: number;
  /** From the missed call to the call back, on average; null while nobody was called back. */
  averageMinutes: number | null;
}
export function missedFigures(ctx: Ctx, days = 30): MissedFigures {
  const from = new Date(ctx.now().getTime() - days * 86_400_000).toISOString();
  const row = ctx.db
    .prepare(
      `SELECT count(*) AS missed, count(calledBackAt) AS calledBack,
         avg((julianday(calledBackAt) - julianday(cameAt)) * 1440) AS average
       FROM (${SELECT}) WHERE cameAt >= ?`,
    )
    .get(from) as { missed: number; calledBack: number; average: number | null };
  return {
    days,
    missed: row.missed,
    calledBack: row.calledBack,
    averageMinutes: row.average === null ? null : Math.max(0, Math.round(row.average)),
  };
}

/** The contact with this number, however it was written down; the newest one when several share it. */
export function contactByNumber(ctx: Ctx, number: string): string | null {
  const { country } = phoneSettings(ctx);
  const rows = ctx.db
    .prepare(
      `SELECT id, phone FROM contacts WHERE phone LIKE ? AND archived_at IS NULL
       ORDER BY updated_at DESC, id DESC`,
    )
    .all(`%${number.slice(-7)}`) as { id: string; phone: string }[];
  return rows.find((r) => dialNumber(r.phone, country) === number)?.id ?? null;
}

const nameOf = (ctx: Ctx, contactId: string | null): string | null => {
  if (contactId === null) return null;
  const c = getContact(ctx, contactId);
  return [c.firstName, c.lastName].filter((x) => x !== null).join(' ') || c.email;
};

export interface MissedInput {
  source: MissedSource;
  number: string | null;
  at: Date;
  contactId?: string | null;
  firstName?: string;
  remark?: string | null;
  details?: string;
}

/** Puts a missed call in the list, or counts it with the one that waits from the same number. */
export function addMissed(ctx: Ctx, input: MissedInput): MissedCall | null {
  const { callBackMinutes } = phoneSettings(ctx);
  const settings = getSettings(ctx);
  // A clock elsewhere can be wrong; nothing was missed in the future.
  const at = new Date(Math.min(input.at.getTime(), ctx.now().getTime()));
  const { number } = input;
  return ctx.db.transaction(() => {
    if (
      number !== null &&
      ctx.db.prepare('SELECT 1 FROM phone_people WHERE phone = ?').get(number) !== undefined
    ) {
      return null; // A colleague.
    }
    const waiting = missedCalls(ctx).find((m) => number !== null && m.number === number);
    if (waiting !== undefined) {
      ctx.db
        .prepare(
          `UPDATE missed_calls SET times = times + 1, last_at = max(last_at, @at),
             came_at = min(came_at, @at), remark = coalesce(remark, @remark) WHERE id = @id`,
        )
        .run({ id: waiting.id, at: at.toISOString(), remark: input.remark ?? null });
      return getMissedCall(ctx, waiting.id);
    }
    const erased = number !== null && isErasedAddress(ctx, 'sms', number);
    const contactId =
      input.contactId ??
      (number === null
        ? null
        : (contactByNumber(ctx, number) ??
          // Someone who had their details erased is called back, but not saved again.
          (erased
            ? null
            : createContact(
                ctx,
                {
                  phone: number,
                  source: 'missed call',
                  ...(input.firstName === undefined ? {} : { firstName: input.firstName }),
                },
                { arrival: true },
              ).id)));
    const due = addWorkingMinutes(
      at,
      callBackMinutes,
      settings?.businessHours,
      settings?.timezone ?? 'UTC',
      closedDates(settings),
    ).toISOString();
    const blocked = contactId !== null && callChoice(ctx, contactId).doNotCall;
    const who = nameOf(ctx, contactId) ?? number;
    const task = createTask(ctx, {
      title: who === null ? 'Look at a missed call' : `Call back ${who}`,
      details: [
        who === null ? 'The number was not shown.' : `They called on ${number ?? who}.`,
        ...(blocked ? ['They asked not to be called before; they called you themselves now.'] : []),
        ...(input.remark == null ? [] : [input.remark]),
        ...(input.details === undefined ? [] : [input.details]),
      ].join('\n'),
      dueAt: due,
      remindAt: due,
      ...(contactId === null
        ? {}
        : { contactId, ownerId: getContact(ctx, contactId).ownerId ?? undefined }),
    });
    const id = ctx.newId();
    ctx.db
      .prepare(
        `INSERT INTO missed_calls (id, contact_id, number, source, came_at, last_at, due_at, task_id, remark)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        contactId,
        number,
        input.source,
        at.toISOString(),
        at.toISOString(),
        due,
        task.id,
        input.remark ?? null,
      );
    if (contactId !== null) {
      recordEvent(ctx, {
        type: 'call.missed',
        contactId,
        source: 'system',
        occurredAt: at.toISOString(),
        properties: { number, from: input.source },
      });
    }
    return getMissedCall(ctx, id);
  })();
}

const typed = z
  .object({
    phone: z.string().trim().max(60).optional(),
    contactId: z.string().min(1).optional(),
    name: z.string().trim().max(100).optional(),
    /** When it was; now if left out. */
    at: z.iso.datetime({ offset: true }).optional(),
    note: z.string().trim().max(2000).optional(),
  })
  .strict();

/** A missed call somebody saw on their own phone and typed in. */
export function addMissedCall(ctx: Ctx, input: unknown): MissedCall {
  const v = parseInput(typed, input, 'missed call');
  const raw =
    v.phone ?? (v.contactId === undefined ? undefined : getContact(ctx, v.contactId).phone);
  if (raw == null || raw === '') throw new SamError('VALIDATION', 'Type the number that called');
  const { country } = phoneSettings(ctx);
  const number = dialNumber(raw, country);
  if (number === null) {
    throw new SamError('VALIDATION', refusedNumber(raw, country) ?? 'Type the number that called');
  }
  const at = v.at === undefined ? ctx.now() : new Date(v.at);
  if (at.getTime() > ctx.now().getTime() + 60_000) {
    throw new SamError('VALIDATION', 'Choose a time that has passed');
  }
  const made = addMissed(ctx, {
    source: 'typed',
    number,
    at,
    contactId: v.contactId ?? null,
    ...(v.name === undefined || v.name === '' ? {} : { firstName: v.name }),
    ...(v.note === undefined || v.note === '' ? {} : { details: v.note }),
  });
  if (made === null) throw new SamError('CONFLICT', 'That is the phone of someone on your team');
  return made;
}

/** Ticks a missed call off, with its task. */
function close(ctx: Ctx, m: MissedCall, at: string): void {
  ctx.db.prepare('UPDATE missed_calls SET called_back_at = ? WHERE id = ?').run(at, m.id);
  if (m.taskId === null) return;
  try {
    setTaskDone(ctx, m.taskId, true);
  } catch (error) {
    // A task that waits for its own steps stays open; the call was made all the same.
    if (!isSamError(error)) throw error;
  }
}

/** Somebody spoke to them, or left a message: they no longer wait. */
export function calledBack(
  ctx: Ctx,
  who: { contactId?: string | null; number?: string | null },
  at = timestamp(ctx),
): void {
  // Not missedCalls(): the call is on the timeline by now, so there they no longer wait.
  const open = ctx.db.prepare(`${SELECT} WHERE m.called_back_at IS NULL`).all() as Row[];
  for (const m of open.map(fromRow)) {
    const same =
      (who.contactId != null && m.contactId === who.contactId) ||
      (who.number != null && m.number === who.number);
    if (same && m.lastAt <= at) close(ctx, m, at);
  }
}

export function markCalledBack(ctx: Ctx, id: string): MissedCall {
  const m = getMissedCall(ctx, id);
  if (m.calledBackAt === null) close(ctx, m, timestamp(ctx));
  return getMissedCall(ctx, id);
}

/* ------------------------------------------------------------------ emails about missed calls */

export interface NoticeMail {
  id: string;
  from: string;
  subject: string;
  text: string;
  at: Date;
  /** The mailbox's provider vouches for the sender. */
  checked: boolean;
  /** A recording that came with it. */
  sound: { name: string; bytes: Buffer } | null;
}

/** Whether emails from this address are about missed calls, as the owner said. */
export function isMissedNotice(ctx: Ctx, from: string): boolean {
  const address = normalizeEmail(from);
  return address !== null && phoneSettings(ctx).senders.some((s) => s.address === address);
}

/** The caller's number in such an email: where the owner pointed, or the only one there. */
export function callerIn(ctx: Ctx, from: string, words: string): string | null {
  const { senders, country } = phoneSettings(ctx);
  const before = senders.find((s) => s.address === normalizeEmail(from))?.before ?? null;
  const found = numbersIn(words, country);
  const pointed = before === null ? undefined : found.find((f) => f.before.endsWith(before));
  return (pointed ?? (found.length === 1 ? found[0] : undefined))?.number ?? null;
}

/** Makes a missed call of an email from the phone company or voicemail service. */
export function takeMissedNotice(
  ctx: Ctx,
  workspace: Workspace | undefined,
  mail: NoticeMail,
): MissedCall | null {
  const words = `${mail.subject}\n${mail.text}`.slice(0, 20_000);
  const m = ctx.db.transaction(() =>
    firstTime(ctx, `mail:${mail.id}`)
      ? addMissed(ctx, {
          source: 'email',
          number: callerIn(ctx, mail.from, words),
          // The date is the sender's word: one still to come would keep the call waiting for good.
          at: mail.at.getTime() > ctx.now().getTime() ? ctx.now() : mail.at,
          remark: mail.checked
            ? null
            : 'SAM could not check that the email about it really came from your phone company.',
          details: `From the email “${mail.subject.trim().slice(0, 200)}”.`,
        })
      : null,
  )();
  if (m === null) return null;
  if (mail.sound !== null) addMessage(ctx, workspace, m, mail.sound);
  return getMissedCall(ctx, m.id);
}

/** Keeps the message a caller left with their missed call, to be written down on this Mac. */
export function addMessage(
  ctx: Ctx,
  workspace: Workspace | undefined,
  m: MissedCall,
  sound: { name: string; bytes: Buffer },
): boolean {
  if (workspace === undefined || sound.bytes.length === 0 || sound.bytes.length > MAX_SOUND_BYTES) {
    return false;
  }
  const event =
    m.contactId === null
      ? undefined
      : (ctx.db
          .prepare(
            "SELECT id FROM events WHERE contact_id = ? AND type = 'call.missed' ORDER BY occurred_at DESC, id DESC LIMIT 1",
          )
          .pluck()
          .get(m.contactId) as string | undefined);
  const note = addCallNote(
    ctx,
    workspace,
    {
      kind: 'call',
      title: `Voicemail from ${m.name ?? m.number ?? 'an unknown number'}`,
      ...(m.contactId === null ? {} : { contactId: m.contactId }),
      happenedAt: m.lastAt,
      sound: { name: sound.name, data: sound.bytes.toString('base64') },
      keepSound: phoneSettings(ctx).twilio?.keepSound === true,
    },
    event,
  );
  ctx.db
    .prepare('UPDATE missed_calls SET note_id = ?, message_read = 0 WHERE id = ?')
    .run(note.id, m.id);
  return true;
}

/** Puts what a caller said in the task to call them back, once it is written down. */
export function messagesToTasks(ctx: Ctx): MissedCall[] {
  const fresh = (
    ctx.db.prepare(`${SELECT} WHERE m.message_read = 0 AND n.transcript IS NOT NULL`).all() as Row[]
  ).map(fromRow);
  for (const m of fresh) {
    const words = (m.message ?? '').trim();
    ctx.db.prepare('UPDATE missed_calls SET message_read = 1 WHERE id = ?').run(m.id);
    if (m.taskId === null || words === '') continue;
    const details = ctx.db
      .prepare('SELECT details FROM tasks WHERE id = ?')
      .pluck()
      .get(m.taskId) as string | null;
    updateTask(ctx, m.taskId, {
      details: `${details ?? ''}\nTheir message: “${words.slice(0, 3000)}”`.trim(),
    });
    proposeTime(ctx, m, words);
  }
  return fresh;
}

/**
 * When they named a day and a time that is free on one of the booking pages, the booking is
 * proposed for a person to approve. Nothing is booked by itself.
 */
function proposeTime(ctx: Ctx, m: MissedCall, words: string): void {
  if (m.contactId === null || m.noteId === null) return;
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  const called = wallTime(new Date(m.lastAt), zone);
  const day = spokenDate(
    words,
    new Date(Date.UTC(called.y, called.m - 1, called.d)).toISOString().slice(0, 10),
  );
  const clock = spokenClock(words);
  if (day === null || clock === null || getContact(ctx, m.contactId).email === null) return;
  const [y = 0, mo = 0, d = 0] = day.split('-').map(Number);
  const start = zonedTime({ y, m: mo, d, ...clock }, zone);
  const page = listBookingPages(ctx).find(
    (p) =>
      p.active &&
      availableSlots(ctx, p.id, {
        from: start,
        to: new Date(start.getTime() + p.durationMinutes * 60_000),
      }).some((s) => s.start === start.toISOString()),
  );
  if (page === undefined) return;
  propose(ctx, {
    tool: 'call_booking',
    args: { note: m.noteId, page: page.id, start: start.toISOString() },
    origin: 'call',
    noteId: m.noteId,
    contactId: m.contactId,
    sentence: words,
  });
}

/* ------------------------------------------------------------------ one text back */

const DAY = 86_400_000;

/**
 * One polite text to people whose call was missed, when the owner switched that on: only just
 * after the call, within the chosen hours, once a day for a number, never after a no.
 */
export async function textBack(ctx: Ctx, sms: SmsTransport): Promise<number> {
  const { text, watchMissed } = phoneSettings(ctx).twilio ?? {};
  if (text?.on !== true || watchMissed !== true) return 0;
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  const wall = wallTime(ctx.now(), zone);
  const clock = `${String(wall.h).padStart(2, '0')}:${String(wall.mi).padStart(2, '0')}`;
  if (clock < text.from || clock >= text.until) return 0;
  const now = ctx.now().getTime();
  let sent = 0;
  for (const m of missedCalls(ctx)) {
    if (m.source !== 'twilio' || m.number === null || m.contactId === null || m.textedAt !== null) {
      continue;
    }
    if (now - Date.parse(m.lastAt) > 3_600_000) continue;
    const today = ctx.db
      .prepare('SELECT 1 FROM missed_calls WHERE number = ? AND texted_at > ?')
      .get(m.number, new Date(now - DAY).toISOString());
    const contact = getContact(ctx, m.contactId);
    if (
      today !== undefined ||
      // The text goes to the number that called, so the contact must have it.
      dialNumber(contact.phone ?? '', phoneSettings(ctx).country) !== m.number ||
      refusedNumber(m.number, null) !== null ||
      suppressionReason(ctx, 'sms', m.number) !== null ||
      suppressionReason(ctx, 'sms', contact.phone ?? '') !== null ||
      getSubscription(ctx, m.contactId, 'sms')?.status === 'unsubscribed' ||
      callChoice(ctx, m.contactId).doNotCall
    ) {
      continue;
    }
    // Written first: a text that fails (a landline, say) is not tried again.
    ctx.db
      .prepare('UPDATE missed_calls SET texted_at = ? WHERE id = ?')
      .run(ctx.now().toISOString(), m.id);
    try {
      const done = await sendSms(ctx, sms, {
        contactId: m.contactId,
        text: text.words,
        kind: 'transactional',
        idempotencyKey: `missed-call:${m.id}`,
      });
      if (done.status === 'sent') sent++;
    } catch (error) {
      if (!isSamError(error)) throw error;
      ctx.db
        .prepare('UPDATE missed_calls SET remark = coalesce(remark, ?) WHERE id = ?')
        .run('The text back could not be sent.', m.id);
    }
  }
  return sent;
}
