import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import type { SamEvent } from '../events/events.js';
import { BRANCH_OPS, caseMatches } from './branch.js';

/**
 * Narrowing down what starts an automation: only when a detail of what happened fits ("the
 * page address contains /prices"), and only once it has happened often enough ("3 times
 * within 7 days").
 */
export const eventRules = z
  .array(
    z
      .object({
        /** A detail of what happened, such as "url" or "answers.budget". */
        field: z
          .string()
          .trim()
          .regex(/^[A-Za-z][\w-]*(\.[\w-]+){0,3}$/, 'is a detail such as "url"'),
        op: z.enum(BRANCH_OPS),
        compare: z.string().trim().max(200).optional(),
      })
      .strict(),
  )
  .min(1)
  .max(5);

export const eventCount = z
  .object({
    times: z.number().int().min(2).max(100),
    withinDays: z.number().int().min(1).max(365),
  })
  .strict();

function detail(properties: Record<string, unknown>, field: string): string {
  let value: unknown = properties;
  for (const part of field.split('.')) {
    value =
      typeof value === 'object' && value !== null
        ? (value as Record<string, unknown>)[part]
        : undefined;
  }
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : '';
}

export const rulesFit = (
  rules: z.output<typeof eventRules> | undefined,
  properties: Record<string, unknown>,
): boolean => (rules ?? []).every((r) => caseMatches(detail(properties, r.field), r));

/** Whether the contact did this (as far as `fits` goes) often enough, this time included. */
export function oftenEnough(
  ctx: Ctx,
  count: z.output<typeof eventCount> | undefined,
  event: SamEvent,
  fits: (e: Pick<SamEvent, 'type' | 'properties'>) => boolean,
): boolean {
  if (count === undefined) return true;
  const since = new Date(
    new Date(event.occurredAt).getTime() - count.withinDays * 86_400_000,
  ).toISOString();
  const rows = ctx.db
    .prepare(
      `SELECT type, properties FROM events WHERE contact_id = ? AND occurred_at > ? AND occurred_at <= ?
       ORDER BY occurred_at DESC`,
    )
    .iterate(event.contactId, since, event.occurredAt) as IterableIterator<{
    type: string;
    properties: string;
  }>;
  let seen = 0;
  for (const r of rows) {
    if (fits({ type: r.type, properties: JSON.parse(r.properties) as Record<string, unknown> })) {
      seen += 1;
    }
    if (seen >= count.times) return true;
  }
  return false;
}

/** Details of what happened that SAM always records, for the list to choose from. */
const DETAILS: Record<string, string[]> = {
  'page.viewed': ['url', 'title'],
  'company.signal': ['kind', 'says', 'company'],
  'email.clicked': ['url', 'subject'],
  'email.opened': ['subject'],
  'email.replied': ['subject', 'text'],
  'sms.received': ['text'],
  'facebook.received': ['text'],
  'facebook.commented': ['text'],
  'instagram.received': ['text'],
  'instagram.commented': ['text'],
  'telegram.received': ['text'],
  'lead.received': ['form', 'campaign'],
  'chat.received': ['text'],
  'order.created': ['total', 'currency'],
  'quote.accepted': ['total', 'currency'],
  'invoice.paid': ['total', 'currency'],
  'payment.refunded': ['amount'],
  'survey.answered': ['score', 'comment'],
  'call.logged': ['outcome'],
  'contact.score_changed': ['to', 'from'],
  'discord.message': ['text', 'channel', 'author'],
  'live.message': ['link'],
  'shop.order_placed': ['total', 'currency', 'shop', 'items'],
  'shop.order_refunded': ['amount', 'currency', 'shop'],
  'shop.basket_left': ['total', 'currency', 'shop', 'items'],
};

/** The details an automation can go by for a kind of activity: the usual ones and those seen. */
export function eventDetails(ctx: Ctx, type: string): string[] {
  const found = new Set(Object.hasOwn(DETAILS, type) ? DETAILS[type] : []);
  const rows = ctx.db
    .prepare('SELECT properties FROM events WHERE type = ? ORDER BY id DESC LIMIT 50')
    .pluck()
    .all(type) as string[];
  const add = (value: unknown, path: string, depth: number): void => {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      if (depth > 2) return;
      for (const [k, v] of Object.entries(value)) {
        if (/^[A-Za-z][\w-]*$/.test(k)) add(v, path === '' ? k : `${path}.${k}`, depth + 1);
      }
    } else if (path !== '' && value !== null && !/Ids?$|^id$/.test(path)) found.add(path);
  };
  for (const r of rows) add(JSON.parse(r), '', 0);
  return [...found].slice(0, 40);
}
