import { SamError } from '../errors.js';
import { companyTotalsSql, moneyTextSql } from './companyTotals.js';
import type { Ctx } from './context.js';
import { listCustomFields, type ObjectType } from './customFields.js';
import { getSegment, segmentMembers } from './segments.js';
import { DEAL_DAY, convertedSql } from '../revenue/currency.js';
import { defaultCurrency } from '../revenue/money.js';

/**
 * Exports records to a CSV file that opens in Excel, Numbers or Google Sheets (like
 * HubSpot's and Salesforce's record exports): contacts (all, or one saved list),
 * companies or deals, with their custom fields. Archived records are left out.
 */
export const EXPORT_KINDS = ['contacts', 'companies', 'deals'] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];

const MAX_ROWS = 100_000;

/** One CSV cell; cells that a spreadsheet would read as a formula are made plain text. */
function cell(v: string | number | boolean | null | undefined): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

const TOTALS = companyTotalsSql('c.id');

const SQL: Record<ExportKind, { columns: [string, string][]; from: string }> = {
  contacts: {
    columns: [
      ['Email', 'c.email'],
      ['First name', 'c.first_name'],
      ['Last name', 'c.last_name'],
      ['Phone', 'c.phone'],
      ['Company', 'co.name'],
      ['Stage', 'c.lifecycle_stage'],
      ['Source', 'c.source'],
      ['Owner', 'u.name'],
      ['Added', 'c.created_at'],
    ],
    from: `contacts c LEFT JOIN companies co ON co.id = c.company_id
           LEFT JOIN users u ON u.id = c.owner_id WHERE c.archived_at IS NULL`,
  },
  companies: {
    columns: [
      ['Name', 'c.name'],
      ['Website', 'c.domain'],
      ['Industry', 'c.industry'],
      ['Owner', 'u.name'],
      ['Added', 'c.created_at'],
      ['Contacts', TOTALS.contacts],
      ['Open deals', moneyTextSql(TOTALS.openDealCents)],
      ['Won', moneyTextSql(TOTALS.wonCents)],
      ['Open tickets', TOTALS.openTickets],
      ['Last activity', TOTALS.lastActivityAt],
    ],
    from: `companies c LEFT JOIN users u ON u.id = c.owner_id WHERE c.archived_at IS NULL`,
  },
  deals: {
    columns: [
      ['Deal', 'c.name'],
      ['Pipeline', 'p.name'],
      ['Stage', 's.name'],
      ['Amount', "printf('%.2f', c.amount_cents / 100.0)"],
      ['Currency', 'c.currency'],
      [
        'Contact',
        "coalesce(nullif(trim(coalesce(ct.first_name, '') || ' ' || coalesce(ct.last_name, '')), ''), ct.email)",
      ],
      ['Company', 'co.name'],
      ['Close date', 'c.close_date'],
      ['Owner', 'u.name'],
      ['Added', 'c.created_at'],
    ],
    from: `deals c JOIN pipelines p ON p.id = c.pipeline_id JOIN pipeline_stages s ON s.id = c.stage_id
           LEFT JOIN contacts ct ON ct.id = c.contact_id LEFT JOIN companies co ON co.id = c.company_id
           LEFT JOIN users u ON u.id = c.owner_id WHERE c.archived_at IS NULL`,
  },
};

const OBJECT: Record<ExportKind, ObjectType> = {
  contacts: 'contact',
  companies: 'company',
  deals: 'deal',
};

export function exportCsv(
  ctx: Ctx,
  kind: ExportKind,
  options: { segmentId?: string } = {},
): { filename: string; csv: string; rows: number } {
  if (!EXPORT_KINDS.includes(kind)) throw new SamError('VALIDATION', `Can't export ${kind}`);
  if (options.segmentId !== undefined && kind !== 'contacts') {
    throw new SamError('VALIDATION', 'Only contacts can be exported by list');
  }
  const spec = SQL[kind];
  const home = defaultCurrency(ctx);
  // Deals also get their amount in the home currency (blank when there's no exchange rate).
  const columns: [string, string][] =
    kind === 'deals'
      ? [
          ...spec.columns,
          [
            `Amount (${home})`,
            `(SELECT printf('%.2f', v / 100.0) FROM
              (SELECT ${convertedSql(ctx, 'c.amount_cents', 'c.currency', DEAL_DAY('c'))} AS v)
              WHERE v IS NOT NULL)`,
          ],
        ]
      : spec.columns;
  const customs = listCustomFields(ctx, OBJECT[kind]);
  let only: Set<string> | null = null;
  let name: string = kind;
  if (options.segmentId !== undefined) {
    const seg = getSegment(ctx, options.segmentId);
    name = `contacts-${
      seg.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'list'
    }`;
    only = new Set();
    let after: string | undefined;
    do {
      const page = segmentMembers(ctx, seg.id, {
        limit: 500,
        ...(after === undefined ? {} : { after }),
      });
      for (const c of page.items) only.add(c.id);
      after = page.nextCursor ?? undefined;
    } while (after !== undefined && only.size < MAX_ROWS);
  }
  const rows = ctx.db
    .prepare(
      `SELECT c.id AS _id, c.custom AS _custom, ${columns.map(([, sql], i) => `${sql} AS c${String(i)}`).join(', ')}
       FROM ${spec.from} ORDER BY c.created_at, c.id LIMIT ${String(MAX_ROWS)}`,
    )
    .all() as Record<string, unknown>[];
  const header = [...columns.map(([label]) => label), ...customs.map((f) => f.label)];
  const lines = [header.map(cell).join(',')];
  let count = 0;
  for (const r of rows) {
    if (only !== null && !only.has(r._id as string)) continue;
    const custom = JSON.parse(r._custom as string) as Record<string, string | number | boolean>;
    lines.push(
      [
        ...columns.map((_, i) => r[`c${String(i)}`] as string | number | null),
        ...customs.map((f) => custom[f.key]),
      ]
        .map(cell)
        .join(','),
    );
    count += 1;
  }
  const day = ctx.now().toISOString().slice(0, 10);
  // The byte-order mark makes Excel read the file as UTF-8 (names with accents stay right).
  return { filename: `${name}-${day}.csv`, csv: `\uFEFF${lines.join('\r\n')}\r\n`, rows: count };
}
