import { readFileSync } from 'node:fs';
import hoodiecrow from 'hoodiecrow-imap';
import { describe, expect, it } from 'vitest';
import {
  getCallNote,
  missedCalls,
  saveMissedSender,
  savePhoneSettings,
  type NumberSetup,
  type SmsAccount,
} from '@sam/core';
import { checkMailbox } from '../src/imap.js';
import { explainTwilioError } from '../src/twilio.js';
import { createTwilioPhone } from '../src/twilioPhone.js';
import { shop } from '../../core/test/batch3Calls.helpers.js';

const account: SmsAccount = {
  provider: 'twilio',
  accountSid: `AC${'a'.repeat(32)}`,
  authToken: 'f'.repeat(32),
  from: '+447700900000',
};
const sid = (kind: string, n: number) => kind + n.toString(16).padStart(32, '0');
const BASE = `https://api.twilio.com/2010-04-01/Accounts/${account.accountSid}`;

/** Answers in turn; the last one again and again. */
function twilio(...answers: { status?: number; body?: unknown }[]) {
  const asked: { url: string; method: string; form: Record<string, string> }[] = [];
  const fn = ((url: string, init: RequestInit) => {
    asked.push({
      url,
      method: init.method ?? 'GET',
      form: Object.fromEntries(new URLSearchParams((init.body as string | undefined) ?? '')),
    });
    const a = (answers.length > 1 ? answers.shift() : answers[0]) ?? {};
    const status = a.status ?? 200;
    const body = a.body ?? {};
    return Promise.resolve(
      new Response(
        status === 204
          ? null
          : typeof body === 'string' || body instanceof Uint8Array
            ? (body as string)
            : JSON.stringify(body),
        { status },
      ),
    );
  }) as unknown as typeof fetch;
  return { line: createTwilioPhone({ account, fetch: fn }), asked };
}

describe('calls through Twilio', () => {
  it('places a call with its instructions inside, and reads how it went', async () => {
    const t = twilio(
      { body: { sid: sid('CA', 1) } },
      {
        body: {
          sid: sid('CA', 1),
          status: 'completed',
          from: '+44',
          start_time: 'Fri, 04 Dec 2026 09:00:00 +0000',
          duration: '65',
          price: '-0.01400',
          price_unit: 'usd',
        },
      },
      { body: { sid: sid('CA', 1), status: 'something new', price: null } },
    );
    expect(
      await t.line.call({
        to: '+447700900111',
        from: account.from,
        twiml: '<Response/>',
        ringSeconds: 20,
      }),
    ).toBe(sid('CA', 1));
    expect(t.asked[0]).toEqual({
      url: `${BASE}/Calls.json`,
      method: 'POST',
      form: { To: '+447700900111', From: account.from, Twiml: '<Response/>', Timeout: '20' },
    });
    expect(await t.line.get(sid('CA', 1))).toEqual({
      sid: sid('CA', 1),
      status: 'completed',
      from: '+44',
      startedAt: '2026-12-04T09:00:00.000Z',
      seconds: 65,
      costMicros: 14_000,
      currency: 'USD',
    });
    expect(await t.line.get(sid('CA', 1))).toMatchObject({
      status: 'queued',
      startedAt: null,
      costMicros: null,
      currency: null,
    });
  });

  it('never puts anything but an id in an address', async () => {
    const t = twilio({ body: { sid: '../../Accounts' } });
    await expect(t.line.get('../x')).rejects.toThrow(/does not know/);
    await expect(t.line.sound('RE1/../..')).rejects.toThrow(/does not know/);
    expect(t.asked).toEqual([]);
    await expect(t.line.get(sid('CA', 1))).rejects.toThrow(/does not know/);
  });

  it('finds the calls of a call, and those that came in since a moment', async () => {
    const call = (n: number, more: object) => ({
      sid: sid('CA', n),
      status: 'completed',
      direction: 'inbound',
      start_time: 'Fri, 04 Dec 2026 09:00:00 +0000',
      ...more,
    });
    const t = twilio(
      { body: { calls: [call(2, {})] } },
      {
        body: {
          calls: [
            call(3, {}),
            call(4, { direction: 'outbound-api' }),
            call(5, { start_time: 'Fri, 04 Dec 2026 07:00:00 +0000' }),
          ],
        },
      },
      { body: {} },
    );
    expect((await t.line.through(sid('CA', 1))).map((c) => c.sid)).toEqual([sid('CA', 2)]);
    expect(t.asked[0]?.url).toContain(`ParentCallSid=${sid('CA', 1)}`);
    const since = '2026-12-04T08:00:00.000Z';
    expect((await t.line.incoming('+442079460000', since)).map((c) => c.sid)).toEqual([
      sid('CA', 3),
    ]);
    expect(t.asked[1]?.url).toContain('To=%2B442079460000&StartTime%3E=2026-12-04');
    expect(await t.line.incoming('+442079460000', since)).toEqual([]);
  });

  it('takes a call that ended already as ended, and says other problems', async () => {
    const t = twilio({ status: 400, body: { code: 21220, message: 'not in progress' } });
    await t.line.end(sid('CA', 1));
    await t.line.change(sid('CA', 1), '<Response/>');
    expect(t.asked.map((a) => a.form)).toEqual([{ Status: 'completed' }, { Twiml: '<Response/>' }]);
    const other = (status: number, body: unknown) =>
      twilio({ status, body }).line.end(sid('CA', 1));
    await expect(other(400, { code: 1, message: 'Boom' })).rejects.toThrow('Boom');
    await expect(other(429, '')).rejects.toThrow(/slow down/);
    await expect(other(502, '<html>')).rejects.toThrow('502');
    await expect(
      twilio({ body: `"${'x'.repeat(2 * 1024 * 1024)}"` }).line.numbers(),
    ).rejects.toThrow(/more than SAM reads/);
    for (const code of [21210, 21214, 21215, 21216, 21219]) {
      expect(explainTwilioError(400, { code, message: 'raw words' })).not.toContain('raw words');
    }
  });

  it('fetches recordings that are ready, both sides apart, and deletes them', async () => {
    const re = sid('RE', 1);
    const t = twilio(
      {
        body: {
          recordings: [
            { sid: re, status: 'completed' },
            { sid: sid('RE', 2), status: 'processing' },
          ],
        },
      },
      { status: 404 },
      { body: new Uint8Array([1, 2]) },
      { status: 500 },
      { body: new Uint8Array([3]) },
      { status: 404 },
      { status: 204 },
      { status: 404, body: { code: 20404 } },
      { status: 500 },
    );
    expect(await t.line.recordings(sid('CA', 1))).toEqual([re]);
    expect(await t.line.sound(re)).toBeNull();
    expect(await t.line.sound(re)).toEqual(Buffer.from([1, 2]));
    await expect(t.line.sound(re)).rejects.toThrow('500');
    const parts: Uint8Array[] = [];
    for await (const p of (await t.line.sides(re)) ?? []) parts.push(p);
    expect(Buffer.concat(parts)).toEqual(Buffer.from([3]));
    expect(t.asked.at(-1)?.url).toBe(`${BASE}/Recordings/${re}.wav?RequestedChannels=2`);
    expect(await t.line.sides(re)).toBeNull();
    await t.line.deleteRecording(re);
    await t.line.deleteRecording(re);
    await expect(t.line.deleteRecording(re)).rejects.toThrow('500');
    expect(t.line.recordingUrl(re)).toBe(`${BASE}/Recordings/${re}.mp3`);
  });

  it('lists numbers that can be called, and points one somewhere', async () => {
    const number = (n: number, more: object) => ({
      sid: sid('PN', n),
      phone_number: `+4420794600${String(n)}0`,
      friendly_name: 'Office',
      capabilities: { voice: true },
      ...more,
    });
    const t = twilio({
      body: {
        incoming_phone_numbers: [
          number(1, { voice_url: 'https://old.example' }),
          number(2, { capabilities: { voice: false } }),
        ],
      },
    });
    const [n, ...others] = await t.line.numbers();
    expect(others).toEqual([]);
    expect(n).toMatchObject({
      number: '+442079460010',
      setup: { voiceUrl: 'https://old.example' },
    });
    const setup: NumberSetup = {
      voiceUrl: t.line.flowUrl(sid('FW', 1)),
      voiceMethod: 'POST',
      voiceFallbackUrl: '',
      voiceFallbackMethod: 'POST',
      voiceApplicationSid: '',
      trunkSid: '',
    };
    await t.line.setNumber(n?.sid ?? '', setup);
    expect(t.asked[1]).toMatchObject({
      url: `${BASE}/IncomingPhoneNumbers/${sid('PN', 1)}.json`,
      form: {
        VoiceUrl: `https://webhooks.twilio.com/v1/Accounts/${account.accountSid}/Flows/${sid('FW', 1)}`,
        VoiceApplicationSid: '',
      },
    });
  });

  it('publishes a phone menu only after Twilio checked it', async () => {
    const t = twilio({ body: { valid: true } }, { body: { sid: sid('FW', 1) } });
    expect(await t.line.saveFlow(null, 'SAM', { states: [] })).toBe(sid('FW', 1));
    expect(t.asked.map((a) => a.url)).toEqual([
      'https://studio.twilio.com/v2/Flows/Validate',
      'https://studio.twilio.com/v2/Flows',
    ]);
    expect(t.asked[1]?.form).toMatchObject({ Status: 'published', Definition: '{"states":[]}' });
    const no = twilio({ body: { valid: false } });
    await expect(no.line.saveFlow(sid('FW', 1), 'SAM', {})).rejects.toThrow(/did not accept/);
    expect(no.asked).toHaveLength(1);
    const again = twilio({ body: { valid: true } }, { body: { sid: sid('FW', 1) } });
    await again.line.saveFlow(sid('FW', 1), 'SAM', {});
    expect(again.asked[1]?.url).toBe(`https://studio.twilio.com/v2/Flows/${sid('FW', 1)}`);
  });
});

describe('an email about a missed call', () => {
  it('becomes a call to return, with the voicemail that came with it', async () => {
    const s = shop();
    savePhoneSettings(s.ctx, { country: 'GB' });
    saveMissedSender(s.ctx, { address: 'calls@phones.example' });
    const raw = [
      'From: Phones <calls@phones.example>',
      'Subject: New voicemail',
      'Message-ID: <v1@phones.example>',
      // A date still to come is not believed.
      'Date: Sat, 05 Dec 2026 09:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary=x',
      '',
      '--x',
      'Content-Type: text/plain',
      '',
      'Voicemail from 07700 900456',
      '--x',
      'Content-Type: application/octet-stream; name="message.wav"',
      'Content-Disposition: attachment; filename="message.wav"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('the sound').toString('base64'),
      '--x--',
      '',
    ].join('\r\n');
    const file = (name: string) =>
      readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
    const server = hoodiecrow({
      storage: { INBOX: { uidvalidity: 1, messages: [{ raw, internaldate: s.ctx.now() }] } },
      secureConnection: true,
      credentials: { key: file('localhost-key.pem'), cert: file('localhost-cert.pem') },
      plugins: [],
    });
    await new Promise<void>((r) => {
      server.listen(0, '127.0.0.1', r);
    });
    try {
      await checkMailbox(
        s.ctx,
        {
          host: 'localhost',
          port: server.address().port,
          user: 'testuser',
          auth: { type: 'password', password: 'testpass' },
          ca: file('localhost-cert.pem'),
        },
        { workspace: s.workspace },
      );
    } finally {
      await new Promise<void>((r) => {
        server.close(() => {
          r();
        });
      });
    }
    const [m] = missedCalls(s.ctx);
    expect(m).toMatchObject({
      number: '+447700900456',
      source: 'email',
      cameAt: s.ctx.now().toISOString(),
      remark: expect.stringContaining('could not check') as string,
    });
    expect(getCallNote(s.ctx, m?.noteId ?? '').sound?.sizeBytes).toBe(9);
  });
});
