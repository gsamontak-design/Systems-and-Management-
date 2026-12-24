import { z } from 'zod';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { MONEY_IN } from '../revenue/currency.js';
import { audit } from '../team/audit.js';
import { csvCell } from '../util/csv.js';
import { adBlocker, consentCoversAds, LEFT_OUT, type LeftOut } from './adLists.js';

/**
 * Which clicks on Google ads became customers, as the file Google Ads imports ("conversions from
 * clicks", support.google.com/google-ads/answer/7014069). It holds no names or addresses: the
 * click's own id, when they became a customer and for how much. Only people who may be in an
 * advertising list are in it, and SAM uploads nothing.
 */
interface Win {
  contactId: string;
  click: string;
  at: string;
  cents: number;
  currency: string;
}

/** Everyone's first won deal or payment after their last click before it. */
function wins(ctx: Ctx): Win[] {
  return ctx.db
    .prepare(
      `WITH won AS (
         SELECT d.contact_id, coalesce(d.closed_at, d.updated_at) AS at, d.amount_cents AS cents, d.currency
           FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id
           WHERE s.outcome = 'won' AND d.archived_at IS NULL AND d.amount_cents > 0
         UNION ALL SELECT contact_id, paid_at, kept, currency FROM ${MONEY_IN} WHERE kept > 0
       ), clicks AS (
         SELECT contact_id, occurred_at AS at, json_extract(properties, '$.gclid') AS click
           FROM events WHERE type = 'form.submitted' AND contact_id IS NOT NULL
             AND json_extract(properties, '$.gclid') IS NOT NULL
       ), pairs AS (
         SELECT w.*, c.click, row_number() OVER (PARTITION BY w.contact_id ORDER BY w.at, c.at DESC) AS nth
           FROM won w JOIN clicks c ON c.contact_id = w.contact_id AND c.at <= w.at
       )
       SELECT contact_id AS contactId, click, at, cents, currency FROM pairs WHERE nth = 1 ORDER BY at`,
    )
    .all() as Win[];
}

export interface AdCustomersCheck {
  customers: number;
  leftOut: { why: string; people: number }[];
}

function collect(ctx: Ctx): { rows: Win[]; check: AdCustomersCheck } {
  const covered = consentCoversAds(ctx) !== null;
  const why = new Map<LeftOut, number>();
  const rows = wins(ctx).filter((w) => {
    const no = adBlocker(ctx, getContact(ctx, w.contactId), covered);
    if (no !== null) why.set(no, (why.get(no) ?? 0) + 1);
    return no === null;
  });
  return {
    rows,
    check: {
      customers: rows.length,
      leftOut: [...why].map(([k, people]) => ({ why: LEFT_OUT[k], people })),
    },
  };
}

/** How many customers would be in the file, and who not and why. */
export const checkAdCustomers = (ctx: Ctx): AdCustomersCheck => collect(ctx).check;

export function exportAdCustomers(
  ctx: Ctx,
  conversionName: unknown,
): { name: string; csv: string; check: AdCustomersCheck } {
  const name = parseInput(
    z.string().trim().min(1, 'type the name your conversion has in Google Ads').max(100),
    conversionName,
    'conversion name',
  );
  const { rows, check } = collect(ctx);
  if (rows.length === 0) {
    throw new SamError('CONFLICT', 'Nobody may be in the file yet, so none was made');
  }
  const csv = [
    ['Google Click ID', 'Conversion Name', 'Conversion Time', 'Conversion Value', 'Conversion Currency'], // prettier-ignore
    ...rows.map((w) => [
      w.click,
      name,
      `${w.at.slice(0, 19).replace('T', ' ')}+0000`,
      (w.cents / 100).toFixed(2),
      w.currency,
    ]),
  ]
    .map((r) => `${r.map(csvCell).join(',')}\r\n`)
    .join('');
  audit(ctx, {
    action: 'ad_customers.exported',
    summary: `Made a file for Google Ads with ${String(rows.length)} ${rows.length === 1 ? 'click' : 'clicks'} that became customers`,
    details: { conversion: name, ...check },
  });
  return { name: `google-customers-${timestamp(ctx).slice(0, 10)}.csv`, csv, check };
}
