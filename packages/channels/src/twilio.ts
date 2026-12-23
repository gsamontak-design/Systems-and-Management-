import type { OutgoingSms, SmsAccount, SmsTransport, WhatsAppTemplate } from '@sam/core';

/**
 * Sends texts and WhatsApp messages through the business's own Twilio account. Twilio is
 * pay-as-you-go and billed to the business, so SAM costs Sam nothing here.
 */
export interface TwilioOptions {
  account: SmsAccount;
  fetch?: typeof fetch;
  /** For tests; Twilio's real address otherwise. */
  baseUrl?: string;
  contentUrl?: string;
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

type Json = Record<string, unknown>;
const object = (v: unknown): Json => (typeof v === 'object' && v !== null ? (v as Json) : {});
const string = (v: unknown): string => (typeof v === 'string' ? v : '');

/** What Meta said about a template, or null when the answer doesn't tell. */
function approval(raw: unknown): { status: string; category: string | null } | null {
  const about = object(raw);
  const a = about.whatsapp === undefined ? about : object(about.whatsapp);
  const status = string(a.status).toLowerCase();
  return status === '' ? null : { status, category: string(a.category) || null };
}

const MAX_MEDIA = 5 * 1024 * 1024;
const MAX_TEMPLATES = 200;

/** Reads at most `max` bytes; null when there are more. */
async function readUpTo(res: Response, max: number): Promise<Buffer | null> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    size += part.length;
    if (size > max) return null;
    parts.push(part);
  }
  return Buffer.concat(parts);
}

export function createTwilioTransport(options: TwilioOptions): SmsTransport {
  const { account } = options;
  const doFetch = options.fetch ?? fetch;
  const base = options.baseUrl ?? 'https://api.twilio.com';
  const url = `${base}/2010-04-01/Accounts/${account.accountSid}/Messages.json`;
  const auth = `Basic ${Buffer.from(`${account.accountSid}:${account.authToken}`).toString('base64')}`;
  const content = options.contentUrl ?? 'https://content.twilio.com';
  const read = (address: string) =>
    doFetch(address, {
      headers: { Authorization: auth, Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
  const json = async (address: string): Promise<Json> => {
    const res = await read(address);
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) throw new Error(explainTwilioError(res.status, body));
    return object(body);
  };
  return {
    delivery: async (id) => {
      const m = await json(
        `${base}/2010-04-01/Accounts/${account.accountSid}/Messages/${encodeURIComponent(id)}.json`,
      );
      const status = string(m.status);
      if (status === 'delivered' || status === 'read') return { result: 'delivered', reason: null };
      if (status !== 'undelivered' && status !== 'failed') return null;
      const code = Number(m.error_code);
      return {
        result: 'undelivered',
        reason: KNOWN[code] ?? (string(m.error_message).slice(0, 200) || null),
      };
    },
    templates: async () => {
      const found: WhatsAppTemplate[] = [];
      let next = `${content}/v1/ContentAndApprovals?PageSize=100`;
      while (next !== '' && found.length < MAX_TEMPLATES) {
        const page = await json(next);
        for (const raw of Array.isArray(page.contents) ? page.contents : []) {
          const c = object(raw);
          const id = string(c.sid);
          const body = Object.values(object(c.types))
            .map((t) => string(object(t).body))
            .find((b) => b !== '');
          if (!/^HX[0-9a-fA-F]{32}$/.test(id) || body === undefined) continue;
          const said =
            approval(c.approval_requests ?? c.approvals) ??
            approval(await json(`${content}/v1/Content/${id}/ApprovalRequests`).catch(() => null));
          found.push({
            id,
            name: string(c.friendly_name) || id,
            language: string(c.language),
            body,
            variables: Object.fromEntries(
              Object.entries(object(c.variables)).map(([k, v]) => [k, string(v)]),
            ),
            status: said?.status ?? 'not sent for approval',
            category: said?.category ?? null,
          });
        }
        const more = string(object(page.meta).next_page_url);
        next = more.startsWith(`${content}/`) ? more : '';
      }
      return found;
    },
    media: async (address) => {
      // Only this account's own pictures, at Twilio's address: the login goes nowhere else.
      const own = `${base}/2010-04-01/Accounts/${account.accountSid}/`;
      if (
        !new RegExp('^Messages/[A-Za-z0-9]+/Media/[A-Za-z0-9]+$').test(address.replace(own, ''))
      ) {
        return null;
      }
      const res = await read(address);
      if (res.status === 404 || res.status === 410) return null;
      if (!res.ok) throw new Error(explainTwilioError(res.status, null));
      return readUpTo(res, MAX_MEDIA);
    },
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
      if (sms.template === undefined) form.set('Body', sms.text);
      else {
        // An approved template goes by its id; its gaps are sent next to it.
        form.set('ContentSid', sms.template.id);
        if (Object.keys(sms.template.variables).length > 0) {
          form.set('ContentVariables', JSON.stringify(sms.template.variables));
        }
        if (account.from.startsWith('MG')) form.set('MessagingServiceSid', account.from);
      }
      if (sms.mediaUrl !== undefined) form.set('MediaUrl', sms.mediaUrl);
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
