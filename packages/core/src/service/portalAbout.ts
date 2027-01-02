import { z } from 'zod';
import { keepClientLetter, clientLetter, letterNote } from '../ai/clientLetter.js';
import { jobWords } from '../ai/jobWords.js';
import { TALKS, type Said } from '../ai/talks.js';
import { getSubscription } from '../channels/consent.js';
import { getCompany } from '../crm/companies.js';
import { allEmails, getContact } from '../crm/contacts.js';
import type { Ctx } from '../crm/context.js';
import { listCustomFields } from '../crm/customFields.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { businessDate, formatDate, needSettings } from '../revenue/documents.js';
import { audit } from '../team/audit.js';
import type { User } from '../team/users.js';
import { readMeta, writeMeta } from '../util/meta.js';

/**
 * "What we know about you" on a customer's own portal page: their details, what they agreed to,
 * what was said, and when an AI read or wrote something. Notes, calls and anything the team
 * wrote for itself are never in it. Off until the owner has looked at it and switches it on.
 */
export interface PortalAbout {
  details: [string, string][];
  consents: [string, string][];
  messages: { from: 'you' | 'team' | 'ai'; text: string; at: string }[];
  ai: { on: string; what: string }[];
  letter: { title: string; parts: { kind?: string; text: string }[] };
}

const KEY = 'portal_about';
const settingsSchema = z
  .object({
    on: z.boolean(),
    /** The business's own fields customers may see, by key. All others stay inside. */
    fields: z.array(z.string().min(1).max(100)).max(200),
  })
  .strict();
export type PortalAboutSettings = z.output<typeof settingsSchema>;

export const portalAboutSettings = (ctx: Ctx): PortalAboutSettings =>
  (readMeta(ctx, KEY) as PortalAboutSettings | null) ?? { on: false, fields: [] };

export function savePortalAbout(ctx: Ctx, user: User, input: unknown): PortalAboutSettings {
  if (user.role !== 'owner') {
    throw new SamError('FORBIDDEN', 'Only the owner can choose what customers see');
  }
  const v = parseInput(settingsSchema, input, 'setting');
  // The letter in it names the business.
  if (v.on) needSettings(ctx);
  const known = new Set(listCustomFields(ctx, 'contact').map((f) => f.key));
  const next = { on: v.on, fields: [...new Set(v.fields)].filter((k) => known.has(k)) };
  writeMeta(ctx, KEY, next);
  audit(ctx, {
    action: 'portal.about',
    summary: next.on
      ? `Lets customers see what is known about them in their portal${next.fields.length === 0 ? '' : `, also: ${openFields(ctx).slice(FIXED.length).join(', ')}`}`
      : 'Took “What we know about you” out of the customer portal',
  });
  return next;
}

const FIXED = ['Name', 'Email', 'Phone', 'Company', 'Country', 'Region', 'Postcode'];

/** Which fields customers can read, so the team knows before it writes something in one. */
export function openFields(ctx: Ctx): string[] {
  const { fields } = portalAboutSettings(ctx);
  return [
    ...FIXED,
    ...listCustomFields(ctx, 'contact')
      .filter((f) => fields.includes(f.key))
      .map((f) => f.label),
  ];
}

const shown = (v: unknown): string =>
  typeof v === 'boolean'
    ? v
      ? 'Yes'
      : 'No'
    : Array.isArray(v)
      ? v.map(shown).join(', ')
      : typeof v === 'string' || typeof v === 'number'
        ? String(v)
        : '';

const NEWEST = 60;

/** One customer's page, also for the owner to look at before it is switched on. */
export function portalAbout(
  ctx: Ctx,
  contactId: string,
  settings: PortalAboutSettings = portalAboutSettings(ctx),
): PortalAbout {
  const c = getContact(ctx, contactId);
  const company = c.companyId === null ? null : getCompany(ctx, c.companyId).name;
  const fixed = [
    [c.firstName, c.lastName].filter(Boolean).join(' '),
    allEmails(ctx, c).join(', '),
    c.phone,
    company,
    c.country,
    c.region,
    c.postcode,
  ];
  const own = listCustomFields(ctx, 'contact')
    .filter((f) => settings.fields.includes(f.key))
    .map((f): [string, string] => [f.label, shown(c.custom[f.key])]);
  const day = (iso: string) => formatDate(businessDate(ctx, new Date(iso)));
  const consent = (channel: 'email' | 'sms', name: string): [string, string] => {
    const s = getSubscription(ctx, c.id, channel);
    return [
      name,
      s === null
        ? 'You did not ask for news this way.'
        : s.status === 'subscribed'
          ? `You get news this way since ${day(s.updatedAt)} (${s.source}).`
          : `You stopped this on ${day(s.updatedAt)}.`,
    ];
  };
  const messages = TALKS.flatMap(
    (sql) =>
      ctx.db
        .prepare(`SELECT * FROM (${sql}) WHERE contactId = ? ORDER BY at DESC LIMIT ${String(NEWEST)}`)
        .all(c.id) as Said[],
  ); // prettier-ignore
  const reads = ctx.db
    .prepare(
      `SELECT at, json_extract(body, '$.job') AS job FROM ai_receipts
       WHERE json_extract(body, '$.kind') = 'answer' AND EXISTS
         (SELECT 1 FROM json_each(body, '$.about') WHERE json_extract(value, '$.id') = ?)
       ORDER BY seq DESC LIMIT 500`,
    )
    .all(c.id) as { at: string; job: string }[];
  const ai = new Map<string, PortalAbout['ai'][number]>();
  for (const r of reads) {
    const line = { on: day(r.at), what: `Our AI read about you for ${jobWords(r.job)}.` };
    ai.set(`${line.on} ${line.what}`, line);
  }
  const letter = clientLetter(ctx);
  return {
    details: [
      ...FIXED.map((k, i): [string, string] => [k, fixed[i] ?? '']),
      ...own,
      ['With us since', day(c.createdAt)] as [string, string],
    ].filter(([, v]) => v !== ''),
    consents: [consent('email', 'News by email'), consent('sms', 'News by text')],
    messages: messages
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, NEWEST)
      .map((m) => ({
        from: m.from === 'customer' ? 'you' : m.from === 'us' ? 'team' : 'ai',
        text: m.text.slice(0, 1000),
        at: m.at,
      })),
    ai: [...ai.values()].slice(0, NEWEST),
    letter: {
      title: letter.title,
      parts: [...letter.parts, { kind: 'note', text: letterNote(ctx, letter) }],
    },
  };
}

/** Before the pages go online: the letter in them has a number that is kept. */
export const keepPortalLetter = (ctx: Ctx): void => {
  if (portalAboutSettings(ctx).on) keepClientLetter(ctx);
};
