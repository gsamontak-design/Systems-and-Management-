import { bookSlot, availableSlots, listBookingPages } from '../service/booking.js';
import { teamLanguage } from '../service/articleVersions.js';
import { wallTime } from '../service/calendar.js';
import { getSettings } from '../settings/settings.js';
import { asksForPerson, saysThanks } from '../channels/chatAnswers.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { isSamError } from '../errors.js';
import { sealedFor } from '../security/sealed.js';
import { spokenClock } from '../util/spokenClock.js';
import {
  aiCall,
  aiCallsToday,
  phoneAi,
  saveAiCall,
  type AiCall,
  type PhoneAi,
} from '../calls/aiCalls.js';
import { callWords, type CallWords } from '../calls/aiCallWords.js';
import { contactByNumber } from '../calls/missedCalls.js';
import { phoneSettings } from '../calls/phoneSettings.js';
import { aiStopped } from './aiSwitch.js';
import { answerInWords } from './answerChats.js';
import { noteUnsure } from './lessons.js';
import type { ChatModel } from './model.js';
import { mayAnswerAlone } from './topics.js';
import { soundsUpset, within } from './visitorTalk.js';

/**
 * What the AI says on the phone. It answers only from published help articles, by the same checks
 * as in the website chat, and has no tools: times are offered and booked by the plain rules here.
 * It never reads anything from a customer's record aloud, because a caller's number can be faked.
 */
export interface CallStep {
  /** What the phone menu does after saying it. "none": the AI takes no calls now. */
  next: 'listen' | 'person' | 'message' | 'end' | 'none';
  say: string;
}
const NONE: CallStep = { next: 'none', say: '' };

/** After this much talk a person takes over. */
const MAX_ANSWERS = 15;
/** Twilio keeps the caller waiting with "one moment"; longer than this nobody waits. */
const THINK_MS = 40_000;
const DAYS_AHEAD = 14;

const wordsOf = (ctx: Ctx): CallWords | null =>
  callWords(teamLanguage(ctx), phoneSettings(ctx).country);

/** Said while the AI still thinks. */
export const waitWords = (ctx: Ctx): string => wordsOf(ctx)?.wait ?? '';

/** Twilio reads it aloud: no markup, and no web addresses, which nobody can follow by ear. */
const aloud = (text: string): string =>
  text
    .split('\n')
    .filter((l) => !/https?:\/\//.test(l))
    .join(' ')
    .replace(/[<>{}&*_#`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** "Tuesday 8 December, 9:30", in the team's language. */
function timeWords(ctx: Ctx, iso: string, w: CallWords): string {
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  return new Intl.DateTimeFormat(w.voice, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: zone,
  }).format(new Date(iso));
}

/** Up to three free times, each on another day or half of the day. */
function freeTimes(ctx: Ctx, ai: PhoneAi): string[] {
  const page = listBookingPages(ctx).find((p) => p.id === ai.pageId && p.active);
  if (page === undefined) return [];
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  const seen = new Set<string>();
  return availableSlots(ctx, page.id, {
    to: new Date(ctx.now().getTime() + DAYS_AHEAD * 86_400_000),
  })
    .map((s) => s.start)
    .filter((start) => {
      const t = wallTime(new Date(start), zone);
      const half = `${String(t.m)}-${String(t.d)} ${t.h < 12 ? 'am' : 'pm'}`;
      if (seen.has(half)) return false;
      seen.add(half);
      return true;
    })
    .slice(0, 3);
}

/** The time they chose, by its key or by saying it. */
function chosen(ctx: Ctx, c: AiCall, said: string, key: string): string | undefined {
  if (key !== '') return c.offered[Number(key) - 1];
  const clock = spokenClock(said);
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  const fits = c.offered.filter((o) => {
    const t = wallTime(new Date(o), zone);
    return clock !== null && t.h === clock.h && t.mi === clock.mi;
  });
  return fits.length === 1 ? fits[0] : undefined;
}

/**
 * Books it when the number belongs to a customer with an email address, where the confirmation
 * goes; anyone else's time is written down for the team.
 */
function take(ctx: Ctx, c: AiCall, ai: PhoneAi, start: string, w: CallWords): CallStep {
  const time = timeWords(ctx, start, w);
  const contact = c.contactId === null ? null : getContact(ctx, c.contactId);
  c.offered = [];
  if (contact?.email != null && ai.pageId !== null) {
    try {
      bookSlot(ctx, {
        page: ai.pageId,
        start,
        name: [contact.firstName, contact.lastName].filter(Boolean).join(' ') || contact.email,
        email: contact.email,
        note: 'Booked by phone with the AI assistant',
        sourceRef: `call:${c.sid}:${start}`,
      });
      c.outcome = 'booked';
      return { next: 'listen', say: `${w.booked(time)} ${w.more}` };
    } catch (error) {
      if (!isSamError(error)) throw error; // Taken a moment ago: the team sorts it out.
    }
  }
  c.wish = time;
  c.outcome = 'message';
  return { next: 'message', say: w.noted(time) };
}

async function decide(
  ctx: Ctx,
  model: ChatModel,
  c: AiCall,
  ai: PhoneAi,
  w: CallWords,
  said: string,
  key: string,
): Promise<CallStep> {
  const team = (): CallStep => {
    c.outcome = 'person';
    return { next: 'person', say: w.person };
  };
  if (key === '0' || asksForPerson(said) || w.wantsPerson.test(said) || soundsUpset(said)) {
    return team();
  }
  if (c.answers >= MAX_ANSWERS) return team();
  const start = chosen(ctx, c, said, key);
  if (start !== undefined) return take(ctx, c, ai, start, w);
  if (said === '') return { next: 'listen', say: w.again };
  if (w.wrongNumber.test(said) || saysThanks(said)) {
    c.outcome ??= 'ended';
    return { next: 'end', say: w.bye };
  }
  if (w.wantsTime.test(said) && !said.includes('?')) {
    c.offered = freeTimes(ctx, ai);
    if (c.offered.length === 0) {
      c.outcome = 'message';
      return { next: 'message', say: w.noTimes };
    }
    const times = c.offered.map((o, i) => w.key(i + 1, timeWords(ctx, o, w)));
    return { next: 'listen', say: [w.times, ...times].join(' ') };
  }
  const language = teamLanguage(ctx);
  const written = await within(THINK_MS, (signal) =>
    answerInWords(
      ctx,
      model,
      {
        question: said,
        who: 'people who phone the business',
        before: c.turns
          .slice(-7, -1)
          .map((t) => ({ from: t.from === 'ai' ? 'us' : 'caller', text: t.text })),
      },
      { native: [], theirs: language },
      signal,
    ),
  );
  const answer = written === null ? '' : aloud(written.answer);
  if (written !== null && answer !== '' && mayAnswerAlone(ctx, written.sources)) {
    if (c.outcome !== 'booked') c.outcome = 'answered';
    return { next: 'listen', say: `${answer} ${w.more}` };
  }
  noteUnsure(ctx, said);
  // A second question it can't answer goes to the team.
  if (c.turns.some((t) => t.from === 'ai' && t.text === w.unknown)) return team();
  c.outcome = 'message';
  return { next: 'listen', say: w.unknown };
}

/** The next step of a call, from what the caller said or pressed; the first one greets. */
export async function phoneTurn(
  ctx: Ctx,
  model: ChatModel | null,
  call: { sid: string; number: string | null; said: string; key: string },
): Promise<CallStep> {
  const ai = phoneAi(ctx);
  const w = wordsOf(ctx);
  const known = aiCall(ctx, call.sid);
  const contactId =
    known?.contactId ?? (call.number === null ? null : contactByNumber(ctx, call.number));
  const c: AiCall = known ?? {
    sid: call.sid,
    contactId,
    number: call.number,
    startedAt: timestamp(ctx),
    turns: [],
    answers: 0,
    offered: [],
    wish: null,
    outcome: null,
    noteId: null,
    endedAt: null,
  };
  if (
    ai === null ||
    w === null ||
    model === null ||
    c.endedAt !== null ||
    aiStopped(ctx) !== null ||
    sealedFor(ctx, 'ai', { contactId }) ||
    aiCallsToday(ctx) >= ai.money
  ) {
    return NONE;
  }
  let step: CallStep;
  if (known === null) {
    step = { next: 'listen', say: w.hello(getSettings(ctx)?.businessName ?? 'this business') };
  } else {
    const said = call.said.trim().slice(0, 1000);
    c.turns.push({ from: 'caller', text: said === '' ? `(pressed ${call.key})` : said });
    try {
      step = await decide(ctx, model, c, ai, w, said, call.key.trim().slice(0, 1));
    } catch (error) {
      if (!isSamError(error)) throw error;
      // Too slow or not running.
      c.outcome = 'message';
      step = { next: 'message', say: w.message };
    }
  }
  step = { ...step, say: aloud(step.say) };
  c.turns.push({ from: 'ai', text: step.say });
  c.answers++;
  saveAiCall(ctx, c);
  return step;
}
