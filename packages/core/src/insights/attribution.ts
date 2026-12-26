import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { defaultCurrency, formatMoney } from '../revenue/money.js';
import { convertCents, MONEY_IN } from '../revenue/currency.js';
import { periodSchema, resolvePeriod, type Period } from './period.js';

/**
 * Which marketing brought in the money: every paid amount is credited to the touches
 * (campaign clicks, form sign-ups, email clicks, chats) that came before it. "first" gives
 * it all to the first touch, "last" to the last, "linear" shares it equally.
 */
export const ATTRIBUTION_MODELS = ['first', 'last', 'linear'] as const;
export type AttributionModel = (typeof ATTRIBUTION_MODELS)[number];

export interface Touch {
  source: string;
  campaign: string;
  at: string;
}

const optionsSchema = z
  .object({
    model: z.enum(ATTRIBUTION_MODELS).optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
  })
  .strict();

export type AttributionOptions = z.input<typeof optionsSchema> & z.input<typeof periodSchema>;

export interface AttributionRow {
  source: string;
  campaign: string;
  revenueCents: number;
  revenue: string;
  /** Payments this touch got some credit for. */
  payments: number;
  /** New contacts in the period whose first touch this was. */
  leads: number;
}

export interface AttributionReport {
  model: AttributionModel;
  currency: string;
  period: Period;
  rows: AttributionRow[];
  totalRevenueCents: number;
  totalLeads: number;
  /** Payments in currencies with no exchange rate, left out of the totals. */
  otherCurrencyPayments: number;
}

interface TouchRow {
  type: string;
  occurred_at: string;
  utm_source: string | null;
  utm_campaign: string | null;
  form_name: string | null;
  page: string | null;
  lead_form: string | null;
  subject: string | null;
}

/** Every marketing touch for a contact, oldest first. */
export function contactTouches(ctx: Ctx, contactId: string): Touch[] {
  const rows = ctx.db
    .prepare(
      `SELECT e.type, e.occurred_at,
         json_extract(e.properties, '$.utm.source') AS utm_source,
         json_extract(e.properties, '$.utm.campaign') AS utm_campaign,
         json_extract(e.properties, '$.formName') AS form_name,
         json_extract(e.properties, '$.page') AS page,
         json_extract(e.properties, '$.form') AS lead_form,
         m.subject
       FROM events e
       LEFT JOIN messages m ON e.type = 'email.clicked'
         AND m.id = json_extract(e.properties, '$.messageId')
       WHERE e.contact_id = ?
         AND e.type IN ('form.submitted', 'lead.received', 'email.clicked', 'chat.received', 'booking.created')
       ORDER BY e.occurred_at, e.id`,
    )
    .all(contactId) as TouchRow[];
  const touches = rows.map((r): Touch => {
    switch (r.type) {
      case 'form.submitted':
        return {
          source: r.utm_source ?? (r.page === null ? 'website' : 'landing page'),
          campaign: r.utm_campaign ?? r.page ?? r.form_name ?? '',
          at: r.occurred_at,
        };
      case 'lead.received':
        return {
          source: r.utm_source ?? 'lead form',
          campaign: r.utm_campaign ?? r.lead_form ?? '',
          at: r.occurred_at,
        };
      case 'email.clicked':
        return { source: 'email', campaign: r.subject ?? '', at: r.occurred_at };
      case 'chat.received':
        return { source: 'chat', campaign: '', at: r.occurred_at };
      default:
        return { source: 'booking', campaign: '', at: r.occurred_at };
    }
  });
  if (touches.length === 0) {
    const c = ctx.db
      .prepare('SELECT source, created_at FROM contacts WHERE id = ?')
      .get(contactId) as { source: string | null; created_at: string } | undefined;
    if (c !== undefined)
      touches.push({ source: c.source ?? 'unknown', campaign: '', at: c.created_at });
  }
  return touches;
}

/** Splits cents over n shares without losing a cent: the last share takes the remainder. */
function shares(cents: number, n: number): number[] {
  const each = Math.floor(cents / n);
  return Array.from({ length: n }, (_, i) => (i === n - 1 ? cents - each * (n - 1) : each));
}

export function attributeRevenue(ctx: Ctx, options: AttributionOptions = {}): AttributionReport {
  const { period: periodName, from, to, ...rest } = options;
  const o = parseInput(optionsSchema, rest, 'attribution options');
  const period = resolvePeriod(ctx, { period: periodName, from, to }, 'last_90_days');
  const model = o.model ?? 'first';
  const currency = o.currency ?? defaultCurrency(ctx);
  const rows = new Map<string, AttributionRow>();
  const row = (t: Touch) => {
    const key = `${t.source}\u0000${t.campaign}`;
    let r = rows.get(key);
    if (r === undefined) {
      r = {
        source: t.source,
        campaign: t.campaign,
        revenueCents: 0,
        revenue: '',
        payments: 0,
        leads: 0,
      };
      rows.set(key, r);
    }
    return r;
  };
  const touchCache = new Map<string, Touch[]>();
  const touchesOf = (id: string) => {
    let t = touchCache.get(id);
    if (t === undefined) {
      t = contactTouches(ctx, id);
      touchCache.set(id, t);
    }
    return t;
  };

  const payments = ctx.db
    .prepare(
      `SELECT p.kept AS amount_cents, p.paid_at, p.currency, p.contact_id
       FROM ${MONEY_IN} p WHERE p.paid_at >= ? AND p.paid_at < ? ORDER BY p.paid_at`,
    )
    .all(period.start, period.end) as {
    amount_cents: number;
    paid_at: string;
    currency: string;
    contact_id: string | null;
  }[];
  let total = 0;
  let other = 0;
  for (const p of payments) {
    // Converted at the rate on the day it was paid.
    const cents = convertCents(ctx, p.amount_cents, p.currency, currency, p.paid_at.slice(0, 10));
    if (cents === null) {
      other++;
      continue;
    }
    total += cents;
    const all = p.contact_id === null ? [] : touchesOf(p.contact_id);
    const before = all.filter((t) => t.at <= p.paid_at);
    const touches = before.length > 0 ? before : all.slice(0, 1);
    const credited: Touch[] =
      touches.length === 0
        ? [{ source: 'unknown', campaign: '', at: p.paid_at }]
        : model === 'first'
          ? touches.slice(0, 1)
          : model === 'last'
            ? touches.slice(-1)
            : touches;
    const split = shares(cents, credited.length);
    const seen = new Set<AttributionRow>();
    credited.forEach((t, i) => {
      const r = row(t);
      r.revenueCents += split[i] ?? 0;
      seen.add(r);
    });
    for (const r of seen) r.payments++;
  }

  const newContacts = ctx.db
    .prepare(
      'SELECT id FROM contacts WHERE created_at >= ? AND created_at < ? AND archived_at IS NULL',
    )
    .all(period.start, period.end) as { id: string }[];
  for (const c of newContacts) {
    const first = touchesOf(c.id)[0];
    if (first !== undefined) row(first).leads++;
  }

  const list = [...rows.values()]
    .map((r) => ({ ...r, revenue: formatMoney(r.revenueCents, currency) }))
    .sort(
      (a, b) =>
        b.revenueCents - a.revenueCents ||
        b.leads - a.leads ||
        a.source.localeCompare(b.source) ||
        a.campaign.localeCompare(b.campaign),
    );
  return {
    model,
    currency,
    period,
    rows: list,
    totalRevenueCents: total,
    totalLeads: newContacts.length,
    otherCurrencyPayments: other,
  };
}
