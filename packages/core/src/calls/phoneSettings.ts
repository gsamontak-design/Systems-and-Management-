import { z } from 'zod';
import { getSmsAccount } from '../channels/smsAccount.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { normalizeEmail } from '../crm/normalize.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { getSettings } from '../settings/settings.js';
import { audit } from '../team/audit.js';
import { DIAL_CODES, dialNumber, numbersIn, type FoundNumber } from './phoneNumbers.js';

/**
 * How the business phones. Calling with someone's own phone, the call-back list and emails about
 * missed calls are free and need no account. The Twilio part stays off until the owner sets it up.
 */
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const between = { from: clock, until: clock };
const ordered = (v: { from: string; until: string }) => v.from < v.until;
const LATER = 'the end has to be later than the start';

export const DEFAULT_NOTICE =
  'Hello. This call is recorded, so that we can remember what was agreed. Please hang up if you do not want that.';
export const DEFAULT_TEXT =
  'Sorry we missed your call. We will call you back as soon as we can. You can also reply here.';

const twilioSchema = z
  .object({
    number: z.string().regex(/^\+[1-9]\d{6,14}$/),
    numberSid: z.string().regex(/^PN[0-9a-fA-F]{32}$/),
    /** Most calls SAM places in a day, for the whole team together. */
    dailyLimit: z.number().int().min(1).max(1000).default(50),
    record: z.boolean().default(false),
    /** Both sides hear this before the recording starts. */
    notice: z
      .string()
      .trim()
      .min(20, 'say that the call is recorded')
      .max(600)
      .default(DEFAULT_NOTICE),
    /** Keep the sound on this Mac after it is written down. */
    keepSound: z.boolean().default(false),
    removeAtTwilio: z.boolean().default(true),
    watchMissed: z.boolean().default(false),
    /** One polite text after a missed call. */
    text: z
      .object({ on: z.boolean(), words: z.string().trim().min(5).max(320), ...between })
      .strict()
      .refine(ordered, LATER)
      .default({ on: false, words: DEFAULT_TEXT, from: '09:00', until: '18:00' }),
  })
  .strict();

const schema = z
  .object({
    /** Where numbers written without a country code are from. */
    country: z
      .string()
      .refine((c) => c in DIAL_CODES, 'choose one from the list')
      .nullable()
      .default(null),
    /** How soon a missed call should be called back, in working time. */
    callBackMinutes: z.number().int().min(5).max(2880).default(60),
    /** When people on a call list may be called, in their own time. */
    hours: z
      .object(between)
      .strict()
      .refine(ordered, LATER)
      .default({ from: '09:00', until: '18:00' }),
    /** Nobody on a list is called again within this many days. */
    restDays: z.number().int().min(0).max(365).default(3),
    /** Words to count in what was said. */
    topics: z.array(z.string().trim().min(2).max(60)).max(30).default([]),
    /** Who emails about missed calls, and the words before the caller's number there. */
    senders: z
      .array(z.object({ address: z.string(), before: z.string().max(200).nullable() }).strict())
      .max(10)
      .default([]),
    twilio: twilioSchema.nullable().default(null),
  })
  .strict();
export type PhoneSettings = z.output<typeof schema>;
export type TwilioPhone = NonNullable<PhoneSettings['twilio']>;

const KEY = 'phone_settings';

/** A small piece of JSON kept with the workspace. */
export function readKept(ctx: Ctx, key: string): unknown {
  const saved = ctx.db
    .prepare('SELECT value FROM workspace_meta WHERE key = ?')
    .pluck()
    .get(key) as string | undefined;
  return saved === undefined ? undefined : JSON.parse(saved);
}
export function keep(ctx: Ctx, key: string, value: unknown): void {
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(key, JSON.stringify(value));
}

export const phoneSettings = (ctx: Ctx): PhoneSettings => schema.parse(readKept(ctx, KEY) ?? {});

/** Changes some of the settings; what is left out stays. */
export function savePhoneSettings(ctx: Ctx, input: unknown): PhoneSettings {
  const now = phoneSettings(ctx);
  const raw = z.record(z.string(), z.unknown()).catch({}).parse(input);
  const twilio =
    raw.twilio === undefined
      ? now.twilio
      : raw.twilio === null
        ? null
        : { ...now.twilio, ...raw.twilio };
  const next = parseInput(schema, { ...now, ...raw, twilio }, 'phone settings');
  if (raw.twilio != null && getSmsAccount(ctx) === null) {
    throw new SamError('CONFLICT', 'Connect your Twilio account in Settings > Connections first');
  }
  const menu = readKept(ctx, 'phone_menu') as { live: { numberSid: string } | null } | undefined;
  if (
    menu?.live != null &&
    (next.twilio?.watchMissed !== true || next.twilio.numberSid !== menu.live.numberSid)
  ) {
    throw new SamError(
      'CONFLICT',
      'Your phone menu is in use, and its messages are fetched with the missed calls. Put the old setting back under Phone menu first.',
    );
  }
  ctx.db.transaction(() => {
    keep(ctx, KEY, next);
    // Calls from before it was switched on are not looked at.
    if (next.twilio?.watchMissed === true && now.twilio?.watchMissed !== true) {
      keep(ctx, 'phone_seen', { since: timestamp(ctx), keys: seenCalls(ctx).keys });
    }
    audit(ctx, {
      action: 'phone_settings.changed',
      summary: `Changed how SAM phones: recording is ${next.twilio?.record === true ? 'on' : 'off'}, texting back after a missed call is ${next.twilio?.text.on === true ? 'on' : 'off'}`,
    });
  })();
  return next;
}

/** The Twilio part, or a plain message that it isn't set up. */
export function needTwilioPhone(ctx: Ctx): TwilioPhone {
  const { twilio } = phoneSettings(ctx);
  if (twilio === null || getSmsAccount(ctx) === null) {
    throw new SamError('CONFLICT', 'Set up calls through Twilio first, under Calls > Set up');
  }
  return twilio;
}

/** Calls and emails already dealt with, and from when on to look. */
export function seenCalls(ctx: Ctx): { since: string; keys: string[] } {
  return (
    (readKept(ctx, 'phone_seen') as { since: string; keys: string[] } | undefined) ?? {
      since: timestamp(ctx),
      keys: [],
    }
  );
}
/** Notes that it was dealt with; false when it was before. */
export function firstTime(ctx: Ctx, key: string): boolean {
  const { since, keys } = seenCalls(ctx);
  if (keys.includes(key)) return false;
  keep(ctx, 'phone_seen', { since, keys: [...keys, key].slice(-2000) });
  return true;
}

/* ---------------------------------------------------------------- emails about missed calls */

/** The numbers in an example email, to point out the caller's. */
export function numbersInExample(ctx: Ctx, text: string): FoundNumber[] {
  return numbersIn(text.slice(0, 20_000), phoneSettings(ctx).country).slice(0, 20);
}

/** Emails from this address are missed calls from now on. */
export function saveMissedSender(
  ctx: Ctx,
  input: { address: string; before?: string | null },
): PhoneSettings {
  const address = normalizeEmail(input.address);
  if (address === null) {
    throw new SamError('VALIDATION', 'Type the email address the notices come from');
  }
  const own = [getSettings(ctx)?.fromEmail, getSettings(ctx)?.replyTo];
  if (own.some((a) => a?.toLowerCase() === address)) {
    throw new SamError(
      'VALIDATION',
      'That is your own address. Type the one the notices come from.',
    );
  }
  const now = phoneSettings(ctx);
  const before = input.before?.trim();
  const senders = [
    ...now.senders.filter((s) => s.address !== address),
    { address, before: before === undefined || before === '' ? null : before },
  ];
  const next = parseInput(schema, { ...now, senders }, 'phone settings');
  keep(ctx, KEY, next);
  return next;
}
export function removeMissedSender(ctx: Ctx, address: string): PhoneSettings {
  const now = phoneSettings(ctx);
  const next = { ...now, senders: now.senders.filter((s) => s.address !== address) };
  keep(ctx, KEY, next);
  return next;
}

/* ---------------------------------------------------------------- the team's own phones */

export function ownPhone(ctx: Ctx, userId: string): string | null {
  return (
    (ctx.db.prepare('SELECT phone FROM phone_people WHERE user_id = ?').pluck().get(userId) as
      string | undefined) ?? null
  );
}

/** The phone that rings first when this person presses Call; empty takes it away. */
export function saveOwnPhone(ctx: Ctx, userId: string, raw: string): string | null {
  if (raw.trim() === '') {
    ctx.db.prepare('DELETE FROM phone_people WHERE user_id = ?').run(userId);
    return null;
  }
  const { country, twilio } = phoneSettings(ctx);
  const phone = dialNumber(raw, country);
  if (phone === null) {
    throw new SamError('VALIDATION', 'Type your own number with its country code, such as +44…');
  }
  if (phone === twilio?.number) {
    throw new SamError('VALIDATION', 'That is the business number itself. Type your own phone’s.');
  }
  ctx.db
    .prepare(
      'INSERT INTO phone_people (user_id, phone) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET phone = excluded.phone',
    )
    .run(userId, phone);
  return phone;
}
