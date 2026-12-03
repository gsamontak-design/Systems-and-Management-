import { describe, expect, it } from 'vitest';
import type { SmsAccount } from '@sam/core';
import { createTwilioTransport, explainTwilioError } from '../src/twilio.js';

const account: SmsAccount = {
  provider: 'twilio',
  accountSid: `AC${'a'.repeat(32)}`,
  authToken: 'f'.repeat(32),
  from: '+447700900000',
  whatsappFrom: '+447700900001',
};

function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(
      new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }),
    );
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const msg = { to: '+447700900123', text: 'Hi Ann', via: 'sms' as const, messageId: 'm1' };

describe('Twilio texts', () => {
  it('sends a text with the account’s number and sign-in', async () => {
    const f = fakeFetch(201, { sid: 'SM123' });
    const t = createTwilioTransport({ account, fetch: f.fn });
    expect(await t.send(msg)).toEqual({ providerMessageId: 'SM123' });
    const call = f.calls[0];
    expect(call?.url).toBe(
      `https://api.twilio.com/2010-04-01/Accounts/${account.accountSid}/Messages.json`,
    );
    const headers = call?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from(`${account.accountSid}:${account.authToken}`).toString('base64')}`,
    );
    expect(Object.fromEntries(new URLSearchParams(call?.init.body as string))).toEqual({
      To: '+447700900123',
      From: '+447700900000',
      Body: 'Hi Ann',
    });
  });

  it('uses a messaging service and the WhatsApp number when asked', async () => {
    const f = fakeFetch(201, { sid: 'SM1' });
    const mg = { ...account, from: `MG${'b'.repeat(32)}` };
    await createTwilioTransport({ account: mg, fetch: f.fn, baseUrl: 'https://t.example' }).send(
      msg,
    );
    await createTwilioTransport({ account, fetch: f.fn }).send({ ...msg, via: 'whatsapp' });
    const forms = f.calls.map((c) =>
      Object.fromEntries(new URLSearchParams(c.init.body as string)),
    );
    expect(f.calls[0]?.url.startsWith('https://t.example/')).toBe(true);
    expect(forms[0]).toMatchObject({ MessagingServiceSid: mg.from });
    expect(forms[1]).toMatchObject({
      To: 'whatsapp:+447700900123',
      From: 'whatsapp:+447700900001',
    });
    const noWhatsapp: SmsAccount = { ...account };
    delete noWhatsapp.whatsappFrom;
    await expect(
      createTwilioTransport({ account: noWhatsapp, fetch: f.fn }).send({ ...msg, via: 'whatsapp' }),
    ).rejects.toThrow('Add your WhatsApp number');
  });

  it('explains failures in plain words', async () => {
    const send = (status: number, body: unknown) =>
      createTwilioTransport({ account, fetch: fakeFetch(status, body).fn }).send(msg);
    await expect(send(400, { code: 21610, message: 'x' })).rejects.toThrow('replied STOP');
    await expect(send(401, 'not json')).rejects.toThrow('Account SID or Auth Token');
    await expect(send(201, {})).rejects.toThrow('did not say the text was accepted');
    expect(explainTwilioError(429, null)).toContain('slow down');
    expect(explainTwilioError(500, { code: 1, message: 'Boom' })).toBe('Twilio answered 500: Boom');
    expect(explainTwilioError(503, [])).toBe('Twilio answered 503');
  });
});
