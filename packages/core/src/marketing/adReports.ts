import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { convertCents, DEAL_DAY, MONEY_IN, toHomeCents } from '../revenue/currency.js';
import { addDays, businessToday, formatDate } from '../revenue/documents.js';
import { currencyInput, formatMoney } from '../revenue/money.js';
import { bankDay } from '../util/bankDay.js';
import { detectDelimiter, parseCsv } from '../util/csv.js';
import { AD_COMPANIES, getAdPlan, listAdPlans, type AdCompanyKey, type AdPlan } from './ads.js';
import { updateCampaign } from './campaigns.js';

/**
 * What ads cost and what came of it. The cost is read from the report file each ad company lets
 * its customers download; leads, customers and money are SAM's own records of the people who
 * came through the campaign's link.
 */
const ROLES = ['campaign', 'cost', 'clicks', 'day', 'from', 'until', 'currency'] as const;
type Role = (typeof ROLES)[number];
type Columns = Record<Role, number | null>;

/** What the companies call each column, without what stands in brackets. */
const NAMES: Record<Role, readonly string[]> = {
  campaign: ['campaign name', 'campaign'],
  cost: ['cost', 'spend', 'amount spent', 'total spent', 'total spend', 'spent'],
  clicks: ['link clicks', 'clicks'],
  day: ['day', 'date', 'gregorian date'],
  from: ['reporting starts'],
  until: ['reporting ends'],
  currency: ['currency code', 'currency', 'account currency'],
};

const plain = (h: string) =>
  h
    .toLowerCase()
    .replace(/\(.*?\)/g, '')
    .replace(/[\s_]+/g, ' ')
    .trim();

function guessColumns(head: readonly string[]): Columns {
  const names = head.map(plain);
  const find = (role: Role) => {
    for (const n of NAMES[role]) {
      const at = names.indexOf(n);
      if (at !== -1) return at;
    }
    return null;
  };
  return Object.fromEntries(ROLES.map((r) => [r, find(r)])) as Columns;
}

/** The text of a report: some companies write it in UTF-16. */
function textOf(data: string): string {
  const bytes = Buffer.from(data, 'base64');
  const [a, b] = bytes;
  const kind = a === 0xff && b === 0xfe ? 'utf-16le' : a === 0xfe && b === 0xff ? 'utf-16be' : 'utf-8'; // prettier-ignore
  const text = new TextDecoder(kind).decode(bytes);
  if (text.includes('\0')) {
    throw new SamError(
      'VALIDATION',
      'This is not a CSV file. Download the report as CSV, not Excel.',
    );
  }
  return text;
}

const HEAD_WITHIN = 20;

/** Splits the file into the lines above the table, the column names and the rows. */
function tableOf(text: string): { above: string; head: string[]; rows: string[][] } {
  const first = text.split(/\r?\n/, HEAD_WITHIN);
  // A title above the table has no separators, so the fullest line decides which one it is.
  const widest = first.reduce((x, y) => {
    const width = (l: string) => l.split(detectDelimiter(l)).length;
    return width(y) > width(x) ? y : x;
  }, '');
  const table = parseCsv(text, detectDelimiter(widest));
  const known = (r: string[]) => Object.values(guessColumns(r)).filter((c) => c !== null).length;
  const start = table.slice(0, HEAD_WITHIN);
  let at = start.findIndex((r) => known(r) >= 2);
  if (at === -1) at = start.findIndex((r) => r.filter((c) => c.trim() !== '').length >= 3);
  const head = table[at];
  if (head === undefined || table.length <= at + 1) {
    throw new SamError('VALIDATION', 'SAM found no table with campaigns in this file');
  }
  return {
    above: table
      .slice(0, at)
      .map((r) => r.join(' '))
      .join('\n'),
    head: head.map((h, i) => (h.trim() === '' ? `Column ${String(i + 1)}` : h.trim())),
    rows: table.slice(at + 1),
  };
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WORD_DAY =
  /^(?:([a-z]{3})[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})|(\d{1,2}) ([a-z]{3})[a-z]*\.?,? (\d{4}))$/i;

/** One day as a report writes it: with numbers, or with the English name of the month. */
function reportDay(written: string, order: 'dmy' | 'mdy'): string | null {
  const w = WORD_DAY.exec(written.trim());
  if (w === null) return bankDay(written, order);
  const month = MONTHS.indexOf((w[1] ?? w[5] ?? '').toLowerCase()) + 1;
  const two = (n: string | number | undefined) => String(n).padStart(2, '0');
  return bankDay(`${w[3] ?? w[6] ?? ''}-${two(month)}-${two(w[2] ?? w[4])}`, order);
}

const DAYS = String.raw`(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|[A-Za-z]{3,9}\.? \d{1,2},? \d{4}|\d{1,2} [A-Za-z]{3,9}\.?,? \d{4})`;
const RANGE = new RegExp(String.raw`(${DAYS})\s*(?:-|–|—|to)\s*(${DAYS})`);

/** Which comes first in dates like 3/12/2026, or null when nothing in the file tells. */
function orderOf(days: readonly string[]): 'dmy' | 'mdy' | null {
  let unsure = false;
  for (const d of days) {
    const m = /^\s*(\d{1,2})[/.-](\d{1,2})[/.-]\d{2,4}/.exec(d);
    if (m === null) continue;
    if (Number(m[1]) > 12) return 'dmy';
    if (Number(m[2]) > 12) return 'mdy';
    if (m[1] !== m[2]) unsure = true;
  }
  return unsure ? null : 'dmy';
}

/** Whether 1,234 is a thousand or a bit more than one, or null when nothing tells. */
function decimalOf(amounts: readonly string[]): '.' | ',' | null {
  let unsure = false;
  for (const a of amounts) {
    const n = a.replace(/[^\d.,]/g, '').replace(/[.,]$/, '');
    const marks = n.replace(/\d/g, '');
    const last = marks.at(-1);
    if (last === undefined) continue;
    const other = last === '.' ? ',' : '.';
    if (marks.includes(other)) return last as '.' | ',';
    if (marks.length > 1) return other;
    if (n.length - n.indexOf(last) !== 4 || n.startsWith(`0${last}`)) return last as '.' | ',';
    unsure = true;
  }
  return unsure ? null : '.';
}

function numberOf(written: string, decimal: '.' | ','): number | null {
  const bare = written.replace(/[^\d.,-]/g, '').replaceAll(decimal === '.' ? ',' : '.', '');
  const n = bare.replace(',', '.');
  return /^\d+(\.\d+)?$/.test(n) ? Number(n) : null;
}

const NOTHING = /^\s*(?:-{0,2}|—|n\/a)\s*$/i;
const TOTAL = /^\s*total(?:\s*$|\s*[:-]| for )/i;

const column = z.number().int().min(0).max(500).nullable();
const readSchema = z
  .object({
    service: z.enum(Object.keys(AD_COMPANIES) as [AdCompanyKey, ...AdCompanyKey[]]),
    data: z
      .string()
      .min(1, 'the file is empty')
      .regex(/^[A-Za-z0-9+/]*={0,2}$/, 'is not a file'),
    /** What the person said where the file does not tell. */
    columns: z.partialRecord(z.enum(ROLES), column).default({}),
    order: z.enum(['dmy', 'mdy']).optional(),
    decimal: z.enum(['.', ',']).optional(),
    currency: currencyInput.optional(),
    from: z.iso.date().optional(),
    until: z.iso.date().optional(),
    /** Which plan a campaign in the file is; an empty one is left out. */
    match: z.record(z.string(), z.string()).default({}),
  })
  .strict();
export type AdReportInput = z.input<typeof readSchema>;

type Need = 'campaign' | 'cost' | 'order' | 'decimal' | 'currency' | 'dates';

export interface AdReportRead {
  headings: string[];
  sample: string[][];
  columns: Columns;
  order: 'dmy' | 'mdy' | null;
  decimal: '.' | ',' | null;
  /** What SAM must be told before it can count. */
  needs: Need[];
  from: string | null;
  until: string | null;
  campaigns: {
    name: string;
    planId: string | null;
    costs: { currency: string; cents: number }[];
    clicks: number;
  }[];
  /** Rows with a campaign whose cost or date could not be read. */
  unread: number;
}

interface Cost {
  campaign: string;
  from: string;
  until: string;
  currency: string;
  cents: number;
  clicks: number;
}

function read(ctx: Ctx, input: AdReportInput): { seen: AdReportRead; costs: Cost[] } {
  const v = parseInput(readSchema, input, 'report');
  const { above, head, rows } = tableOf(textOf(v.data));
  const columns: Columns = { ...guessColumns(head), ...v.columns };
  const cell = (r: string[], role: Role) => {
    const at = columns[role];
    return at === null ? '' : (r[at] ?? '').trim();
  };
  const real = rows.filter((r) => {
    const name = cell(r, 'campaign');
    return !NOTHING.test(name) && !TOTAL.test(name);
  });

  const range = RANGE.exec(above);
  const dated = columns.day !== null || (columns.from !== null && columns.until !== null);
  const days = dated
    ? real.flatMap((r) => [cell(r, 'day'), cell(r, 'from'), cell(r, 'until')])
    : (range?.slice(1, 3) ?? []);
  const order = v.order ?? orderOf(days);
  const decimal = v.decimal ?? decimalOf(real.map((r) => cell(r, 'cost')));
  const typed = v.from !== undefined && v.until !== undefined ? [v.from, v.until] : null;
  const whole = typed ?? (range?.slice(1, 3).map((d) => reportDay(d, order ?? 'dmy')) as [string | null, string | null] | undefined); // prettier-ignore
  const inHead =
    columns.cost === null ? undefined : /\(([A-Z]{3})\)/.exec(head[columns.cost] ?? '')?.[1];
  const currencyOf = (r: string[]) => {
    const own = cell(r, 'currency').toUpperCase();
    return /^[A-Z]{3}$/.test(own) ? own : (inHead ?? v.currency);
  };

  const needs: Need[] = [];
  if (columns.campaign === null) needs.push('campaign');
  if (columns.cost === null) needs.push('cost');
  if (needs.length === 0) {
    if (order === null) needs.push('order');
    if (decimal === null) needs.push('decimal');
    if (real.some((r) => currencyOf(r) === undefined)) needs.push('currency');
    if (!dated && (whole?.[0] == null || whole[1] == null)) needs.push('dates');
  }

  const costs: Cost[] = [];
  let unread = 0;
  if (needs.length === 0) {
    for (const r of real) {
      const from = !dated ? whole?.[0] : reportDay(cell(r, columns.day === null ? 'from' : 'day'), order ?? 'dmy'); // prettier-ignore
      const until = !dated ? whole?.[1] : columns.day === null ? reportDay(cell(r, 'until'), order ?? 'dmy') : from; // prettier-ignore
      const spent = cell(r, 'cost');
      const cost = NOTHING.test(spent) ? 0 : numberOf(spent, decimal ?? '.');
      const clicks = numberOf(cell(r, 'clicks'), decimal ?? '.') ?? 0;
      if (from == null || until == null || until < from || cost === null) {
        unread += 1;
        continue;
      }
      costs.push({
        campaign: cell(r, 'campaign'),
        from,
        until,
        currency: currencyOf(r) ?? '',
        cents: Math.round(cost * 100),
        clicks: Math.round(clicks),
      });
    }
  }
  const from = costs.map((c) => c.from).sort()[0] ?? null;
  const until =
    costs
      .map((c) => c.until)
      .sort()
      .at(-1) ?? null;
  // A day ahead is allowed: the ad account can be in another time zone.
  if (until !== null && until > addDays(businessToday(ctx), 1)) {
    throw new SamError(
      'VALIDATION',
      `This report would end on ${formatDate(until)}, which is still to come. Check the dates, and whether the day or the month comes first.`,
    );
  }

  const plans = listAdPlans(ctx).filter((p) => p.service === v.service);
  const byName = new Map<string, AdReportRead['campaigns'][number]>();
  for (const c of costs) {
    let row = byName.get(c.campaign);
    if (row === undefined) {
      const said = v.match[c.campaign];
      const plan =
        said === undefined
          ? plans.find((p) => [p.name, p.tag, ...p.reportNames].includes(c.campaign))
          : plans.find((p) => p.id === said);
      row = { name: c.campaign, planId: plan?.id ?? null, costs: [], clicks: 0 };
      byName.set(c.campaign, row);
    }
    row.clicks += c.clicks;
    const sum = row.costs.find((x) => x.currency === c.currency);
    if (sum === undefined) row.costs.push({ currency: c.currency, cents: c.cents });
    else sum.cents += c.cents;
  }
  return {
    seen: {
      headings: head,
      sample: rows.slice(0, 3),
      ...{ columns, order, decimal, needs, from, until, unread },
      campaigns: [...byName.values()],
    },
    costs,
  };
}

/** What SAM reads in a report, and what it has to ask. Nothing is saved. */
export const readAdReport = (ctx: Ctx, input: AdReportInput): AdReportRead => read(ctx, input).seen;

/**
 * Saves what a report says. The same days read again, in the same or a newer file, take the
 * place of what was there, so nothing counts twice.
 */
export function saveAdReport(
  ctx: Ctx,
  input: AdReportInput,
): { campaigns: number; from: string; until: string } {
  const { seen, costs } = read(ctx, input);
  const { from, until } = seen;
  const byPlan = new Map<string, Set<string>>();
  for (const { planId, name } of seen.campaigns) {
    if (planId !== null) byPlan.set(planId, (byPlan.get(planId) ?? new Set()).add(name));
  }
  if (seen.needs.length > 0) {
    throw new SamError('CONFLICT', 'Answer the questions about this report first');
  }
  if (from === null || until === null || byPlan.size === 0) {
    throw new SamError('CONFLICT', 'Say which of your campaigns the report is about first');
  }
  ctx.db.transaction(() => {
    for (const [planId, mine] of byPlan) {
      const plan = getAdPlan(ctx, planId);
      ctx.db
        .prepare('DELETE FROM ad_costs WHERE plan_id = ? AND from_on >= ? AND until_on <= ?')
        .run(planId, from, until);
      const half = ctx.db
        .prepare(
          'SELECT from_on, until_on FROM ad_costs WHERE plan_id = ? AND from_on <= ? AND until_on >= ?',
        )
        .get(planId, until, from) as { from_on: string; until_on: string } | undefined;
      if (half !== undefined) {
        throw new SamError(
          'CONFLICT',
          `“${plan.name}” already has one sum for ${formatDate(half.from_on)} to ${formatDate(half.until_on)}, and this report covers only some of those days. Download a report that covers all of them.`,
        );
      }
      const put = ctx.db.prepare(
        `INSERT INTO ad_costs (plan_id, from_on, until_on, currency, cost_cents, clicks) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET cost_cents = cost_cents + excluded.cost_cents,
           clicks = clicks + excluded.clicks`,
      );
      for (const c of costs) {
        if (mine.has(c.campaign)) {
          put.run(planId, c.from, c.until, c.currency, c.cents, c.clicks);
        }
      }
      ctx.db
        .prepare('UPDATE ad_plans SET report_names = ? WHERE id = ?')
        .run(JSON.stringify([...new Set([...plan.reportNames, ...mine])]), planId);
      // The campaign's own cost, in the home currency, for the reports that use it.
      const home = costRows(ctx, planId).map((r) =>
        toHomeCents(ctx, r.cost_cents, r.currency, r.from_on),
      );
      if (home.every((n) => n !== null)) {
        updateCampaign(ctx, plan.campaignId, { costCents: home.reduce((a, b) => a + b, 0) });
      }
      for (const w of adResults(ctx, planId).warnings) {
        recordEvent(ctx, {
          type: 'ads.warning',
          anonymousId: `ad:${planId}`,
          source: 'system',
          properties: { name: plan.name, says: w.text },
          idempotencyKey: `ad:${planId}:${w.kind}`,
        });
      }
    }
  })();
  return { campaigns: byPlan.size, from, until };
}

interface CostRow {
  from_on: string;
  until_on: string;
  currency: string;
  cost_cents: number;
  clicks: number;
}
const costRows = (ctx: Ctx, planId: string) =>
  ctx.db
    .prepare('SELECT * FROM ad_costs WHERE plan_id = ? ORDER BY from_on, until_on, currency')
    .all(planId) as CostRow[];

export interface AdResults {
  currency: string;
  /** The days the reports read so far cover, or null when none was read. */
  from: string | null;
  until: string | null;
  costCents: number;
  clicks: number;
  leads: number;
  customers: number;
  wonCents: number;
  /** Null without leads, or without a cost. */
  costPerLeadCents: number | null;
  /** (won − cost) / cost in percent; null without a cost. */
  returnPercent: number | null;
  /** Currencies without an exchange rate: their amounts are in none of the sums. */
  leftOut: string[];
  warnings: { kind: 'over' | 'no_lead'; text: string }[];
}

/** Everyone who got in touch through the campaign's link, from their first time on. */
const LEADS = `SELECT contact_id, min(occurred_at) AS at FROM events
  WHERE type IN ('form.submitted', 'lead.received') AND contact_id IS NOT NULL
    AND json_extract(properties, '$.utm.campaign') = @tag GROUP BY contact_id`;

/** What an ad campaign cost and brought, in the currency of its plan. */
export function adResults(ctx: Ctx, planId: string): AdResults {
  const plan: AdPlan = getAdPlan(ctx, planId);
  const leftOut = new Set<string>();
  const change = (cents: number, currency: string, day: string) => {
    const c = convertCents(ctx, cents, currency, plan.currency, day);
    if (c === null) leftOut.add(currency);
    return c ?? 0;
  };
  const rows = costRows(ctx, planId);
  const costCents = rows.reduce((n, r) => n + change(r.cost_cents, r.currency, r.from_on), 0);
  const leads = ctx.db.prepare(`SELECT count(*) FROM (${LEADS})`).pluck().get({ tag: plan.tag });
  const money = (sql: string) =>
    ctx.db.prepare(`WITH l AS (${LEADS}) ${sql}`).all({ tag: plan.tag }) as {
      who: string;
      cents: number | null;
      currency: string;
      day: string;
    }[];
  const won = new Map<string, { deals: number; paid: number }>();
  const add = (list: ReturnType<typeof money>, to: 'deals' | 'paid') => {
    for (const r of list) {
      const sums = won.get(r.who) ?? { deals: 0, paid: 0 };
      sums[to] += change(r.cents ?? 0, r.currency, r.day);
      won.set(r.who, sums);
    }
  };
  add(
    money(`SELECT d.contact_id AS who, d.amount_cents AS cents, d.currency, ${DEAL_DAY('d')} AS day
      FROM deals d JOIN l ON l.contact_id = d.contact_id JOIN pipeline_stages s ON s.id = d.stage_id
      WHERE s.outcome = 'won' AND d.archived_at IS NULL AND coalesce(d.closed_at, d.updated_at) >= l.at`),
    'deals',
  );
  add(
    money(`SELECT m.contact_id AS who, m.kept AS cents, m.currency, substr(m.paid_at, 1, 10) AS day
      FROM ${MONEY_IN} m JOIN l ON l.contact_id = m.contact_id WHERE m.paid_at >= l.at AND m.kept > 0`),
    'paid',
  );
  // A won deal and its paid invoice are the same money, so the larger of the two counts.
  const wonCents = [...won.values()].reduce((n, w) => n + Math.max(w.deals, w.paid), 0);
  const from = rows[0]?.from_on ?? null;
  const until =
    rows
      .map((r) => r.until_on)
      .sort()
      .at(-1) ?? null;

  const warnings: AdResults['warnings'] = [];
  const say = (cents: number) => formatMoney(cents, plan.currency);
  if (from !== null && until !== null) {
    const days = Math.round((Date.parse(until) - Date.parse(from)) / 86_400_000) + 1;
    if (costCents > plan.dailyCents * days) {
      warnings.push({
        kind: 'over',
        text: `${say(costCents)} spent in ${String(days)} ${days === 1 ? 'day' : 'days'}. The plan was at most ${say(plan.dailyCents * days)}.`,
      });
    }
  }
  if (plan.warnCents !== null && leads === 0 && costCents >= plan.warnCents) {
    warnings.push({
      kind: 'no_lead',
      text: `${say(costCents)} spent and nobody has got in touch yet.`,
    });
  }
  return {
    ...{ currency: plan.currency, from, until, costCents },
    clicks: rows.reduce((n, r) => n + r.clicks, 0),
    leads: leads as number,
    customers: won.size,
    wonCents,
    costPerLeadCents: leads === 0 || costCents === 0 ? null : Math.round(costCents / Number(leads)),
    returnPercent: costCents === 0 ? null : Math.round(((wonCents - costCents) / costCents) * 100),
    leftOut: [...leftOut].sort(),
    warnings,
  };
}
