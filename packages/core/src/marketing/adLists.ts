import { z } from 'zod';
import { getSubscription, sendBlocker, suppressionReason } from '../channels/consent.js';
import { getContact, marketingEmail, type Contact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { getSegment, queryContacts } from '../crm/segments.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { sha256 } from '../security/secrets.js';
import { audit } from '../team/audit.js';
import { csvCell } from '../util/csv.js';

/**
 * A list of customers as a file for an ad service, to show ads to them or to leave them out.
 * Only people who agreed to marketing email AND to being matched by ad services are ever in
 * it; a "no" of any kind always wins. The file holds nothing but scrambled (SHA-256) email
 * addresses and phone numbers, in the form each service asks for. SAM uploads nothing.
 */
export const AD_SERVICES = {
  google: 'Google Ads',
  meta: 'Facebook and Instagram',
  linkedin: 'LinkedIn',
  microsoft: 'Microsoft Advertising',
} as const;
export type AdService = keyof typeof AD_SERVICES;

export interface AdConsent {
  agreed: boolean;
  /** What they agreed to, as they read it. */
  words: string;
  source: string;
  updatedAt: string;
}

export function getAdConsent(ctx: Ctx, contactId: string): AdConsent | null {
  const r = ctx.db.prepare('SELECT * FROM ad_consents WHERE contact_id = ?').get(contactId) as
    { agreed: number; words: string; source: string; updated_at: string } | undefined;
  return r === undefined
    ? null
    : { agreed: r.agreed === 1, words: r.words, source: r.source, updatedAt: r.updated_at };
}

const consentSchema = z
  .object({
    agreed: z.boolean(),
    words: z.string().trim().min(1, 'say what they agreed to').max(1000),
    source: z.string().trim().min(1).max(200),
  })
  .strict();

/** Saves someone's yes or no to being matched by ad services. */
export function setAdConsent(
  ctx: Ctx,
  contactId: string,
  input: z.input<typeof consentSchema>,
): AdConsent {
  const v = parseInput(consentSchema, input, 'advertising choice');
  getContact(ctx, contactId);
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO ad_consents (contact_id, agreed, words, source, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(contact_id) DO UPDATE SET agreed = excluded.agreed, words = excluded.words,
           source = excluded.source, updated_at = excluded.updated_at`,
      )
      .run(contactId, Number(v.agreed), v.words, v.source, at);
    recordEvent(ctx, {
      type: v.agreed ? 'ads.agreed' : 'ads.refused',
      ...{ contactId, source: 'system', properties: { words: v.words, source: v.source } },
    });
  })();
  return { ...v, updatedAt: at };
}

const COVERED = 'ad_consent_words';
export interface ConsentCoversAds {
  /** The words people agreed to when they signed up for marketing email. */
  words: string;
  by: string;
  at: string;
}

/** What the owner said about the usual sign-up text, or null: then everyone needs their own yes. */
export function consentCoversAds(ctx: Ctx): ConsentCoversAds | null {
  const v = ctx.db
    .prepare('SELECT value FROM workspace_meta WHERE key = ?')
    .pluck()
    .get(COVERED) as string | undefined;
  return v === undefined ? null : (JSON.parse(v) as ConsentCoversAds);
}

/** The owner's word that the sign-up text everyone saw names advertising services too. */
export function setConsentCoversAds(ctx: Ctx, words: string | null): ConsentCoversAds | null {
  if (ctx.actor?.kind !== 'user') throw new SamError('FORBIDDEN', 'Only a person can say this');
  if (words === null) {
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(COVERED);
  } else {
    const v = parseInput(
      z.string().trim().min(20, 'copy the whole text people agreed to').max(2000),
      words,
      'consent text',
    );
    ctx.db
      .prepare(
        'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(COVERED, JSON.stringify({ words: v, by: ctx.actor.name ?? '', at: timestamp(ctx) }));
  }
  audit(ctx, {
    action: 'ad_list.consent_text',
    summary:
      words === null
        ? 'Said that the marketing consent text does not cover advertising services'
        : 'Said that the marketing consent text covers advertising services',
    details: { words },
  });
  return consentCoversAds(ctx);
}

/** The address the way the service writes it before scrambling. */
function emailFor(service: AdService, email: string): string {
  const [name = '', domain = ''] = email.trim().toLowerCase().split('@');
  // Google sees dots, and what follows a plus, in its own addresses as the same mailbox.
  return service === 'google' && /^(gmail|googlemail)\.com$/.test(domain)
    ? `${name.replace(/\+.*$/, '').replaceAll('.', '')}@${domain}`
    : `${name}@${domain}`;
}

/** The number with its country, or null: without one, nobody can match it. */
function phoneFor(service: AdService, phone: string | null): string | null {
  if (phone === null || !/^\+[1-9]\d{6,14}$/.test(phone)) return null;
  return service === 'google' ? phone : phone.slice(1);
}

const COLUMNS: Record<AdService, { email: string; phone?: string }> = {
  google: { email: 'Email', phone: 'Phone' },
  meta: { email: 'email', phone: 'phone' },
  linkedin: { email: 'email' },
  microsoft: { email: 'Email' },
};

export const LEFT_OUT = {
  no: 'said no, or unsubscribed',
  noEmail: 'have no email address SAM may use',
  noMarketing: 'have not agreed to marketing email',
  noAds: 'have not agreed to advertising services',
} as const;
export type LeftOut = keyof typeof LEFT_OUT;

/** Why someone may not be in the list, or null. A "no" is looked for first. */
export function adBlocker(ctx: Ctx, contact: Contact, covered: boolean): LeftOut | null {
  const own = getAdConsent(ctx, contact.id);
  const sub = getSubscription(ctx, contact.id, 'email');
  if (own?.agreed === false || sub?.status === 'unsubscribed') return 'no';
  if (marketingEmail(ctx, contact) === null) return 'noEmail';
  const blocked = sendBlocker(ctx, contact.id, 'email', 'marketing');
  if (blocked?.includes('do-not-send') === true) return 'no';
  // A business interest or a contract is enough for some emails, never for this.
  if (blocked !== null || sub?.basis !== 'consent') return 'noMarketing';
  return own?.agreed === true || covered ? null : 'noAds';
}

const listSchema = z
  .object({
    service: z.enum(Object.keys(AD_SERVICES) as [AdService, ...AdService[]]),
    /** Ads for these people, or for everyone but them. */
    use: z.enum(['show', 'leaveOut']),
    /** One of the business's lists; null is everyone. */
    listId: z.string().nullable(),
  })
  .strict();
export type AdListInput = z.input<typeof listSchema>;

export interface AdListCheck {
  people: number;
  /** How many of them also have a phone number the service can use. */
  phones: number;
  /** Everyone who is not in it, by why. */
  leftOut: { why: string; people: number }[];
}

const EVERYONE = {
  any: [
    { field: 'email', op: 'is_empty' },
    { field: 'email', op: 'is_not_empty' },
  ],
};

function collect(ctx: Ctx, input: AdListInput) {
  const v = parseInput(listSchema, input, 'advertising list');
  const list = v.listId === null ? null : getSegment(ctx, v.listId);
  const covered = consentCoversAds(ctx) !== null;
  const columns = COLUMNS[v.service];
  const rows = new Map<string, string>();
  const why = new Map<LeftOut, number>();
  let phones = 0;
  let after: string | undefined;
  do {
    const page = queryContacts(ctx, list?.filter ?? EVERYONE, {
      limit: 500,
      ...(after === undefined ? {} : { after }),
    });
    for (const c of page.items) {
      const reason = adBlocker(ctx, c, covered);
      if (reason !== null) {
        why.set(reason, (why.get(reason) ?? 0) + 1);
        continue;
      }
      const email = sha256(emailFor(v.service, marketingEmail(ctx, c) ?? ''));
      const texts = getSubscription(ctx, c.id, 'sms')?.status !== 'unsubscribed';
      const phone =
        columns.phone !== undefined &&
        c.phone !== null &&
        texts &&
        suppressionReason(ctx, 'sms', c.phone) === null
          ? phoneFor(v.service, c.phone)
          : null;
      if (rows.has(email)) continue;
      if (phone !== null) phones += 1;
      rows.set(email, phone === null ? '' : sha256(phone));
    }
    after = page.nextCursor ?? undefined;
  } while (after !== undefined);
  const check: AdListCheck = {
    ...{ people: rows.size, phones },
    leftOut: (Object.keys(LEFT_OUT) as LeftOut[]).flatMap((k) => {
      const people = why.get(k) ?? 0;
      return people === 0 ? [] : [{ why: LEFT_OUT[k], people }];
    }),
  };
  return { v, name: list?.name ?? 'Everyone', columns, rows, check };
}

/** How many people would be in the file, and who not and why, before it is made. */
export const checkAdList = (ctx: Ctx, input: AdListInput): AdListCheck => collect(ctx, input).check;

/** The file itself. Making it is written down in the history of what happened in SAM. */
export function exportAdList(
  ctx: Ctx,
  input: AdListInput,
): { name: string; csv: string; check: AdListCheck } {
  const { v, name, columns, rows, check } = collect(ctx, input);
  if (check.people === 0) {
    throw new SamError('CONFLICT', 'Nobody on this list may be in the file, so none was made');
  }
  const head = columns.phone === undefined ? [columns.email] : [columns.email, columns.phone];
  const csv = [head, ...[...rows].map(([e, p]) => (columns.phone === undefined ? [e] : [e, p]))]
    .map((r) => r.map(csvCell).join(','))
    .join('\r\n');
  audit(ctx, {
    action: 'ad_list.exported',
    summary: `Made an advertising list for ${AD_SERVICES[v.service]} from “${name}”: ${String(check.people)} ${check.people === 1 ? 'person' : 'people'} ${v.use === 'show' ? 'to show ads to' : 'to leave out'}`,
    details: { ...v, ...check },
  });
  const day = timestamp(ctx).slice(0, 10);
  return {
    name: `${v.service}-${v.use === 'show' ? 'show-ads-to' : 'leave-out'}-${day}.csv`,
    csv: `${csv}\r\n`,
    check,
  };
}
