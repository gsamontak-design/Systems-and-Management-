import { z } from 'zod';
import type { Ctx } from './context.js';
import { parseInput } from './validation.js';

/**
 * Totals for a company, worked out live (like HubSpot's rollup properties): how many people
 * work there, the value of its open and won deals per currency, its open tickets and when
 * anything last happened with it or its people. Archived contacts and deals are left out.
 */
export interface CompanyTotals {
  contacts: number;
  /** Value of open deals, per currency code, in cents. */
  openDealCents: Record<string, number>;
  /** Value of won deals, per currency code, in cents. */
  wonCents: Record<string, number>;
  openTickets: number;
  /** The newest timeline event of the company or anyone at it, or null. */
  lastActivityAt: string | null;
}

/** Deal value per currency for one outcome, as a JSON object of cents. */
const dealValue = (id: string, outcome: 'open' | 'won') =>
  `(SELECT json_group_object(currency, total) FROM (
     SELECT d.currency, SUM(coalesce(d.amount_cents, 0)) AS total
     FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id
     WHERE d.company_id = ${id} AND d.archived_at IS NULL AND s.outcome = '${outcome}'
     GROUP BY d.currency))`;

/** The SQL for each total, for the company whose id is the SQL expression `id`. */
export function companyTotalsSql(id: string): Record<keyof CompanyTotals, string> {
  return {
    contacts: `(SELECT COUNT(*) FROM contacts x WHERE x.company_id = ${id} AND x.archived_at IS NULL)`,
    openDealCents: dealValue(id, 'open'),
    wonCents: dealValue(id, 'won'),
    openTickets: `(SELECT COUNT(*) FROM tickets t WHERE t.company_id = ${id}
      AND t.status IN ('new', 'open', 'pending'))`,
    lastActivityAt: `nullif(max(
      coalesce((SELECT MAX(e.occurred_at) FROM events e WHERE e.company_id = ${id}), ''),
      coalesce((SELECT MAX(e.occurred_at) FROM events e
        WHERE e.contact_id IN (SELECT x.id FROM contacts x WHERE x.company_id = ${id})), '')), '')`,
  };
}

/** Money per currency as spreadsheet text, e.g. "EUR 20.00; USD 1500.00". */
export function moneyTextSql(json: string): string {
  return `(SELECT group_concat(key || ' ' || printf('%.2f', value / 100.0), '; ') FROM json_each(${json}))`;
}

const idsSchema = z.array(z.string().min(1).max(100)).max(500);

/** Totals for each of the given companies, by company id (unknown ids are left out). */
export function companyTotals(ctx: Ctx, companyIds: string[]): Record<string, CompanyTotals> {
  const ids = parseInput(idsSchema, companyIds, 'company ids');
  if (ids.length === 0) return {};
  const sql = companyTotalsSql('co.id');
  const rows = ctx.db
    .prepare(
      `SELECT co.id, ${Object.entries(sql)
        .map(([k, v]) => `${v} AS ${k}`)
        .join(', ')}
       FROM companies co WHERE co.id IN (${ids.map(() => '?').join(', ')})`,
    )
    .all(...ids) as (Omit<CompanyTotals, 'openDealCents' | 'wonCents'> & {
    id: string;
    openDealCents: string;
    wonCents: string;
  })[];
  return Object.fromEntries(
    rows.map(({ id, openDealCents, wonCents, ...rest }) => [
      id,
      {
        ...rest,
        openDealCents: JSON.parse(openDealCents) as Record<string, number>,
        wonCents: JSON.parse(wonCents) as Record<string, number>,
      },
    ]),
  );
}
