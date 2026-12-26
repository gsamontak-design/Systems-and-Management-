import type {
  LineCall,
  LineNumber,
  LineStatus,
  NumberSetup,
  PhoneLine,
  SmsAccount,
} from '@sam/core';
import { object, readUpTo, string } from './answers.js';
import { explainTwilioError } from './twilio.js';

/**
 * Calls through the business's own Twilio account. SAM only asks and never has to be reached:
 * the instructions for a call go along with it. Twilio charges the business for every call.
 */
const API = 'https://api.twilio.com';
const STUDIO = 'https://studio.twilio.com';
const FLOWS = 'https://webhooks.twilio.com/v1/Accounts';
const MOST_JSON = 2 * 1024 * 1024;
const MOST_SOUND = 45 * 1024 * 1024;
/** The call has ended, or was never going on: there is nothing left to change. */
const NOT_GOING_ON = 21220;

const STATUSES = new Set<string>([
  'queued',
  'ringing',
  'in-progress',
  'completed',
  'busy',
  'failed',
  'no-answer',
  'canceled',
]);

class TwilioProblem extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: number,
  ) {
    super(message);
  }
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Twilio's ids become part of an address, so anything else is refused. */
function id(kind: string, sid: string): string {
  if (!new RegExp(`^${kind}[0-9a-fA-F]{32}$`).test(sid)) {
    throw new Error('Twilio answered with something SAM does not know');
  }
  return sid;
}

function callFrom(raw: unknown): LineCall {
  const c = object(raw);
  const status = string(c.status);
  const started = Date.parse(string(c.start_time) || string(c.date_created));
  const price = string(c.price);
  return {
    sid: id('CA', string(c.sid)),
    // A status SAM doesn't know yet is a call that still goes on.
    status: (STATUSES.has(status) ? status : 'queued') as LineStatus,
    from: string(c.from),
    startedAt: Number.isNaN(started) ? null : new Date(started).toISOString(),
    seconds: Math.max(0, Number.parseInt(string(c.duration), 10) || 0),
    // Twilio writes a cost as a negative amount: "-0.01400".
    costMicros:
      price === '' || !Number.isFinite(Number(price))
        ? null
        : Math.round(Math.abs(Number(price)) * 1_000_000),
    currency: /^[A-Za-z]{3}$/.test(string(c.price_unit))
      ? string(c.price_unit).toUpperCase()
      : null,
  };
}

function numberFrom(raw: unknown): LineNumber[] {
  const n = object(raw);
  if (object(n.capabilities).voice !== true) return [];
  return [
    {
      sid: id('PN', string(n.sid)),
      number: string(n.phone_number),
      name: string(n.friendly_name),
      setup: {
        voiceUrl: string(n.voice_url),
        voiceMethod: string(n.voice_method) || 'POST',
        voiceFallbackUrl: string(n.voice_fallback_url),
        voiceFallbackMethod: string(n.voice_fallback_method) || 'POST',
        voiceApplicationSid: string(n.voice_application_sid),
        trunkSid: string(n.trunk_sid),
      },
    },
  ];
}

export function createTwilioPhone(options: {
  account: SmsAccount;
  fetch?: typeof fetch;
}): PhoneLine {
  const { accountSid, authToken } = options.account;
  const doFetch = options.fetch ?? fetch;
  const base = `${API}/2010-04-01/Accounts/${accountSid}`;
  const auth = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;

  async function ask(
    address: string,
    method: 'GET' | 'POST' | 'DELETE' = 'GET',
    form?: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const res = await doFetch(address, {
      method,
      headers: {
        Authorization: auth,
        Accept: 'application/json',
        ...(form === undefined ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }),
      },
      ...(form === undefined ? {} : { body: new URLSearchParams(form).toString() }),
      signal: AbortSignal.timeout(15_000),
    });
    const bytes = await readUpTo(res, MOST_JSON);
    if (bytes === null) throw new Error('Twilio answered with more than SAM reads at once');
    let body: unknown = null;
    try {
      body = JSON.parse(bytes.toString('utf8'));
    } catch {
      // An empty answer (after deleting something), or a page that says it is out of order.
    }
    if (!res.ok) {
      throw new TwilioProblem(
        res.status === 429
          ? 'Twilio asked us to slow down. Try again in a minute.'
          : explainTwilioError(res.status, body),
        res.status,
        Number(object(body).code),
      );
    }
    return object(body);
  }

  const callAt = (sid: string) => `${base}/Calls/${id('CA', sid)}.json`;
  const change = async (sid: string, form: Record<string, string>) => {
    try {
      await ask(callAt(sid), 'POST', form);
    } catch (error) {
      if (!(error instanceof TwilioProblem && error.code === NOT_GOING_ON)) throw error;
    }
  };
  const recordingUrl = (sid: string) => `${base}/Recordings/${id('RE', sid)}.mp3`;
  const file = (address: string) =>
    doFetch(address, { headers: { Authorization: auth }, signal: AbortSignal.timeout(120_000) });

  return {
    numbers: async () =>
      list((await ask(`${base}/IncomingPhoneNumbers.json?PageSize=100`)).incoming_phone_numbers)
        .flatMap(numberFrom)
        .filter((n) => /^\+[1-9]\d{6,14}$/.test(n.number)),
    call: async (c) =>
      id(
        'CA',
        string(
          (
            await ask(`${base}/Calls.json`, 'POST', {
              To: c.to,
              From: c.from,
              Twiml: c.twiml,
              Timeout: String(c.ringSeconds),
            })
          ).sid,
        ),
      ),
    get: async (sid) => callFrom(await ask(callAt(sid))),
    through: async (sid) =>
      list((await ask(`${base}/Calls.json?ParentCallSid=${id('CA', sid)}&PageSize=50`)).calls).map(
        callFrom,
      ),
    incoming: async (number, since) => {
      // Twilio filters by whole days; the rest is done here.
      const query = new URLSearchParams({
        To: number,
        'StartTime>': since.slice(0, 10),
        PageSize: '200',
      });
      return list((await ask(`${base}/Calls.json?${query.toString()}`)).calls)
        .filter((c) => string(object(c).direction) === 'inbound')
        .map(callFrom)
        .filter((c) => c.startedAt === null || c.startedAt >= since);
    },
    change: (sid, twiml) => change(sid, { Twiml: twiml }),
    end: (sid) => change(sid, { Status: 'completed' }),
    recordings: async (callSid) =>
      list((await ask(`${base}/Calls/${id('CA', callSid)}/Recordings.json`)).recordings)
        .map(object)
        .filter((r) => string(r.status) === 'completed')
        .map((r) => id('RE', string(r.sid))),
    sound: async (sid) => {
      const res = await file(recordingUrl(sid));
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(explainTwilioError(res.status, null));
      const bytes = await readUpTo(res, MOST_SOUND);
      if (bytes === null) throw new Error('This recording is larger than SAM can keep (45 MB)');
      return bytes;
    },
    sides: async (sid) => {
      const res = await file(`${base}/Recordings/${id('RE', sid)}.wav?RequestedChannels=2`);
      return res.ok ? (res.body as AsyncIterable<Uint8Array> | null) : null;
    },
    deleteRecording: async (sid) => {
      try {
        await ask(`${base}/Recordings/${id('RE', sid)}.json`, 'DELETE');
      } catch (error) {
        // Gone already.
        if (!(error instanceof TwilioProblem && error.status === 404)) throw error;
      }
    },
    recordingUrl,
    setNumber: async (sid, setup: NumberSetup) => {
      await ask(`${base}/IncomingPhoneNumbers/${id('PN', sid)}.json`, 'POST', {
        VoiceUrl: setup.voiceUrl,
        VoiceMethod: setup.voiceMethod,
        VoiceFallbackUrl: setup.voiceFallbackUrl,
        VoiceFallbackMethod: setup.voiceFallbackMethod,
        VoiceApplicationSid: setup.voiceApplicationSid,
        TrunkSid: setup.trunkSid,
      });
    },
    saveFlow: async (flowId, name, definition) => {
      const form = {
        FriendlyName: name,
        Status: 'published',
        Definition: JSON.stringify(definition),
        CommitMessage: 'Made in SAM',
      };
      const checked = await ask(`${STUDIO}/v2/Flows/Validate`, 'POST', form);
      if (checked.valid !== true) throw new Error('Twilio did not accept the phone menu');
      const at = flowId === null ? '' : `/${id('FW', flowId)}`;
      return id('FW', string((await ask(`${STUDIO}/v2/Flows${at}`, 'POST', form)).sid));
    },
    flowUrl: (flowId) => `${FLOWS}/${accountSid}/Flows/${id('FW', flowId)}`,
  };
}
