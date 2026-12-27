import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { getSettings } from '../settings/settings.js';
import { readMeta, writeMeta } from '../util/meta.js';
import { getSmsAccount } from './smsAccount.js';

/**
 * Texting people in the US: phone companies block texts from a normal number that is not
 * registered. SAM explains it, writes what Twilio asks for, and looks up how far it is.
 * The form itself is filled in at Twilio: it asks for tax details SAM should not hold.
 */
const factsSchema = z
  .object({
    legalName: z.string().trim().min(1).max(200),
    website: z.url({ protocol: /^https$/ }).max(500),
    what: z.enum(['reminders', 'answers', 'offers', 'mixed']),
    /** Where people agree to get texts, in the business's words. */
    agree: z.string().trim().min(40, 'say it in a full sentence').max(1000),
  })
  .strict();
export type UsTextFacts = z.infer<typeof factsSchema>;
const KEY = 'us_texts';

export const usTextFacts = (ctx: Ctx) => readMeta(ctx, KEY) as UsTextFacts | null;
export function saveUsTextFacts(ctx: Ctx, input: unknown): UsTextFacts {
  const v = parseInput(factsSchema, input, 'registration details');
  writeMeta(ctx, KEY, v);
  return v;
}

const WORDS: Record<UsTextFacts['what'], { about: string; samples: string[] }> = {
  reminders: {
    about: 'appointment reminders and changes to appointments that customers booked',
    samples: [
      'Hi Ann, this is {name}. A reminder of your appointment on Tuesday at 10:00. Reply C to cancel or STOP to opt out.',
      'Hi Ann, {name} here. We are on the way and will be with you in about 20 minutes. Reply STOP to opt out.',
    ],
  },
  answers: {
    about: 'answers to questions that customers ask us by text or phone',
    samples: [
      'Hi Ann, this is {name}. Yes, we can do Friday at 14:00. Shall I book it? Reply STOP to opt out.',
      'Hi Ann, {name} here. Your order is ready to collect until 18:00 today. Reply STOP to opt out.',
    ],
  },
  offers: {
    about: 'offers and news to customers who asked for them',
    samples: [
      '{name}: 20% off all cuts this week. Book at {site}. Reply STOP to opt out.',
      '{name}: our autumn dates are open. See {site}. Reply STOP to opt out.',
    ],
  },
  mixed: {
    about: 'appointment reminders, answers to customers, and offers to those who asked for them',
    samples: [
      'Hi Ann, this is {name}. A reminder of your appointment on Tuesday at 10:00. Reply STOP to opt out.',
      '{name}: 20% off all cuts this week. Book at {site}. Reply STOP to opt out.',
    ],
  },
};

/** The answers for Twilio's form, ready to copy. */
export function usTextAnswers(ctx: Ctx): { label: string; text: string }[] {
  const f = usTextFacts(ctx);
  if (f === null) return [];
  const name = getSettings(ctx)?.businessName ?? f.legalName;
  const w = WORDS[f.what];
  const fill = (s: string) => s.replaceAll('{name}', name).replaceAll('{site}', f.website);
  return [
    { label: 'Legal business name', text: f.legalName },
    { label: 'Website', text: f.website },
    {
      label: 'Campaign description',
      text: `${name} sends text messages: ${w.about}. People can stop them at any time.`,
    },
    ...w.samples.map((s, i) => ({ label: `Sample message ${String(i + 1)}`, text: fill(s) })),
    { label: 'How people agree', text: f.agree },
    {
      label: 'Opt-in message',
      text: `${name}: you will get texts from us. Message and data rates may apply. Reply HELP for help or STOP to opt out.`,
    },
  ];
}

export interface UsTextState {
  state: 'ready' | 'waiting' | 'missing' | 'unknown' | 'not-needed';
  says: string;
}

const servicesSchema = z.object({ services: z.array(z.object({ sid: z.string() })) });
const a2pSchema = z.object({
  compliance: z.array(z.object({ campaign_status: z.string() }).loose()),
});
const tollFreeSchema = z.object({ verifications: z.array(z.object({ status: z.string() })) });

/** Asks Twilio how the registration stands. */
export async function usTextState(ctx: Ctx, fetchImpl: typeof fetch = fetch): Promise<UsTextState> {
  const state = await askTwilio(ctx, fetchImpl);
  writeMeta(ctx, STATE, state);
  return state;
}
const STATE = 'us_text_state';

async function askTwilio(ctx: Ctx, fetchImpl: typeof fetch): Promise<UsTextState> {
  const account = getSmsAccount(ctx);
  if (account === null) return { state: 'unknown', says: 'Connect Twilio first.' };
  const auth = Buffer.from(`${account.accountSid}:${account.authToken}`).toString('base64');
  const ask = async (url: string): Promise<unknown> => {
    const res = await fetchImpl(url, {
      headers: { Authorization: `Basic ${auth}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new SamError('CONFLICT', `Twilio answered ${String(res.status)}`);
    return res.json();
  };
  const base = 'https://messaging.twilio.com/v1';
  const judge = (all: string[], good: string[], bad: string[]): UsTextState => {
    if (all.some((s) => good.includes(s))) return { state: 'ready', says: 'Registered. You can text people in the US.' }; // prettier-ignore
    if (all.length === 0) return { state: 'missing', says: 'Not registered yet. Texts to US numbers will be blocked.' }; // prettier-ignore
    return all.every((s) => bad.includes(s))
      ? { state: 'missing', says: 'Refused. Twilio’s page says why; correct it and send it again.' }
      : { state: 'waiting', says: 'Sent in, and waiting for approval. This can take some weeks.' };
  };
  if (/^\+1(800|833|844|855|866|877|888)/.test(account.from)) {
    const t = parseInput(tollFreeSchema, await ask(`${base}/Tollfree/Verifications?PageSize=50`), 'answer from Twilio'); // prettier-ignore
    return judge(t.verifications.map((v) => v.status), ['TWILIO_APPROVED'], ['TWILIO_REJECTED']); // prettier-ignore
  }
  if (account.from.startsWith('+') && !account.from.startsWith('+1')) {
    return { state: 'not-needed', says: 'Your number is not a US number. To text people in the US, get a US number at Twilio first.' }; // prettier-ignore
  }
  const services = account.from.startsWith('MG')
    ? [account.from]
    : parseInput(servicesSchema, await ask(`${base}/Services?PageSize=50`), 'answer from Twilio')
        .services.map((s) => s.sid); // prettier-ignore
  const found: string[] = [];
  // shortcut: up to 10 messaging services are looked at; a small business has one or two.
  for (const sid of services.slice(0, 10)) {
    const a = parseInput(a2pSchema, await ask(`${base}/Services/${sid}/Compliance/Usa2p`), 'answer from Twilio'); // prettier-ignore
    found.push(...a.compliance.map((c) => c.campaign_status));
  }
  return judge(found, ['VERIFIED'], ['FAILED']);
}

/** The last answer about the registration, and how many people it matters for. */
export function usContacts(ctx: Ctx): { people: number; last: UsTextState | null } {
  return {
    // Canada shares +1 with the US, so its numbers are counted too.
    people: ctx.db
      .prepare("SELECT count(*) FROM contacts WHERE phone LIKE '+1%'")
      .pluck()
      .get() as number,
    last: readMeta(ctx, STATE) as UsTextState | null,
  };
}
