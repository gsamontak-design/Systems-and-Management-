import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { readSecret, saveSecret } from '../security/secretBox.js';
import { safeEqual } from '../security/secrets.js';
import { receiveSms } from './sms.js';
import { takeTeamText } from './teamTexts.js';

/**
 * The business's own text-message account (Twilio). SAM never shares one account between
 * clients: each business pays its provider directly, so Sam pays nothing.
 */
const accountSchema = z
  .object({
    provider: z.literal('twilio'),
    accountSid: z.string().regex(/^AC[0-9a-fA-F]{32}$/, 'starts with AC and has 34 characters'),
    authToken: z.string().regex(/^[0-9a-fA-F]{32}$/, 'is 32 letters and numbers'),
    /** A phone number in +44... form, or a Messaging Service id (MG...). */
    from: z
      .string()
      .regex(/^(\+[1-9]\d{6,14}|MG[0-9a-fA-F]{32})$/, 'must be +country number or MG... id'),
    /** The WhatsApp sender number, if the business uses WhatsApp. */
    whatsappFrom: z
      .string()
      .regex(/^\+[1-9]\d{6,14}$/, 'must be a +country number')
      .optional(),
  })
  .strict();
export type SmsAccount = z.infer<typeof accountSchema>;

const KEY = 'sms_account';

export function saveSmsAccount(ctx: Ctx, input: SmsAccount): SmsAccount {
  const v = parseInput(accountSchema, input, 'text message account');
  saveSecret(ctx, KEY, JSON.stringify(v));
  return v;
}

export function getSmsAccount(ctx: Ctx): SmsAccount | null {
  const saved = readSecret(ctx, KEY);
  return saved === null ? null : accountSchema.parse(JSON.parse(saved));
}

/**
 * Twilio signs each request it sends: base64 HMAC-SHA1 of the full address followed by every
 * form field (sorted by name, name then value), keyed with the account's auth token.
 */
export function twilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string>,
): string {
  const data =
    url +
    Object.keys(params)
      .sort()
      .map((k) => k + (params[k] ?? ''))
      .join('');
  return createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
}

export function verifyTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string>,
  signature: string | null | undefined,
): boolean {
  if (signature === null || signature === undefined || signature === '') return false;
  return safeEqual(twilioSignature(authToken, url, params), signature);
}

/**
 * A text that reached the business's number, as Twilio delivered it (form fields and the
 * signature header). Forged or unsigned requests are refused.
 */
export function receiveTwilioSms(
  ctx: Ctx,
  input: { url: string; body: string; signature: string | null | undefined; at?: Date },
): ReturnType<typeof receiveSms> {
  const account = getSmsAccount(ctx);
  if (account === null) throw new SamError('NOT_FOUND', 'No text message account is set up');
  const params = Object.fromEntries(new URLSearchParams(input.body));
  if (!verifyTwilioSignature(account.authToken, input.url, params, input.signature)) {
    throw new SamError('UNAUTHORIZED', 'The text did not come from Twilio');
  }
  const from = params.From ?? '';
  const sid = params.MessageSid ?? params.SmsSid;
  if (sid === undefined || sid === '') throw new SamError('VALIDATION', 'The text has no id');
  const whatsapp = from.startsWith('whatsapp:');
  const media = Array.from({ length: Math.min(Number(params.NumMedia ?? 0) || 0, 10) }, (_, i) =>
    (params[`MediaUrl${String(i)}`] ?? '').slice(0, 500),
  ).filter((url) => url !== '');
  const text = {
    from: whatsapp ? from.slice('whatsapp:'.length) : from,
    text: params.Body ?? '',
    via: whatsapp ? ('whatsapp' as const) : ('sms' as const),
    key: sid,
  };
  // A team member asking SAM something from their own phone, not a customer.
  if (takeTeamText(ctx, { ...text, ...(input.at === undefined ? {} : { at: input.at }) })) {
    return { action: 'recorded', contactId: null };
  }
  return receiveSms(ctx, {
    ...text,
    ...(media.length === 0 ? {} : { media }),
    ...(input.at === undefined ? {} : { at: input.at }),
  });
}
