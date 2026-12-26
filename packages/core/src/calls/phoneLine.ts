/**
 * The business's own phone line at Twilio, as far as SAM uses it. The real one is in
 * channels/src/twilioPhone.ts; tests give a pretend one.
 */
export type LineStatus =
  'queued' | 'ringing' | 'in-progress' | 'completed' | 'busy' | 'failed' | 'no-answer' | 'canceled';

export interface LineCall {
  sid: string;
  status: LineStatus;
  from: string;
  startedAt: string | null;
  seconds: number;
  /** Millionths of the currency; null while Twilio has not worked it out. */
  costMicros: number | null;
  currency: string | null;
}

/** Where calls to a number go now: what SAM puts back later. */
export interface NumberSetup {
  voiceUrl: string;
  voiceMethod: string;
  voiceFallbackUrl: string;
  voiceFallbackMethod: string;
  voiceApplicationSid: string;
  trunkSid: string;
}
export interface LineNumber {
  sid: string;
  number: string;
  name: string;
  setup: NumberSetup;
}

export interface PhoneLine {
  /** The account's numbers that can be called. */
  numbers: () => Promise<LineNumber[]>;
  call: (c: { to: string; from: string; twiml: string; ringSeconds: number }) => Promise<string>;
  get: (sid: string) => Promise<LineCall>;
  /** The calls a call was put through to. */
  through: (sid: string) => Promise<LineCall[]>;
  /** Calls to the number since then, the newest first. */
  incoming: (number: string, since: string) => Promise<LineCall[]>;
  /** Gives a call that is going on something else to do. */
  change: (sid: string, twiml: string) => Promise<void>;
  end: (sid: string) => Promise<void>;
  recordings: (callSid: string) => Promise<string[]>;
  /** The sound as a small file; null while it is not ready. */
  sound: (recordingSid: string) => Promise<Buffer | null>;
  /** The two sides apart, as an uncompressed file read bit by bit. */
  sides: (recordingSid: string) => Promise<AsyncIterable<Uint8Array> | null>;
  deleteRecording: (recordingSid: string) => Promise<void>;
  /** The address a recording is played from during a call. */
  recordingUrl: (recordingSid: string) => string;
  setNumber: (sid: string, setup: NumberSetup) => Promise<void>;
  /** Makes a phone menu, or changes the one with this id; what is wrong with it is an error. */
  saveFlow: (id: string | null, name: string, definition: unknown) => Promise<string>;
  /** The address calls go to for a menu. */
  flowUrl: (id: string) => string;
}

const escape = (text: string) =>
  text.replace(
    /[<>&'"]/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c] ?? '',
  );

/** Instructions for a call. Every word in them is escaped, so no text can add its own. */
export const twiml = (...parts: string[]): string => `<Response>${parts.join('')}</Response>`;
export const say = (words: string): string =>
  `<Say>${escape(words.replace(/\p{Cc}+/gu, ' ').trim())}</Say>`;
export const play = (url: string): string => `<Play>${escape(url)}</Play>`;
export const dial = (number: string, callerId: string): string =>
  `<Dial callerId="${escape(callerId)}" answerOnBridge="true"><Number>${escape(number)}</Number></Dial>`;
/** A room for two: it closes, and hangs up, as soon as either of them leaves. */
export const room = (name: string): string =>
  `<Dial><Conference beep="false" startConferenceOnEnter="true" endConferenceOnExit="true" maxParticipants="2">${escape(name)}</Conference></Dial>`;
export const RECORD = '<Start><Recording channels="dual" track="both" trim="do-not-trim"/></Start>';
export const HANG_UP = '<Hangup/>';
