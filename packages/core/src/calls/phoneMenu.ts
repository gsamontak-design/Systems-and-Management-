import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Workspace } from '../config/workspace.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { wallTime } from '../service/calendar.js';
import { getSettings, type Settings } from '../settings/settings.js';
import { audit } from '../team/audit.js';
import { oldRelay, getRelayConnection } from '../relay/relay.js';
import { relayCan } from '../relay/relayCan.js';
import { teamLanguage } from '../service/articleVersions.js';
import { getBookingPage, listBookingPages } from '../service/booking.js';
import { listArticles } from '../service/knowledge.js';
import { languageName } from '../util/languages.js';
import {
  aiCall,
  aiCallAddress,
  aiCallDetails,
  ANSWER_COSTS,
  finishAiCall,
  needsTheTeam,
  type PhoneAi,
} from './aiCalls.js';
import { CALL_LANGUAGES, callWords } from './aiCallWords.js';
import { addMessage, addMissed, calledBack } from './missedCalls.js';
import type { LineCall, LineNumber, NumberSetup, PhoneLine } from './phoneLine.js';
import { dialNumber, refusedNumber } from './phoneNumbers.js';
import {
  firstTime,
  keep,
  needTwilioPhone,
  phoneSettings,
  savePhoneSettings,
  readKept,
  seenCalls,
} from './phoneSettings.js';

/**
 * A phone menu for the business number: a greeting, opening hours, "press 1 for sales", who to
 * ring, and a message to leave. It runs in the business's own Twilio account, so it also answers
 * when this computer is off. It plays fixed words, unless the owner
 * also lets the AI on this computer talk with callers (aiCalls.ts).
 */
const phones = z.array(z.string().trim().min(5).max(40)).max(5);
const ring = z.object({ phones, together: z.boolean() }).strict();
const schema = z
  .object({
    greeting: z.string().trim().min(5).max(800),
    /** Outside the business's hours this is said instead, and nobody's phone rings. */
    useHours: z.boolean(),
    closed: z.string().trim().min(5).max(800),
    options: z
      .array(
        z
          .object({
            key: z.string().regex(/^[0-9]$/),
            label: z.string().trim().min(1).max(60),
            ring,
          })
          .strict(),
      )
      .max(9)
      .refine((l) => new Set(l.map((o) => o.key)).size === l.length, 'a key is there twice'),
    /** Whose phone rings without a choice, or when nothing is pressed. */
    otherwise: ring,
    /** What people are asked to say when nobody answers. */
    ask: z.string().trim().min(10).max(600),
    /** The AI that talks with callers; left out while it is off. */
    ai: z
      .object({
        when: z.enum(['first', 'nobody']),
        pageId: z.string().min(1).nullable(),
        money: z.number().min(0.5).max(500),
      })
      .strict()
      .optional(),
  })
  .strict();
export type PhoneMenu = z.output<typeof schema>;

export const DEFAULT_MENU: PhoneMenu = {
  greeting: 'Hello, and thank you for calling.',
  useHours: true,
  closed: 'Hello. We are closed at the moment.',
  options: [],
  otherwise: { phones: [], together: false },
  ask: 'Please say your name, why you are calling, and the best day and time to call you back. Press the hash key when you are done.',
};

interface Kept {
  menu: PhoneMenu;
  live: {
    flowId: string;
    numberSid: string;
    at: string;
    /** Until when the clock changes and closed days in it are right. */
    until: string;
    before: NumberSetup;
    fingerprint: string;
  } | null;
}
const KEY = 'phone_menu';
const kept = (ctx: Ctx): Kept =>
  (readKept(ctx, KEY) as Kept | undefined) ?? { menu: DEFAULT_MENU, live: null };

export interface MenuState {
  menu: PhoneMenu;
  live: { at: string; until: string; changed: boolean } | null;
}
export function phoneMenu(ctx: Ctx): MenuState {
  const { menu, live } = kept(ctx);
  return {
    menu,
    live:
      live === null
        ? null
        : { at: live.at, until: live.until, changed: live.fingerprint !== fingerprint(ctx, menu) },
  };
}

const allPhones = (m: PhoneMenu) =>
  [m.otherwise, ...m.options.map((o) => o.ring)].flatMap((r) => r.phones);

export function savePhoneMenu(ctx: Ctx, input: unknown): MenuState {
  const v = parseInput(schema, input, 'phone menu');
  const { country, twilio } = phoneSettings(ctx);
  for (const p of allPhones(v)) {
    const refused = refusedNumber(p, country);
    if (refused !== null) throw new SamError('VALIDATION', `${p}: ${refused}`);
    if (dialNumber(p, country) === twilio?.number) {
      throw new SamError('VALIDATION', 'The menu can’t ring the business number itself');
    }
  }
  if (v.useHours && getSettings(ctx)?.businessHours === undefined) {
    throw new SamError(
      'CONFLICT',
      'Set your business hours first, in Settings, or switch them off here',
    );
  }
  if (v.ai !== undefined) checkAi(ctx, v.ai);
  keep(ctx, KEY, { ...kept(ctx), menu: v });
  return phoneMenu(ctx);
}

/** What the AI needs before it can talk with callers, said before anything goes live. */
function checkAi(ctx: Ctx, ai: PhoneAi): void {
  const refuse = (why: string) => new SamError('CONFLICT', why);
  if (callWords(teamLanguage(ctx), null) === null) {
    const names = CALL_LANGUAGES.map(languageName).join(', ');
    throw refuse(`The AI can take calls in ${names}. Your articles are in another language.`);
  }
  if (getRelayConnection(ctx) === null) {
    throw refuse('The AI needs your online relay, so that Twilio can reach it. Connect it first.');
  }
  if (!relayCan(ctx, 'calls')) throw oldRelay('calls for the AI');
  if (listArticles(ctx, { status: 'published' }).length === 0) {
    throw refuse('The AI answers only from your help articles. Publish one first.');
  }
  if (ai.pageId !== null) getBookingPage(ctx, ai.pageId);
}

/* ------------------------------------------------------------------ the flow at Twilio */

const DAY = 86_400;
const AHEAD_DAYS = 400;

/** The zone's distance from UTC in seconds, and when it changes within the time ahead. */
function offsets(from: Date, zone: string): { until: number; offset: number }[] {
  const at = (ms: number) => {
    const w = wallTime(new Date(ms), zone);
    return (Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi) - Math.floor(ms / 60_000) * 60_000) / 1000;
  };
  const start = Math.floor(from.getTime() / 3_600_000) * 3_600_000;
  const out: { until: number; offset: number }[] = [];
  let offset = at(start);
  // Clocks change on the hour, or on the half in a few places.
  for (let ms = start; ms < start + AHEAD_DAYS * DAY * 1000; ms += 1_800_000) {
    const next = at(ms);
    if (next !== offset) {
      out.push({ until: ms / 1000, offset });
      offset = next;
    }
  }
  return [...out, { until: Infinity, offset }];
}

const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/**
 * Twilio's own little language, giving "open" or "closed" at the moment of a call. It only counts
 * seconds since 1970, so no time zone of Twilio's plays a part.
 */
export function openNow(settings: Settings, from: Date): string {
  const hours = settings.businessHours;
  if (hours === undefined) return 'open';
  const zones = offsets(from, settings.timezone ?? 'UTC');
  const shift = zones
    .map((z, i) =>
      zones.length === 1
        ? `{% assign s = ${String(z.offset)} %}`
        : i === zones.length - 1
          ? `{% else %}{% assign s = ${String(z.offset)} %}{% endif %}`
          : `{% ${i === 0 ? 'if' : 'elsif'} t < ${String(z.until)} %}{% assign s = ${String(z.offset)} %}`,
    )
    .join('');
  const today = Math.floor(from.getTime() / 1000 / DAY) - 1;
  const closed = (settings.closedDays ?? [])
    .map((d) => Date.parse(`${d.date}T00:00:00Z`) / 1000 / DAY)
    .filter((d) => d >= today && d <= today + AHEAD_DAYS);
  const either = (name: string, list: number[]) =>
    list.map((n) => `${name} == ${String(n)}`).join(' or ');
  return [
    "{% assign t = 'now' | date: '%s' | plus: 0 %}",
    shift,
    `{% assign l = t | plus: s %}{% assign d = l | divided_by: ${String(DAY)} %}`,
    `{% assign w = d | plus: 4 | modulo: 7 %}`,
    `{% assign m = l | modulo: ${String(DAY)} | divided_by: 60 %}`,
    "{% assign o = 'closed' %}",
    `{% if ${either('w', hours.days)} %}{% if m >= ${String(minutes(hours.start))} and m < ${String(minutes(hours.end))} %}{% assign o = 'open' %}{% endif %}{% endif %}`,
    closed.length === 0
      ? ''
      : `{% if ${either('d', closed)} %}{% assign o = 'closed' %}{% endif %}`,
    '{{ o }}',
  ].join('');
}

interface State {
  name: string;
  type: string;
  transitions: { event: string; next?: string; conditions?: unknown[] }[];
  properties: Record<string, unknown>;
}

/** Words said aloud there may not start anything of Twilio's own language. */
const spoken = (words: string) => words.replace(/[{}%]/g, ' ').replace(/\s+/g, ' ').trim();

/** The whole menu as Twilio's flow. */
export function menuFlow(ctx: Ctx, menu: PhoneMenu): { states: State[] } & Record<string, unknown> {
  const { country } = phoneSettings(ctx);
  const settings = getSettings(ctx);
  const states: State[] = [];
  const language = teamLanguage(ctx);
  const voice = language === 'en' ? null : (callWords(language, country)?.voice ?? null);
  const address = menu.ai === undefined ? null : aiCallAddress(ctx);
  /** Where a caller goes that nobody's phone rang for, or nobody answered. */
  const nobody = address !== null && menu.ai?.when === 'nobody' ? 'ai_ask' : 'take_message';
  let row = 0;
  const add = (
    name: string,
    type: string,
    transitions: State['transitions'],
    properties: object,
  ) => {
    states.push({
      name,
      type,
      transitions,
      properties: {
        offset: { x: 0, y: 200 * row++ },
        // Words in another language need its voice; English is Twilio's own choice.
        ...('say' in properties && voice !== null ? { language: voice } : {}),
        ...properties,
      },
    });
    return name;
  };
  const split = (name: string, input: string, matches: [string, string | null][], other: string) =>
    add(
      name,
      'split-based-on',
      [
        { event: 'noMatch', next: other },
        ...matches.map(([value, next]) => ({
          event: 'match',
          ...(next === null ? {} : { next }),
          conditions: [
            { friendly_name: `If ${value}`, arguments: [input], type: 'equal_to', value },
          ],
        })),
      ],
      { input },
    );

  /** Rings a group of phones; returns where to start. Nobody answered: the message. */
  const ringing = (name: string, group: PhoneMenu['otherwise']): string => {
    const numbers = group.phones.flatMap((p) => dialNumber(p, country) ?? []);
    if (numbers.length === 0) return nobody;
    const steps = group.together ? [numbers.join(',')] : numbers;
    steps.forEach((to, i) => {
      const me = `${name}_${String(i + 1)}`;
      const next = i + 1 < steps.length ? `${name}_${String(i + 2)}` : nobody;
      add(
        me,
        'connect-call-to',
        [{ event: 'callCompleted', next: `${me}_answered` }, { event: 'hangup' }],
        {
          noun: to.includes(',') ? 'number-multi' : 'number',
          to,
          caller_id: '{{contact.channel.address}}',
          record: false,
          timeout: 20,
        },
      );
      // Somebody answered, and the call has ended: that is the end of it.
      split(`${me}_answered`, `{{widgets.${me}.DialCallStatus}}`, [['completed', null]], next);
    });
    return `${name}_1`;
  };

  const start = menu.useHours ? 'opening_hours' : 'greeting';
  add(
    'Trigger',
    'trigger',
    [
      { event: 'incomingMessage' },
      { event: 'incomingCall', next: start },
      { event: 'incomingConversationMessage' },
      { event: 'incomingRequest' },
      { event: 'incomingParent' },
    ],
    {},
  );
  if (menu.useHours && settings !== null) {
    const open = openNow(settings, ctx.now());
    split('opening_hours', open, [['open', 'greeting']], 'closed');
    add(
      'closed',
      'say-play',
      [{ event: 'audioComplete', next: address === null ? 'take_message' : 'ai_ask' }],
      {
        say: spoken(menu.closed),
        loop: 1,
      },
    );
  }
  const rings = ringing('ring', menu.otherwise);
  const other = address !== null && menu.ai?.when === 'first' ? 'ai_ask' : rings;
  if (menu.options.length === 0) {
    add('greeting', 'say-play', [{ event: 'audioComplete', next: other }], {
      say: spoken(menu.greeting),
      loop: 1,
    });
  } else {
    const choices = menu.options.map((o) => `For ${o.label}, press ${o.key}.`).join(' ');
    add(
      'greeting',
      'gather-input-on-call',
      [
        { event: 'keypress', next: 'choice' },
        { event: 'speech', next: other },
        { event: 'timeout', next: other },
      ],
      {
        say: spoken(`${menu.greeting} ${choices}`),
        number_of_digits: 1,
        timeout: 6,
        stop_gather: true,
        loop: 1,
      },
    );
    split(
      'choice',
      '{{widgets.greeting.Digits}}',
      menu.options.map((o) => [o.key, ringing(`option_${o.key}`, o.ring)]),
      other,
    );
  }
  if (address !== null) {
    // Somebody's phone rang already, or does now, but never while the business is closed.
    const person = menu.ai?.when === 'nobody' || rings === 'take_message' ? 'take_message' : rings;
    aiStates(address, callWords(language, country)?.voice ?? 'en-US', {
      add,
      split,
      person:
        person !== 'take_message' && menu.useHours && settings !== null
          ? split(
              'ai_person_hours',
              openNow(settings, ctx.now()),
              [['open', person]],
              'take_message',
            )
          : person,
    });
  }
  add('take_message', 'say-play', [{ event: 'audioComplete', next: 'message' }], {
    say: spoken(menu.ask),
    loop: 1,
  });
  add(
    'message',
    'record-voicemail',
    [{ event: 'recordingComplete' }, { event: 'noAudio' }, { event: 'hangup' }],
    {
      play_beep: 'true',
      timeout: 5,
      max_length: 180,
      finish_on_key: '#',
      transcribe: false,
      trim: 'trim-silence',
    },
  );
  return {
    description: 'Made by SAM. Change it in SAM, under Phone.',
    states,
    initial_state: 'Trigger',
    flags: { allow_concurrent_calls: true },
  };
}

/**
 * The part where the AI talks. Twilio listens and speaks; each time it asks SAM what to say. When
 * SAM does not answer within Twilio's ten seconds, the caller goes on as if there were no AI.
 */
function aiStates(
  address: string,
  voice: string,
  {
    add,
    split,
    person,
  }: {
    add: (name: string, type: string, t: State['transitions'], p: object) => string;
    split: (n: string, input: string, m: [string, string | null][], other: string) => string;
    person: string;
  },
): void {
  const say = '{{widgets.ai_ask.parsed.say}}';
  const speak = (name: string, next: string | null) =>
    add(name, 'say-play', [{ event: 'audioComplete', ...(next === null ? {} : { next }) }], {
      say,
      language: voice,
      loop: 1,
    });
  add(
    'ai_ask',
    'make-http-request',
    [
      { event: 'success', next: 'ai_next' },
      { event: 'failed', next: person },
    ],
    {
      method: 'POST',
      url: address,
      content_type: 'application/x-www-form-urlencoded;charset=utf-8',
      parameters: [
        { key: 'call', value: '{{trigger.call.CallSid}}' },
        { key: 'from', value: '{{trigger.call.From}}' },
        { key: 'said', value: '{{widgets.ai_listen.SpeechResult}}' },
        { key: 'key', value: '{{widgets.ai_listen.Digits}}' },
      ],
    },
  );
  split(
    'ai_next',
    '{{widgets.ai_ask.parsed.next}}',
    [
      ['listen', 'ai_listen'],
      ['wait', 'ai_wait'],
      ['person', 'ai_person'],
      ['message', 'ai_message'],
      ['end', 'ai_end'],
    ],
    person,
  );
  add(
    'ai_listen',
    'gather-input-on-call',
    [
      { event: 'keypress', next: 'ai_ask' },
      { event: 'speech', next: 'ai_ask' },
      { event: 'timeout', next: 'take_message' },
    ],
    {
      say,
      language: voice,
      gather_language: voice,
      speech_timeout: 'auto',
      number_of_digits: 1,
      timeout: 6,
      stop_gather: true,
      loop: 1,
    },
  );
  speak('ai_wait', 'ai_ask');
  speak('ai_person', person);
  speak('ai_message', 'take_message');
  speak('ai_end', null);
}

/** Changes when the menu, the hours or the closed days do, so SAM can say it is out of date. */
function fingerprint(ctx: Ctx, menu: PhoneMenu): string {
  const s = getSettings(ctx);
  const hours = menu.useHours ? [s?.businessHours, s?.closedDays, s?.timezone] : [];
  return createHash('sha256')
    .update(
      JSON.stringify([
        menu,
        hours,
        phoneSettings(ctx).country,
        ...(menu.ai === undefined ? [] : [aiCallAddress(ctx)]),
        ...(teamLanguage(ctx) === 'en' ? [] : [teamLanguage(ctx)]),
      ]),
    )
    .digest('hex');
}

/* ------------------------------------------------------------------ putting it live */

export interface MenuPreview {
  number: string;
  /** Where calls to the number go now, in plain words. */
  now: string;
  /** What callers will hear and whose phone rings, step by step. */
  steps: string[];
  /** Says that this is what was seen, when putting it live. */
  seen: string;
}

function aiSteps(ctx: Ctx, ai: PhoneAi): string[] {
  const page = listBookingPages(ctx).find((p) => p.id === ai.pageId);
  const team = teamLanguage(ctx);
  const hello = callWords(team, null)?.hello(getSettings(ctx)?.businessName ?? 'this business');
  return [
    `${ai.when === 'first' ? 'Before phones ring' : 'When nobody answers'}, and while you are closed, the AI takes the call. It says: “${hello ?? ''}”`,
    'It answers only from your published help articles. Asking for a person, an angry caller, or a second question it can’t answer goes to your team.',
    page === undefined
      ? 'For a booking it takes a message.'
      : `For a booking it offers free times of “${page.title}”. It books for customers whose number and email you have, and writes the time down for others.`,
    `After about $${String(ai.money)} in a day, by SAM’s count of ${String(ANSWER_COSTS * 100)} cents an answer, calls go on without the AI. Your Twilio bill is what counts.`,
    'Twilio hears what callers say and turns it into text. The AI that answers stays on this computer, so it only works while SAM is open here. When it does not answer, the menu goes on without it.',
  ];
}

const group = (r: PhoneMenu['otherwise']) =>
  r.phones.length === 0
    ? 'nobody’s phone rings, and they can leave a message'
    : r.phones.length === 1
      ? `${r.phones[0] ?? ''} rings`
      : `${r.phones.join(', ')} ring ${r.together ? 'all at once' : 'one after another'}`;

const setupWords = (s: NumberSetup, flow: string | null): string =>
  flow !== null && s.voiceUrl === flow
    ? 'the phone menu SAM made before'
    : s.trunkSid !== ''
      ? 'a phone system connected to Twilio (a trunk)'
      : s.voiceApplicationSid !== ''
        ? 'an app in your Twilio account'
        : s.voiceUrl === ''
          ? 'nowhere yet'
          : s.voiceUrl;

async function theNumber(ctx: Ctx, line: PhoneLine): Promise<LineNumber> {
  const { numberSid } = needTwilioPhone(ctx);
  const found = (await line.numbers()).find((n) => n.sid === numberSid);
  if (found === undefined) {
    throw new SamError('CONFLICT', 'This number is no longer in your Twilio account');
  }
  return found;
}

const seenOf = (ctx: Ctx, n: LineNumber) =>
  createHash('sha256')
    .update(JSON.stringify([fingerprint(ctx, kept(ctx).menu), n.sid, n.setup]))
    .digest('hex');

export async function previewPhoneMenu(ctx: Ctx, line: PhoneLine): Promise<MenuPreview> {
  const { menu, live } = kept(ctx);
  const number = await theNumber(ctx, line);
  return {
    number: number.number,
    now: setupWords(number.setup, live === null ? null : line.flowUrl(live.flowId)),
    steps: [
      ...(menu.useHours
        ? [
            `Outside your business hours and on closed days they hear: “${menu.closed}” Then they can leave a message.`,
          ]
        : []),
      `They hear: “${menu.greeting}”`,
      ...menu.options.map((o) => `Press ${o.key} for ${o.label}: ${group(o.ring)}.`),
      `${menu.options.length === 0 ? 'Then' : 'Nothing pressed'}: ${group(menu.otherwise)}.`,
      ...(allPhones(menu).length === 0
        ? []
        : [
            'Each phone rings for 20 seconds. A phone whose own voicemail picks up counts as answered.',
          ]),
      ...(menu.ai === undefined ? [] : aiSteps(ctx, menu.ai)),
      `When nobody answers they hear: “${menu.ask}” Then their message is recorded, for up to 3 minutes.`,
      'SAM lists missed calls to this number and fetches the messages, about once a minute while it is open.',
    ],
    seen: seenOf(ctx, number),
  };
}

/** Makes the menu at Twilio and sends the number's calls to it, after the owner saw what changes. */
export async function publishPhoneMenu(
  ctx: Ctx,
  line: PhoneLine,
  seen: string,
): Promise<MenuState> {
  const { menu, live } = kept(ctx);
  const number = await theNumber(ctx, line);
  if (seenOf(ctx, number) !== seen) {
    throw new SamError(
      'CONFLICT',
      'Something changed since you looked. Look at the preview again.',
    );
  }
  const flowId = await line.saveFlow(live?.flowId ?? null, 'SAM phone menu', menuFlow(ctx, menu));
  const url = line.flowUrl(flowId);
  const mine = live !== null && number.setup.voiceUrl === url;
  // Messages people leave in the menu come with the missed calls.
  if (!needTwilioPhone(ctx).watchMissed) {
    savePhoneSettings(ctx, { twilio: { watchMissed: true } });
  }
  // Kept before the number changes, so the old setting is never lost.
  keep(ctx, KEY, {
    menu,
    live: {
      flowId,
      numberSid: number.sid,
      at: timestamp(ctx),
      until: new Date(ctx.now().getTime() + (AHEAD_DAYS - 1) * DAY * 1000).toISOString(),
      before: mine ? live.before : number.setup,
      fingerprint: fingerprint(ctx, menu),
    },
  } satisfies Kept);
  try {
    await line.setNumber(number.sid, {
      ...number.setup,
      voiceUrl: url,
      voiceMethod: 'POST',
      voiceApplicationSid: '',
      trunkSid: '',
    });
  } catch (error) {
    // The answer may be lost although Twilio did it: the old setting is only let go when sure.
    const now = await line.numbers().catch(() => null);
    const same = now?.find((n) => n.sid === number.sid)?.setup.voiceUrl === number.setup.voiceUrl;
    if (same) keep(ctx, KEY, { menu, live: mine ? live : null });
    throw error;
  }
  audit(ctx, {
    action: 'phone_menu.published',
    summary: `Sent calls to ${number.number} to the phone menu made in SAM`,
  });
  return phoneMenu(ctx);
}

/** Puts back where the number's calls went before. */
export async function restorePhoneNumber(ctx: Ctx, line: PhoneLine): Promise<MenuState> {
  const { menu, live } = kept(ctx);
  if (live === null) throw new SamError('CONFLICT', 'The phone menu is not in use');
  const number = (await line.numbers()).find((n) => n.sid === live.numberSid);
  // Somebody changed it at Twilio since, or gave the number up: that stays as it is.
  if (number?.setup.voiceUrl === line.flowUrl(live.flowId)) {
    await line.setNumber(live.numberSid, live.before);
  }
  keep(ctx, KEY, { menu, live: null });
  audit(ctx, {
    action: 'phone_menu.taken_off',
    summary: 'Put back where calls went before the phone menu',
  });
  return phoneMenu(ctx);
}

/* ------------------------------------------------------------------ calls that came in */

const DONE = new Set<LineCall['status']>(['completed', 'busy', 'failed', 'no-answer', 'canceled']);

/** Looks for calls to the business number that nobody answered, and the messages people left. */
export async function checkIncoming(
  ctx: Ctx,
  line: PhoneLine,
  workspace: Workspace | undefined,
): Promise<void> {
  const { number, watchMissed } = needTwilioPhone(ctx);
  if (!watchMissed) return;
  const { since } = seenCalls(ctx);
  // Calls that began before the last look may only have ended now.
  const from = new Date(
    Math.max(Date.parse(since), ctx.now().getTime() - 2 * DAY * 1000),
  ).toISOString();
  const calls = (await line.incoming(number, from)).filter(
    (c) => DONE.has(c.status) && !seenCalls(ctx).keys.includes(c.sid),
  );
  for (const call of calls.reverse()) {
    const answered = (await line.through(call.sid)).some(
      (c) => c.status === 'completed' && c.seconds > 0,
    );
    const at = new Date(call.startedAt ?? ctx.now().toISOString());
    const caller = dialNumber(call.from, null);
    const ai = aiCall(ctx, call.sid);
    if (answered) {
      if (ai !== null) finishAiCall(ctx, workspace, ai);
      firstTime(ctx, call.sid);
      calledBack(
        ctx,
        { number: caller },
        new Date(Math.min(at.getTime() + 1, ctx.now().getTime())).toISOString(),
      );
      continue;
    }
    // Everything about the call is fetched first, so that a failure is tried again as a whole.
    const recording = (await line.recordings(call.sid))[0];
    const sound = recording === undefined ? null : await line.sound(recording);
    if (recording !== undefined && sound === null) continue; // Not ready yet.
    if (ai !== null) {
      finishAiCall(ctx, workspace, ai);
      if (recording === undefined && !needsTheTeam(ai)) {
        firstTime(ctx, call.sid);
        continue;
      }
    }
    const details = [
      ...(sound === null ? [] : ['They left a message.']),
      ...(ai === null ? [] : [aiCallDetails(ai) ?? '']),
    ]
      .filter((l) => l !== '')
      .join('\n');
    const missed = ctx.db.transaction(() =>
      firstTime(ctx, call.sid)
        ? addMissed(ctx, {
            source: 'twilio',
            number: caller,
            at,
            ...(details === '' ? {} : { details }),
          })
        : null,
    )();
    if (missed === null || sound === null || recording === undefined) continue;
    const saved = addMessage(ctx, workspace, missed, { name: 'voicemail.mp3', bytes: sound });
    if (saved && needTwilioPhone(ctx).removeAtTwilio) await line.deleteRecording(recording);
  }
}
