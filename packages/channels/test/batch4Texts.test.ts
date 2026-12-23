import { describe, expect, it } from 'vitest';
import type { SmsAccount } from '@sam/core';
import { createTwilioTransport } from '../src/twilio.js';

const sid = `AC${'a'.repeat(32)}`;
const account: SmsAccount = {
  provider: 'twilio',
  accountSid: sid,
  authToken: 'f'.repeat(32),
  from: '+447700900000',
  whatsappFrom: '+447700900001',
};
const HX = (n: number) => `HX${String(n).repeat(32)}`;

/** Answers by address; what is not listed is an error 404. */
function twilio(answers: Record<string, unknown>, more: Partial<SmsAccount> = {}) {
  const asked: { url: string; init: RequestInit | undefined }[] = [];
  const t = createTwilioTransport({
    account: { ...account, ...more },
    fetch: ((url: string, init?: RequestInit) => {
      asked.push({ url, init });
      const a = answers[url];
      if (a instanceof Response) return Promise.resolve(a);
      return Promise.resolve(
        a === undefined ? Response.json({ message: 'nope' }, { status: 404 }) : Response.json(a),
      );
    }) as typeof fetch,
  });
  return { t, asked };
}
const API = `https://api.twilio.com/2010-04-01/Accounts/${sid}`;
const CONTENT = 'https://content.twilio.com';

describe('Twilio: more than a plain text', () => {
  it('sends a template by its id, and a picture by its address', async () => {
    const { t, asked } = twilio(
      { [`${API}/Messages.json`]: { sid: 'SM1' } },
      { from: `MG${'b'.repeat(32)}` },
    );
    const base = { to: '+447700900123', text: 'Hi Ann', messageId: 'm' };
    await t.send({
      ...base,
      via: 'whatsapp',
      template: { id: HX(1), variables: { '1': 'Ann' } },
    });
    await t.send({ ...base, via: 'whatsapp', template: { id: HX(1), variables: {} } });
    await t.send({ ...base, via: 'sms', mediaUrl: 'https://relay.example/m/x' });
    const forms = asked.map((a) => Object.fromEntries(new URLSearchParams(a.init?.body as string)));
    expect(forms[0]).toMatchObject({
      From: 'whatsapp:+447700900001',
      ContentSid: HX(1),
      ContentVariables: '{"1":"Ann"}',
      MessagingServiceSid: `MG${'b'.repeat(32)}`,
    });
    expect(forms[0]?.Body).toBeUndefined();
    expect(forms[1]?.ContentVariables).toBeUndefined();
    expect(forms[2]).toMatchObject({ Body: 'Hi Ann', MediaUrl: 'https://relay.example/m/x' });
  });

  it('says whether a text arrived', async () => {
    const { t } = twilio({
      [`${API}/Messages/A.json`]: { status: 'delivered' },
      [`${API}/Messages/B.json`]: { status: 'sent' },
      [`${API}/Messages/C.json`]: {
        status: 'undelivered',
        error_code: 99999,
        error_message: 'Odd',
      },
      [`${API}/Messages/D.json`]: { status: 'failed' },
    });
    expect(await t.delivery?.('A')).toEqual({ result: 'delivered', reason: null });
    expect(await t.delivery?.('B')).toBeNull();
    expect(await t.delivery?.('C')).toEqual({ result: 'undelivered', reason: 'Odd' });
    expect(await t.delivery?.('D')).toEqual({ result: 'undelivered', reason: null });
    await expect(t.delivery?.('E')).rejects.toThrow();
  });

  it('lists templates with what WhatsApp said, in either form, page by page', async () => {
    const one = (n: number, more: object = {}) => ({
      sid: HX(n),
      friendly_name: `t${String(n)}`,
      language: 'en',
      variables: { '1': 'Ann' },
      types: { 'twilio/text': { body: `Hi {{1}} ${String(n)}` } },
      ...more,
    });
    const { t, asked } = twilio({
      [`${CONTENT}/v1/ContentAndApprovals?PageSize=100`]: {
        contents: [
          one(1, { approval_requests: { status: 'APPROVED', category: 'MARKETING' } }),
          one(2),
          one(3),
          { sid: 'bad' },
          one(5, { types: {} }),
        ],
        meta: { next_page_url: `${CONTENT}/v1/next` },
      },
      [`${CONTENT}/v1/Content/${HX(2)}/ApprovalRequests`]: { whatsapp: { status: 'rejected' } },
      [`${CONTENT}/v1/next`]: {
        contents: [one(4, { approval_requests: { status: 'pending' } })],
        meta: { next_page_url: 'https://evil.example/steal' },
      },
    });
    expect((await t.templates?.())?.map((x) => [x.name, x.status, x.category])).toEqual([
      ['t1', 'approved', 'MARKETING'],
      ['t2', 'rejected', null],
      ['t3', 'not sent for approval', null],
      ['t4', 'pending', null],
    ]);
    expect(asked.some((a) => a.url.includes('evil'))).toBe(false);
    await expect(twilio({}).t.templates?.()).rejects.toThrow();
  });

  it('fetches only its own pictures, up to 5 MB', async () => {
    const at = (n: string) => `${API}/Messages/MM1/Media/${n}`;
    const { t, asked } = twilio({
      [at('ME1')]: new Response('abc'),
      [at('ME2')]: new Response(new Uint8Array(5 * 1024 * 1024 + 1)),
      [at('ME4')]: new Response('x', { status: 500 }),
    });
    expect((await t.media?.(at('ME1')))?.toString()).toBe('abc');
    expect(await t.media?.(at('ME2'))).toBeNull();
    expect(await t.media?.(at('ME3'))).toBeNull();
    await expect(t.media?.(at('ME4'))).rejects.toThrow();
    const before = asked.length;
    expect(await t.media?.('https://evil.example/Messages/MM1/Media/ME1')).toBeNull();
    expect(await t.media?.(`${API}/Messages/../../x`)).toBeNull();
    expect(asked).toHaveLength(before);
  });
});
