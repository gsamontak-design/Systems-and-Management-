import { z } from 'zod';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { wallTime } from '../service/calendar.js';
import { getSettings } from '../settings/settings.js';
import { readBirthDate } from '../util/birthDate.js';

/**
 * Texts about things with an age limit (wine, vapes) only go to people who said they are old
 * enough. What they said is kept with the time and their words. A date of birth is used to
 * work out their age and then dropped, unless the business chose to keep it.
 */
export interface AgeCheck {
  contactId: string;
  minAge: number;
  status: 'asked' | 'confirmed' | 'refused';
  askedAt: string | null;
  answeredAt: string | null;
  words: string | null;
  how: 'text' | 'team' | null;
  recordedBy: string | null;
  birthDate: string | null;
}

const KEEP = 'age_keep_birth_date';
/** After this, "yes" is an answer to something else. */
const ANSWER_DAYS = 7;

export const minAgeSchema = z.number().int().min(13).max(99);

export const keepsBirthDates = (ctx: Ctx): boolean =>
  ctx.db.prepare('SELECT 1 FROM workspace_meta WHERE key = ?').get(KEEP) !== undefined;

/** Whether dates of birth are kept. Turning it off removes the ones there are. */
export function keepBirthDates(ctx: Ctx, on: boolean): boolean {
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(KEEP);
    if (on) ctx.db.prepare("INSERT INTO workspace_meta (key, value) VALUES (?, '1')").run(KEEP);
    else ctx.db.prepare('UPDATE age_checks SET birth_date = NULL').run();
  })();
  return on;
}

export function getAgeCheck(ctx: Ctx, contactId: string): AgeCheck | null {
  return (
    (ctx.db
      .prepare(
        `SELECT contact_id AS contactId, min_age AS minAge, status, asked_at AS askedAt,
           answered_at AS answeredAt, words, how, recorded_by AS recordedBy,
           birth_date AS birthDate FROM age_checks WHERE contact_id = ?`,
      )
      .get(contactId) as AgeCheck | undefined) ?? null
  );
}

/** Today where the business is. (documents.ts has this too, but importing it here is a loop.) */
function todayHere(ctx: Ctx): string {
  const w = wallTime(ctx.now(), getSettings(ctx)?.timezone ?? 'UTC');
  return `${String(w.y)}-${String(w.m).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`;
}

/** Someone's age in whole years on a day (both as YYYY-MM-DD). */
export function ageOn(birthDate: string, day: string): number {
  return (
    Number(day.slice(0, 4)) -
    Number(birthDate.slice(0, 4)) -
    (day.slice(5) < birthDate.slice(5) ? 1 : 0)
  );
}

/** Whether they confirmed being at least this old. */
export function isOldEnough(ctx: Ctx, contactId: string, minAge: number): boolean {
  const c = getAgeCheck(ctx, contactId);
  if (c === null) return false;
  if (c.birthDate !== null) return ageOn(c.birthDate, todayHere(ctx)) >= minAge;
  return c.status === 'confirmed' && c.minAge >= minAge;
}

/** What people are asked. Plain "yes" is enough of an answer. */
export const ageQuestion = (minAge: number, businessName: string): string =>
  `${businessName === '' ? 'Hello' : businessName}: some of our offers are only for people aged ${String(minAge)} or over. ` +
  `Are you ${String(minAge)} or over? Reply YES or NO, or send your date of birth.`;

/** Notes that they were asked. An earlier answer for the same age or more stays. */
export function noteAgeAsked(ctx: Ctx, contactId: string, minAge: number): void {
  if (isOldEnough(ctx, contactId, minAge)) return;
  ctx.db
    .prepare(
      `INSERT INTO age_checks (contact_id, min_age, status, asked_at) VALUES (?, ?, 'asked', ?)
       ON CONFLICT(contact_id) DO UPDATE SET min_age = excluded.min_age, status = 'asked',
         asked_at = excluded.asked_at, answered_at = NULL, words = NULL, how = NULL,
         recorded_by = NULL, birth_date = NULL`,
    )
    .run(contactId, parseInput(minAgeSchema, minAge, 'age'), timestamp(ctx));
}

function save(
  ctx: Ctx,
  contactId: string,
  a: {
    minAge: number;
    ok: boolean;
    words: string;
    how: 'text' | 'team';
    birthDate: string | null;
  },
): void {
  const at = timestamp(ctx);
  const status = a.ok ? 'confirmed' : 'refused';
  const by = a.how === 'team' ? (ctx.actor?.name ?? null) : null;
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO age_checks (contact_id, min_age, status, answered_at, words, how, recorded_by, birth_date)
         VALUES (@contactId, @minAge, @status, @at, @words, @how, @by, @birthDate)
         ON CONFLICT(contact_id) DO UPDATE SET min_age = @minAge, status = @status,
           answered_at = @at, words = @words, how = @how, recorded_by = @by, birth_date = @birthDate`,
      )
      .run({
        contactId,
        minAge: a.minAge,
        status,
        at,
        words: a.words,
        how: a.how,
        by,
        birthDate: keepsBirthDates(ctx) ? a.birthDate : null,
      });
    recordEvent(ctx, {
      type: `age.${status}`,
      contactId,
      source: 'system',
      properties: { minAge: a.minAge, how: a.how },
    });
  })();
}

/**
 * An answer to the age question: yes, no or a date of birth. Null when they weren't asked, or
 * said something else (a person reads that in the team inbox).
 */
export function answerAge(
  ctx: Ctx,
  contactId: string,
  text: string,
): 'confirmed' | 'refused' | null {
  const c = getAgeCheck(ctx, contactId);
  if (c?.status !== 'asked' || c.askedAt === null) return null;
  if (ctx.now().getTime() - new Date(c.askedAt).getTime() > ANSWER_DAYS * 86_400_000) return null;
  const { minAge } = c;
  const word = text
    .toLowerCase()
    .replace(/[^\p{L}\d ]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const said = /^(?:yes|yep|yeah|y|i am|yes i am)(?: (?:over )?(\d{1,2}))?$/.exec(word);
  const today = todayHere(ctx);
  if (said !== null) {
    // "Yes 17" is not a yes to 18.
    const ok = said[1] === undefined || Number(said[1]) >= minAge;
    save(ctx, contactId, {
      minAge,
      ok,
      words: text.trim().slice(0, 200),
      how: 'text',
      birthDate: null,
    });
    return ok ? 'confirmed' : 'refused';
  }
  if (/^(?:no|nope|n|not yet|i am not|no i am not)$/.test(word)) {
    save(ctx, contactId, {
      minAge,
      ok: false,
      words: text.trim().slice(0, 200),
      how: 'text',
      birthDate: null,
    });
    return 'refused';
  }
  // 03/04/2008 is two dates: only old enough if they are by both.
  const dates = readBirthDate(text, today);
  const [first] = dates;
  if (first === undefined) return null;
  const ok = dates.every((d) => ageOn(d, today) >= minAge);
  save(ctx, contactId, {
    minAge,
    ok,
    words: 'Sent their date of birth',
    how: 'text',
    birthDate: dates.length === 1 ? first : null,
  });
  return ok ? 'confirmed' : 'refused';
}

const recordSchema = z
  .object({
    minAge: minAgeSchema,
    confirmed: z.boolean(),
    /** What they said or showed, such as "Showed a driving licence at the till". */
    words: z.string().trim().min(3, 'say what they said or showed').max(500),
  })
  .strict();

/** Someone on the team saw or heard proof of their age. */
export function recordAge(
  ctx: Ctx,
  contactId: string,
  input: z.input<typeof recordSchema>,
): AgeCheck | null {
  const v = parseInput(recordSchema, input, 'age check');
  getContact(ctx, contactId);
  save(ctx, contactId, {
    minAge: v.minAge,
    ok: v.confirmed,
    words: v.words,
    how: 'team',
    birthDate: null,
  });
  return getAgeCheck(ctx, contactId);
}

/** Forgets what was said about someone's age. */
export function removeAgeCheck(ctx: Ctx, contactId: string): void {
  ctx.db.prepare('DELETE FROM age_checks WHERE contact_id = ?').run(contactId);
}
