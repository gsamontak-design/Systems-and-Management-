import { describe, expect, it } from 'vitest';
import {
  getSmsAccount,
  receiveTwilioSms,
  saveSmsAccount,
  twilioSignature,
  verifyTwilioSignature,
  type SmsAccount,
} from '../src/channels/smsAccount.js';
import { getSubscription, subscribe } from '../src/channels/consent.js';
import { createContact } from '../src/crm/contacts.js';
import { isSamError } from '../src/errors.js';
import { makeCtx } from './helpers.js';

const account: SmsAccount = {
  provider: 'twilio',
  accountSid: `AC${'a'.repeat(32)}`,
  authToken: 'f'.repeat(32),
  from: '+447700900000',
};
const URL_ = 'https://relay.example/s/site/sms';

function code(fn: () => unknown): string {
  try {
    fn();
    return 'NONE';
  } catch (e) {
    return isSamError(e) ? e.code : 'OTHER';
  }
}

describe('the text message account', () => {
  it('saves and checks the details', () => {
    const ctx = makeCtx();
    expect(getSmsAccount(ctx)).toBeNull();
    saveSmsAccount(ctx, account);
    saveSmsAccount(ctx, { ...account, whatsappFrom: '+447700900001' });
    expect(getSmsAccount(ctx)?.whatsappFrom).toBe('+447700900001');
    expect(code(() => saveSmsAccount(ctx, { ...account, accountSid: 'nope' }))).toBe('VALIDATION');
    expect(code(() => saveSmsAccount(ctx, { ...account, from: '07700' }))).toBe('VALIDATION');
  });

  it('checks signatures exactly like Twilio’s own example', () => {
    const params = {
      CallSid: 'CA1234567890ABCDE',
      Caller: '+12349013030',
      Digits: '1234',
      From: '+12349013030',
      To: '+18005551212',
    };
    const url = 'https://mycompany.com/myapp.php?foo=1&bar=2';
    expect(twilioSignature('12345', url, params)).toBe('0/KCTR6DLpKmkAf8muzZqo1nDgQ=');
    expect(verifyTwilioSignature('12345', url, params, '0/KCTR6DLpKmkAf8muzZqo1nDgQ=')).toBe(true);
    expect(verifyTwilioSignature('12345', url, params, null)).toBe(false);
    expect(verifyTwilioSignature('12345', url, params, undefined)).toBe(false);
    expect(verifyTwilioSignature('12345', `${url}x`, params, '0/KCTR6DLpKmkAf8muzZqo1nDgQ=')).toBe(
      false,
    );
  });

  it('accepts only genuine texts from Twilio', () => {
    const ctx = makeCtx();
    const params = { MessageSid: 'SM1', From: '+447700900123', Body: 'stop' };
    const body = new URLSearchParams(params).toString();
    const signature = twilioSignature(account.authToken, URL_, params);
    expect(code(() => receiveTwilioSms(ctx, { url: URL_, body, signature }))).toBe('NOT_FOUND');
    saveSmsAccount(ctx, account);
    const ann = createContact(ctx, { phone: '+447700900123' });
    subscribe(ctx, ann.id, { channel: 'sms', basis: 'consent', source: 'shop' });
    expect(code(() => receiveTwilioSms(ctx, { url: URL_, body, signature: 'x' }))).toBe(
      'UNAUTHORIZED',
    );
    const at = new Date('2026-12-02T00:00:00Z');
    expect(receiveTwilioSms(ctx, { url: URL_, body, signature, at })).toEqual({
      action: 'unsubscribed',
      contactId: ann.id,
    });
    expect(getSubscription(ctx, ann.id, 'sms')?.status).toBe('unsubscribed');
    const old = { SmsSid: 'SM2', Body: 'hi' };
    expect(
      receiveTwilioSms(ctx, {
        url: URL_,
        body: new URLSearchParams(old).toString(),
        signature: twilioSignature(account.authToken, URL_, old),
      }).action,
    ).toBe('unknown_sender');
    const none = { From: '+447700900123' };
    expect(
      code(() =>
        receiveTwilioSms(ctx, {
          url: URL_,
          body: new URLSearchParams(none).toString(),
          signature: twilioSignature(account.authToken, URL_, none),
        }),
      ),
    ).toBe('VALIDATION');
  });
});
