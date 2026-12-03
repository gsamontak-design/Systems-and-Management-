import type { OutgoingSms, SmsAccount, SmsTransport } from '@sam/core';

/**
 * Sends texts and WhatsApp messages through the business's own Twilio account. Twilio is
 * pay-as-you-go and billed to the business, so SAM costs Sam nothing here.
 */
export interface TwilioOptions {
  account: SmsAccount;
  fetch?: typeof fetch;
  /** For tests; Twilio's real address otherwise. */
  baseUrl?: string;
}

/** Twilio's error numbers, in plain words. */
const KNOWN: Record<number, string> = {
  20003: 'Twilio refused the Account SID or Auth Token. Copy them again from the Twilio console.',
  21211: 'That phone number is not valid.',
  21408:
    'Your Twilio account is not allowed to text that country yet. Turn it on under Messaging > Geo permissions.',
  21606: 'Your "from" number cannot send texts. Pick a number with SMS turned on.',
  21608: 'Trial accounts can only text numbers you have verified in Twilio.',
  21610: 'This person replied STOP to your number, so Twilio will not text them.',
  21614: 'That number cannot receive texts (it may be a landline).',
  63016:
    'WhatsApp only allows free-form messages within 24 hours of the customer writing to you. Use an approved template instead.',
};

export function explainTwilioError(status: number, body: unknown): string {
  const o = (typeof body === 'object' && body !== null ? body : {}) as {
    code?: unknown;
    message?: unknown;
  };
  if (typeof o.code === 'number' && KNOWN[o.code] !== undefined) return KNOWN[o.code] ?? '';
  if (status === 401) return KNOWN[20003] ?? '';
  if (status === 429) return 'Twilio asked us to slow down. The text will be tried again.';
  const detail = typeof o.message === 'string' ? `: ${o.message.slice(0, 200)}` : '';
  return `Twilio answered ${String(status)}${detail}`;
}

export function createTwilioTransport(options: TwilioOptions): SmsTransport {
  const { account } = options;
  const doFetch = options.fetch ?? fetch;
  const base = options.baseUrl ?? 'https://api.twilio.com';
  const url = `${base}/2010-04-01/Accounts/${account.accountSid}/Messages.json`;
  const auth = `Basic ${Buffer.from(`${account.accountSid}:${account.authToken}`).toString('base64')}`;
  return {
    send: async (sms: OutgoingSms) => {
      const form = new URLSearchParams();
      if (sms.via === 'whatsapp') {
        if (account.whatsappFrom === undefined) {
          throw new Error('Add your WhatsApp number to the text message settings first.');
        }
        form.set('To', `whatsapp:${sms.to}`);
        form.set('From', `whatsapp:${account.whatsappFrom}`);
      } else {
        form.set('To', sms.to);
        form.set(account.from.startsWith('MG') ? 'MessagingServiceSid' : 'From', account.from);
      }
      form.set('Body', sms.text);
      const res = await doFetch(url, {
        method: 'POST',
        headers: {
          Authorization: auth,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(15_000),
      });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) throw new Error(explainTwilioError(res.status, body));
      const sid = (body as { sid?: unknown } | null)?.sid;
      if (typeof sid !== 'string') throw new Error('Twilio did not say the text was accepted');
      return { providerMessageId: sid };
    },
  };
}
