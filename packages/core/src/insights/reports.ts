import { z } from 'zod';
import { isSamError, SamError } from '../errors.js';
import { listCustomFields, type FieldType, type ObjectType } from '../crm/customFields.js';
import { listObjects } from '../crm/customObjects.js';
import { CREDIT_JOIN } from '../crm/dealSplits.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { defaultCurrency, formatMoney } from '../revenue/money.js';
import { recurringRevenue } from '../revenue/recurring.js';
import {
  DEAL_DAY,
  PAYMENT_KEPT,
  convertCents,
  convertedSql,
  missingRates,
} from '../revenue/currency.js';
import { hasHistory, historyRows, historySchema, type HistoryWanted } from './historyReports.js';
import { PERIODS, periodBefore, resolvePeriod, type Period } from './period.js';

/**
 * Reports: count or add up any kind of record, grouped by something, over a date range.
 * Every field a report can use is a fixed SQL expression from the lists below, so a saved
 * report (even one written by the AI) can never run SQL of its own.
 */
export const REPORT_OBJECTS = [
  'contacts',
  'deals',
  'tickets',
  'invoices',
  'payments',
  'events',
  'messages',
  'bookings',
] as const;
export type ReportObject = (typeof REPORT_OBJECTS)[number];

interface ObjectSpec {
  from: string;
  /** The date a record counts on, for the period. */
  date: string;
  where?: string;
  /** Group-by and filter fields: name → SQL expression. */
  dims: Record<string, string>;
  /** Number fields for sum and average: name → [SQL, unit]. */
  values: Record<string, [string, 'money' | 'hours' | 'number']>;
  /** For money: the record's currency, and the day whose exchange rate converts it. */
  money?: { currency: string; day: string };
}

const month = (col: string) => `substr(${col}, 1, 7)`;
const dayOf = (col: string) => `substr(${col}, 1, 10)`;

const SPECS: Record<ReportObject, ObjectSpec> = {
  contacts: {
    from: 'contacts x LEFT JOIN companies co ON co.id = x.company_id',
    date: 'x.created_at',
    where: 'x.archived_at IS NULL',
    dims: {
      lifecycleStage: 'x.lifecycle_stage',
      source: "coalesce(x.source, 'unknown')",
      company: "coalesce(co.name, 'none')",
      industry: "coalesce(co.industry, 'unknown')",
      month: month('x.created_at'),
      day: dayOf('x.created_at'),
    },
    values: {},
  },
  deals: {
    from: 'deals x JOIN pipeline_stages s ON s.id = x.stage_id JOIN pipelines p ON p.id = x.pipeline_id',
    date: 'x.created_at',
    where: 'x.archived_at IS NULL',
    dims: {
      stage: 's.name',
      pipeline: 'p.name',
      outcome: 's.outcome',
      month: month('x.created_at'),
      closeMonth: `coalesce(${month('x.close_date')}, 'no date')`,
      currency: 'x.currency',
      // Needs CREDIT_JOIN: a shared deal counts for each person, with their part of the amount.
      owner: "coalesce(cu.name, 'nobody')",
    },
    values: { amount: ['x.amount_cents', 'money'] },
    money: { currency: 'x.currency', day: DEAL_DAY('x') },
  },
  tickets: {
    from: 'tickets x',
    date: 'x.created_at',
    dims: {
      status: 'x.status',
      priority: 'x.priority',
      channel: 'x.channel',
      assignee: "coalesce(x.assignee, 'nobody')",
      missedTarget:
        "CASE WHEN x.first_response_breached_at IS NULL AND x.resolution_breached_at IS NULL THEN 'no' ELSE 'yes' END",
      month: month('x.created_at'),
      day: dayOf('x.created_at'),
    },
    values: {
      firstResponseHours: [
        '(julianday(x.first_responded_at) - julianday(x.created_at)) * 24',
        'hours',
      ],
      resolutionHours: ['(julianday(x.solved_at) - julianday(x.created_at)) * 24', 'hours'],
    },
  },
  invoices: {
    from: 'invoices x',
    date: 'coalesce(x.issue_date, x.created_at)',
    where: "x.status <> 'draft'",
    dims: {
      status: 'x.status',
      overdue: "CASE WHEN x.overdue_at IS NULL OR x.status <> 'open' THEN 'no' ELSE 'yes' END",
      month: month('coalesce(x.issue_date, x.created_at)'),
      currency: 'x.currency',
    },
    values: {
      // Net of credit notes.
      total: ['(x.total_cents - x.credited_cents)', 'money'],
      balance: [
        "CASE WHEN x.status = 'void' THEN 0 ELSE max(0, x.total_cents - x.paid_cents - x.credited_cents) END",
        'money',
      ],
    },
    money: { currency: 'x.currency', day: 'coalesce(x.issue_date, substr(x.created_at, 1, 10))' },
  },
  payments: {
    from: 'payments x JOIN invoices i ON i.id = x.invoice_id',
    date: 'x.paid_at',
    dims: {
      method: 'x.method',
      month: month('x.paid_at'),
      day: dayOf('x.paid_at'),
      currency: 'i.currency',
    },
    values: { amount: [PAYMENT_KEPT('x'), 'money'] },
    money: { currency: 'i.currency', day: 'substr(x.paid_at, 1, 10)' },
  },
  events: {
    from: 'events x',
    date: 'x.occurred_at',
    dims: {
      type: 'x.type',
      source: 'x.source',
      month: month('x.occurred_at'),
      day: dayOf('x.occurred_at'),
      utmSource: "coalesce(json_extract(x.properties, '$.utm.source'), 'none')",
      utmCampaign: "coalesce(json_extract(x.properties, '$.utm.campaign'), 'none')",
    },
    values: {},
  },
  messages: {
    from: 'messages x LEFT JOIN email_templates t ON t.id = x.template_id',
    date: 'x.created_at',
    dims: {
      channel: 'x.channel',
      status: 'x.status',
      template: "coalesce(t.name, 'none')",
      month: month('x.created_at'),
      day: dayOf('x.created_at'),
    },
    values: {},
  },
  bookings: {
    from: 'bookings x',
    date: 'x.starts_at',
    dims: {
      status: 'x.status',
      title: 'x.title',
      month: month('x.starts_at'),
      day: dayOf('x.starts_at'),
    },
    values: {},
  },
};

/**
 * The business's own fields and own kinds of record ("custom:vehicle"), read from what it set
 * up. On the connection of someone with limits, fields and records they may not see are not
 * there, so they can't be reported on either.
 */
const OWN = 'custom:';
const CUSTOM_ON = {
  contacts: 'contact',
  deals: 'deal',
  tickets: 'ticket',
  invoices: 'invoice',
} as const;

interface OwnField {
  key: string;
  label: string;
  type: FieldType;
}

/** What to group and add up by for these fields, whose values are in the JSON column `col`. */
function ownFields(col: string, fields: readonly OwnField[]) {
  const dims: ObjectSpec['dims'] = {};
  const values: ObjectSpec['values'] = {};
  const labels: Record<string, string> = {};
  const months: string[] = [];
  for (const f of fields) {
    if (!/^[a-z][a-z0-9_]*$/.test(f.key)) continue;
    const name = `custom.${f.key}`;
    const at = `json_extract(${col}, '$.${f.key}')`;
    labels[name] = f.label;
    if (f.type === 'number') values[name] = [at, 'number'];
    else if (f.type === 'date') {
      dims[name] = `coalesce(${month(at)}, 'no date')`;
      labels[name] = `${f.label} (month)`;
      months.push(name);
    } else if (f.type === 'boolean') {
      dims[name] = `CASE ${at} WHEN 1 THEN 'yes' WHEN 0 THEN 'no' ELSE 'not filled in' END`;
    } else dims[name] = `coalesce(${at}, 'not filled in')`;
  }
  return { dims, values, labels, months };
}

type FullSpec = ObjectSpec & {
  name: string;
  labels: Record<string, string>;
  /** The business's own fields that group by month. */
  months: string[];
};

function specOf(ctx: Ctx, object: string): FullSpec {
  if (object.startsWith(OWN)) {
    const o = listObjects(ctx).find((x) => x.key === object.slice(OWN.length));
    if (o === undefined) throw bad('that kind of record is not there any more');
    const own = ownFields('x.data', o.fields);
    return {
      name: o.plural,
      from: `custom_records x JOIN custom_objects ob ON ob.id = x.object_id AND ob.key = '${o.key}'
        LEFT JOIN contacts c ON c.id = x.contact_id LEFT JOIN companies co ON co.id = x.company_id`,
      date: 'x.created_at',
      where: 'x.archived_at IS NULL',
      dims: {
        month: month('x.created_at'),
        day: dayOf('x.created_at'),
        contact: `CASE WHEN x.contact_id IS NULL THEN 'nobody' ELSE coalesce(
          nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''),
          c.email, 'someone without a name') END`,
        company: "coalesce(co.name, 'none')",
        ...own.dims,
      },
      values: own.values,
      labels: own.labels,
      months: own.months,
    };
  }
  const spec = SPECS[object as ReportObject];
  const type = CUSTOM_ON[object as keyof typeof CUSTOM_ON] as ObjectType | undefined;
  if (type === undefined) return { ...spec, name: object, labels: {}, months: [] };
  const own = ownFields('x.custom', listCustomFields(ctx, type));
  return {
    ...spec,
    name: object,
    dims: { ...spec.dims, ...own.dims },
    values: { ...spec.values, ...own.values },
    labels: own.labels,
    months: own.months,
  };
}

/** Everything a report can be about, with the names people gave their own kinds of record. */
const reportObjects = (ctx: Ctx): string[] => [
  ...REPORT_OBJECTS,
  ...listObjects(ctx).map((o) => `${OWN}${o.key}`),
];

export const CHARTS = ['number', 'bar', 'line', 'pie', 'table'] as const;

const definitionSchema = z
  .object({
    object: z
      .string()
      .refine(
        (o) =>
          (REPORT_OBJECTS as readonly string[]).includes(o) ||
          /^custom:[a-z][a-z0-9_]{0,40}$/.test(o),
        `use one of: ${REPORT_OBJECTS.join(', ')}`,
      ),
    measure: z.enum(['count', 'sum', 'average']).optional(),
    field: z.string().min(1).max(80).optional(),
    groupBy: z.string().min(1).max(80).optional(),
    where: z.record(z.string().min(1).max(80), z.string().max(200)).optional(),
    period: z.enum(PERIODS).optional(),
    from: z.string().optional(),
    to: z.string().optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    limit: z.number().int().min(1).max(100).optional(),
    chart: z.enum(CHARTS).optional(),
    /** Puts the period before next to it. */
    compare: z.boolean().optional(),
    /** How one detail changed over time, instead of counting records (see historyReports.ts). */
    history: historySchema.optional(),
  })
  .strict();

export type ReportDefinition = z.input<typeof definitionSchema>;

export interface ReportRow {
  key: string;
  value: number;
  /** The value as people read it, e.g. "£1,200.00" or "3.5 hours". */
  text: string;
  /** The same in the period before, when comparing; `change` is a percentage. */
  before?: { value: number; text: string; change: number | null };
}

export interface ReportResult {
  title: string;
  object: string;
  measure: 'count' | 'sum' | 'average';
  unit: 'count' | 'money' | 'hours' | 'days' | 'number';
  currency: string | null;
  /** Currencies with no exchange rate, whose records a money report leaves out. */
  missingRates: string[];
  period: Period;
  groupBy: string | null;
  /** What people call their own field, when it groups by one. */
  groupLabel?: string;
  chart: (typeof CHARTS)[number];
  rows: ReportRow[];
  total: number;
  totalText: string;
  /** The period before as a whole, when comparing. */
  before?: { period: Period; total: number; totalText: string; change: number | null };
  /** On a dashboard: why this one could not be made, in plain words. */
  problem?: string;
}

/** Percentage change to one decimal, or null when there was nothing before. */
const changeFrom = (before: number, now: number) =>
  before === 0 ? null : Math.round(((now - before) / before) * 1000) / 10;

/** Where a day or month of the period before falls in this one: the same way in from the start. */
function movedOn(key: string, groupBy: string | undefined, before: Period, now: Period): string {
  if (groupBy === 'day') {
    const shift = Date.parse(now.start) - Date.parse(before.start);
    return new Date(Date.parse(key) + shift).toISOString().slice(0, 10);
  }
  if (groupBy !== 'month') return key;
  const months = (d: string) => Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7)) - 1;
  const m = months(key) + months(now.start) - months(before.start);
  return `${String(Math.floor(m / 12))}-${String((m % 12) + 1).padStart(2, '0')}`;
}

function bad(message: string): SamError {
  return new SamError('VALIDATION', `Invalid report: ${message}`);
}

function describe(d: z.output<typeof definitionSchema>, spec: FullSpec): string {
  const label = (key: string) => spec.labels[key] ?? key;
  const what =
    d.measure === undefined || d.measure === 'count'
      ? `Number of ${spec.name}`
      : `${d.measure === 'sum' ? 'Total' : 'Average'} ${label(d.field ?? '')} of ${spec.name}`;
  return d.groupBy === undefined ? what : `${what} by ${label(d.groupBy)}`;
}

/** A report on how one detail changed over time, in the same shape as any other. */
function runHistoryReport(
  ctx: Ctx,
  d: z.output<typeof definitionSchema>,
  history: HistoryWanted,
  title?: string,
): ReportResult {
  if (!hasHistory(d.object)) throw bad(`changes over time are kept for contacts and deals`);
  const extra = (['measure', 'field', 'groupBy', 'where', 'currency', 'limit', 'compare'] as const)
    .filter((k) => d[k] !== undefined)
    .join(', ');
  if (extra !== '') throw bad(`a report on changes over time does not take ${extra}`);
  const period = resolvePeriod(ctx, { period: d.period, from: d.from, to: d.to }, 'this_year');
  const r = historyRows(ctx, d.object, history, period);
  const text = (n: number) =>
    r.unit === 'days' ? `${String(n)} ${n === 1 ? 'day' : 'days'}` : String(n);
  return {
    title: title ?? r.title,
    object: d.object,
    measure: r.unit === 'days' ? 'average' : 'count',
    unit: r.unit,
    currency: null,
    missingRates: [],
    period,
    groupBy: r.groupBy,
    chart: d.chart ?? r.chart,
    rows: r.rows.map((x) => ({ ...x, text: text(x.value) })),
    total: r.total,
    totalText: text(r.total),
  };
}

/** Runs a report definition (checked first) and returns its rows. */
export function runReport(ctx: Ctx, definition: ReportDefinition, title?: string): ReportResult {
  const d = parseInput(definitionSchema, definition, 'report');
  if (d.history !== undefined) return runHistoryReport(ctx, d, d.history, title);
  const spec = specOf(ctx, d.object);
  const measure = d.measure ?? 'count';
  const names = (o: Record<string, unknown>) => Object.keys(o).join(', ') || 'none';
  let valueSql = 'COUNT(*)';
  // The same per person, for deals whose credit is shared.
  let creditSql = valueSql;
  const valueOf = (expr: string) =>
    measure === 'sum' ? `coalesce(SUM(${expr}), 0)` : `AVG(${expr})`;
  let unit: ReportResult['unit'] = 'count';
  let currency: string | null = null;
  if (measure !== 'count') {
    const v = d.field === undefined ? undefined : spec.values[d.field];
    if (v === undefined) {
      throw bad(`${measure} needs a field; ${d.object} can add up: ${names(spec.values)}`);
    }
    unit = v[1];
    let expr = v[0];
    if (unit === 'money' && spec.money !== undefined) {
      // Every record is converted into one currency; one with no exchange rate is left out.
      currency = d.currency ?? d.where?.currency ?? defaultCurrency(ctx);
      expr = convertedSql(ctx, expr, spec.money.currency, spec.money.day, currency);
    }
    valueSql = valueOf(expr);
    creditSql = valueOf(`${expr} * cr.percent / 100.0`);
  } else if (d.field !== undefined) {
    throw bad('a count does not take a field');
  }
  const where: string[] = spec.where === undefined ? [] : [spec.where];
  const params: unknown[] = [];
  const dates = { period: d.period, from: d.from, to: d.to };
  const period = resolvePeriod(ctx, dates, 'all_time');
  where.push(`${spec.date} >= ? AND ${spec.date} < ?`);
  for (const [field, value] of Object.entries(d.where ?? {})) {
    const sql = spec.dims[field];
    if (sql === undefined)
      throw bad(`${d.object} can't be filtered by "${field}"; use: ${names(spec.dims)}`);
    where.push(`${sql} = ?`);
    params.push(value);
  }
  if (unit === 'hours' || unit === 'number') {
    where.push(`${(spec.values[d.field ?? ''] ?? [''])[0]} IS NOT NULL`);
  }
  let group = '';
  if (d.groupBy !== undefined) {
    const sql = spec.dims[d.groupBy];
    if (sql === undefined)
      throw bad(`${d.object} can't be grouped by "${d.groupBy}"; use: ${names(spec.dims)}`);
    group = sql;
  }
  const whereSql = where.join(' AND ');
  const oneOwner = d.object === 'deals' && d.where?.owner !== undefined;
  const byOwner = oneOwner || (d.object === 'deals' && d.groupBy === 'owner');
  const source = (credit: boolean) =>
    credit
      ? { value: creditSql, from: spec.from + CREDIT_JOIN }
      : { value: valueSql, from: spec.from };
  // The total of everyone together counts each deal once.
  const whole = source(oneOwner);
  const grouped = source(byOwner);
  const text = (n: number) =>
    unit === 'money'
      ? formatMoney(Math.round(n), currency ?? '')
      : unit === 'hours'
        ? `${(Math.round(n * 10) / 10).toString()} hours`
        : unit === 'number'
          ? n.toLocaleString('en-GB', { maximumFractionDigits: 2 })
          : n.toString();
  const value = (n: number | null) => {
    const raw = n ?? 0;
    if (unit === 'number') return Math.round(raw * 100) / 100;
    return unit === 'hours' ? Math.round(raw * 10) / 10 : Math.round(raw);
  };
  const byTime = ['month', 'day', 'closeMonth', ...spec.months].includes(d.groupBy ?? '');
  const limit = d.limit ?? (byTime ? 100 : 20);
  const totalOf = (p: Period) =>
    value(
      (
        ctx.db
          .prepare(`SELECT ${whole.value} AS v FROM ${whole.from} WHERE ${whereSql}`)
          .get(p.start, p.end, ...params) as { v: number | null }
      ).v,
    );
  const rowsOf = (p: Period, most: number): ReportRow[] => {
    if (group === '') return [];
    const raw = ctx.db
      .prepare(
        `SELECT ${group} AS k, ${grouped.value} AS v FROM ${grouped.from} WHERE ${whereSql}
         GROUP BY k ORDER BY ${byTime ? 'k' : 'v DESC, k'} LIMIT ?`,
      )
      .all(p.start, p.end, ...params, most) as { k: string | null; v: number | null }[];
    return raw.map((r) => {
      const v = value(r.v);
      return { key: r.k ?? 'none', value: v, text: text(v) };
    });
  };
  const rows = rowsOf(period, limit);
  const total = totalOf(period);
  let before: ReportResult['before'];
  if (d.compare === true) {
    const earlier = periodBefore(dates, period);
    if (earlier === null) {
      throw bad('choose a period, such as this month, to compare it with the one before');
    }
    const was = totalOf(earlier);
    before = {
      period: earlier,
      total: was,
      totalText: text(was),
      change: changeFrom(was, total),
    };
    const old = new Map(
      rowsOf(earlier, 10_000).map((r) => [movedOn(r.key, d.groupBy, earlier, period), r.value]),
    );
    // What there was before and is not there now belongs in the comparison too.
    const here = new Set(rows.map((r) => r.key));
    for (const key of old.keys()) {
      if (rows.length < limit && !here.has(key)) rows.push({ key, value: 0, text: text(0) });
    }
    if (byTime) rows.sort((a, b) => (a.key < b.key ? -1 : 1));
    for (const r of rows) {
      const v = old.get(r.key) ?? 0;
      r.before = { value: v, text: text(v), change: changeFrom(v, r.value) };
    }
  }
  return {
    title: title ?? describe(d, spec),
    object: d.object,
    measure,
    unit,
    currency,
    missingRates: unit === 'money' ? missingRates(ctx) : [],
    period,
    groupBy: d.groupBy ?? null,
    ...(d.groupBy === undefined || spec.labels[d.groupBy] === undefined
      ? {}
      : { groupLabel: spec.labels[d.groupBy] }),
    chart:
      d.chart ??
      (group === '' ? 'number' : d.groupBy === 'month' || d.groupBy === 'day' ? 'line' : 'bar'),
    rows,
    total,
    totalText: text(total),
    ...(before === undefined ? {} : { before }),
  };
}

/** What each kind of record can be grouped, filtered and added up by (for the report builder). */
export interface ReportChoices {
  /** For the business's own kinds of record, their name; for the others the key. */
  name: string;
  groupBy: string[];
  sumFields: string[];
  /** What people call their own fields: key → name. */
  labels: Record<string, string>;
}

export function reportFields(ctx: Ctx): Record<string, ReportChoices> {
  return Object.fromEntries(
    reportObjects(ctx).map((o) => {
      const spec = specOf(ctx, o);
      return [
        o,
        {
          name: spec.name,
          groupBy: Object.keys(spec.dims),
          sumFields: Object.keys(spec.values),
          labels: spec.labels,
        },
      ];
    }),
  );
}

/** The values a field has now, to choose which records a report is about. */
export function reportValues(ctx: Ctx, object: string, field: string): string[] {
  const o = parseInput(definitionSchema.shape.object, object, 'kind of record');
  const spec = specOf(ctx, o);
  const sql = spec.dims[field];
  if (sql === undefined) throw bad(`there is no "${field}" to choose by`);
  const credit = o === 'deals' && field === 'owner' ? CREDIT_JOIN : '';
  return ctx.db
    .prepare(
      `SELECT DISTINCT CAST(${sql} AS TEXT) AS v FROM ${spec.from}${credit}
       ${spec.where === undefined ? '' : `WHERE ${spec.where}`} ORDER BY v LIMIT 200`,
    )
    .pluck()
    .all()
    .filter((v): v is string => typeof v === 'string' && v !== '' && v.length <= 200);
}

// ---- Saved reports and dashboards ----------------------------------------------------------

export interface SavedReport {
  id: string;
  name: string;
  definition: ReportDefinition;
  createdAt: string;
  updatedAt: string;
}

interface ReportRowDb {
  id: string;
  name: string;
  definition: string;
  created_at: string;
  updated_at: string;
}

const nameSchema = z.string().trim().min(1).max(100);

function reportFromRow(r: ReportRowDb): SavedReport {
  return {
    id: r.id,
    name: r.name,
    definition: JSON.parse(r.definition) as ReportDefinition,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function uniqueName(ctx: Ctx, table: 'reports' | 'dashboards', name: string, id?: string): void {
  const clash = ctx.db
    .prepare(`SELECT id FROM ${table} WHERE name = ? AND id IS NOT ?`)
    .get(name, id ?? null);
  if (clash !== undefined) {
    throw new SamError('CONFLICT', `There is already a ${table.slice(0, -1)} called "${name}"`);
  }
}

export function saveReport(
  ctx: Ctx,
  input: { name: string; definition: ReportDefinition },
): SavedReport {
  const name = parseInput(nameSchema, input.name, 'report name');
  runReport(ctx, input.definition); // checks it works before it is saved
  uniqueName(ctx, 'reports', name);
  const at = timestamp(ctx);
  const row: ReportRowDb = {
    id: ctx.newId(),
    name,
    definition: JSON.stringify(parseInput(definitionSchema, input.definition, 'report')),
    created_at: at,
    updated_at: at,
  };
  ctx.db
    .prepare(
      'INSERT INTO reports (id, name, definition, created_at, updated_at) VALUES (@id, @name, @definition, @created_at, @updated_at)',
    )
    .run(row);
  return reportFromRow(row);
}

export function getReport(ctx: Ctx, id: string): SavedReport {
  const row = ctx.db.prepare('SELECT * FROM reports WHERE id = ?').get(id) as
    ReportRowDb | undefined;
  if (row === undefined) throw notFound('Report', id);
  return reportFromRow(row);
}

export function listReports(ctx: Ctx): SavedReport[] {
  return (ctx.db.prepare('SELECT * FROM reports ORDER BY name').all() as ReportRowDb[]).map(
    reportFromRow,
  );
}

export function updateReport(
  ctx: Ctx,
  id: string,
  patch: { name?: string; definition?: ReportDefinition },
): SavedReport {
  const current = getReport(ctx, id);
  const name =
    patch.name === undefined ? current.name : parseInput(nameSchema, patch.name, 'report name');
  const definition = patch.definition ?? current.definition;
  runReport(ctx, definition);
  uniqueName(ctx, 'reports', name, id);
  ctx.db
    .prepare('UPDATE reports SET name = ?, definition = ?, updated_at = ? WHERE id = ?')
    .run(
      name,
      JSON.stringify(parseInput(definitionSchema, definition, 'report')),
      timestamp(ctx),
      id,
    );
  return getReport(ctx, id);
}

/** Deletes a report and takes it off every dashboard. */
export function deleteReport(ctx: Ctx, id: string): void {
  getReport(ctx, id);
  ctx.db.transaction(() => {
    for (const d of listDashboards(ctx)) {
      if (d.reportIds.includes(id)) {
        ctx.db
          .prepare('UPDATE dashboards SET report_ids = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(d.reportIds.filter((r) => r !== id)), timestamp(ctx), d.id);
      }
    }
    ctx.db.prepare('DELETE FROM reports WHERE id = ?').run(id);
  })();
}

export interface Dashboard {
  id: string;
  name: string;
  reportIds: string[];
  createdAt: string;
  updatedAt: string;
}

interface DashboardRow {
  id: string;
  name: string;
  report_ids: string;
  created_at: string;
  updated_at: string;
}

function dashboardFromRow(r: DashboardRow): Dashboard {
  return {
    id: r.id,
    name: r.name,
    reportIds: JSON.parse(r.report_ids) as string[],
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const reportIdsSchema = z.array(z.string().min(1)).max(30);

function checkReportIds(ctx: Ctx, ids: unknown): string[] {
  const list = parseInput(reportIdsSchema, ids, 'dashboard reports');
  if (new Set(list).size !== list.length) throw bad('a dashboard lists each report once');
  for (const id of list) getReport(ctx, id);
  return list;
}

export function createDashboard(
  ctx: Ctx,
  input: { name: string; reportIds?: string[] },
): Dashboard {
  const name = parseInput(nameSchema, input.name, 'dashboard name');
  const ids = checkReportIds(ctx, input.reportIds ?? []);
  uniqueName(ctx, 'dashboards', name);
  const at = timestamp(ctx);
  const row: DashboardRow = {
    id: ctx.newId(),
    name,
    report_ids: JSON.stringify(ids),
    created_at: at,
    updated_at: at,
  };
  ctx.db
    .prepare(
      'INSERT INTO dashboards (id, name, report_ids, created_at, updated_at) VALUES (@id, @name, @report_ids, @created_at, @updated_at)',
    )
    .run(row);
  return dashboardFromRow(row);
}

export function getDashboard(ctx: Ctx, id: string): Dashboard {
  const row = ctx.db.prepare('SELECT * FROM dashboards WHERE id = ?').get(id) as
    DashboardRow | undefined;
  if (row === undefined) throw notFound('Dashboard', id);
  return dashboardFromRow(row);
}

export function listDashboards(ctx: Ctx): Dashboard[] {
  return (ctx.db.prepare('SELECT * FROM dashboards ORDER BY name').all() as DashboardRow[]).map(
    dashboardFromRow,
  );
}

export function updateDashboard(
  ctx: Ctx,
  id: string,
  patch: { name?: string; reportIds?: string[] },
): Dashboard {
  const current = getDashboard(ctx, id);
  const name =
    patch.name === undefined ? current.name : parseInput(nameSchema, patch.name, 'dashboard name');
  const ids =
    patch.reportIds === undefined ? current.reportIds : checkReportIds(ctx, patch.reportIds);
  uniqueName(ctx, 'dashboards', name, id);
  ctx.db
    .prepare('UPDATE dashboards SET name = ?, report_ids = ?, updated_at = ? WHERE id = ?')
    .run(name, JSON.stringify(ids), timestamp(ctx), id);
  return getDashboard(ctx, id);
}

export function deleteDashboard(ctx: Ctx, id: string): void {
  getDashboard(ctx, id);
  ctx.db.prepare('DELETE FROM dashboards WHERE id = ?').run(id);
}

/** Runs every report on a dashboard. */
export function runDashboard(
  ctx: Ctx,
  id: string,
  currency?: string,
): { dashboard: Dashboard; reports: ReportResult[] } {
  const dashboard = getDashboard(ctx, id);
  return {
    dashboard,
    reports: dashboard.reportIds.map((r) => {
      const saved = getReport(ctx, r);
      try {
        return runReport(
          ctx,
          currency === undefined || saved.definition.history !== undefined
            ? saved.definition
            : { ...saved.definition, currency },
          saved.name,
        );
      } catch (error) {
        if (!isSamError(error)) throw error;
        // A field or kind of record it used is gone, or hidden from this person.
        return {
          title: saved.name,
          object: saved.definition.object,
          measure: 'count',
          unit: 'count',
          currency: null,
          missingRates: [],
          period: resolvePeriod(ctx, {}, 'all_time'),
          groupBy: null,
          chart: 'number',
          rows: [],
          total: 0,
          totalText: '0',
          problem: 'This report uses something that was deleted, or that you may not see.',
        };
      }
    }),
  };
}

// ---- The home overview ---------------------------------------------------------------------

export interface Kpi {
  key: string;
  label: string;
  value: number;
  text: string;
  /** The same figure for the period just before, to compare. */
  previous: number | null;
  /** Percentage change from the previous period, or null if there is nothing to compare. */
  change: number | null;
}

/**
 * The business at a glance for a period: new contacts and sign-ups, deals won, money in,
 * what is owed, support and email results, each next to the period before.
 */
export function overview(
  ctx: Ctx,
  /** `currency`: show the money figures in this currency instead of the home currency. */
  options: { period?: (typeof PERIODS)[number]; currency?: string } = {},
): {
  period: Period;
  currency: string;
  kpis: Kpi[];
  /** Currencies with no exchange rate, left out of the money numbers. */
  missingRates: string[];
} {
  const period = resolvePeriod(ctx, { period: options.period }, 'last_30_days');
  const currency = options.currency ?? defaultCurrency(ctx);
  const startMs = Date.parse(period.start);
  const endMs = Date.parse(period.end);
  const prev = {
    start: new Date(startMs - (endMs - startMs)).toISOString(),
    end: period.start,
  };
  const raw = (sql: string, ...params: unknown[]) =>
    (ctx.db.prepare(sql).get(...params) as { v: number | null }).v;
  const one = (sql: string, ...params: unknown[]) => raw(sql, ...params) ?? 0;
  const windowed = (sql: string, range: { start: string; end: string }, ...extra: unknown[]) =>
    raw(sql, range.start, range.end, ...extra);

  const counted: [string, string, string, 'count' | 'money' | 'percent' | 'hours'][] = [
    [
      'newContacts',
      'New contacts',
      'SELECT COUNT(*) AS v FROM contacts WHERE created_at >= ? AND created_at < ? AND archived_at IS NULL',
      'count',
    ],
    [
      'formSignUps',
      'Form sign-ups',
      "SELECT COUNT(*) AS v FROM events WHERE occurred_at >= ? AND occurred_at < ? AND type = 'form.submitted'",
      'count',
    ],
    [
      'dealsWon',
      'Deals won',
      `SELECT COUNT(*) AS v FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id
       WHERE d.closed_at >= ? AND d.closed_at < ? AND s.outcome = 'won'`,
      'count',
    ],
    [
      'revenue',
      'Money in',
      `SELECT SUM(${convertedSql(ctx, PAYMENT_KEPT('p'), 'i.currency', 'substr(p.paid_at, 1, 10)', currency)}) AS v
       FROM payments p JOIN invoices i ON i.id = p.invoice_id
       WHERE p.paid_at >= ? AND p.paid_at < ?`,
      'money',
    ],
    [
      'newTickets',
      'Support requests',
      'SELECT COUNT(*) AS v FROM tickets WHERE created_at >= ? AND created_at < ?',
      'count',
    ],
    [
      'firstResponseHours',
      'Average first reply',
      `SELECT AVG((julianday(first_responded_at) - julianday(created_at)) * 24) AS v FROM tickets
       WHERE created_at >= ? AND created_at < ? AND first_responded_at IS NOT NULL`,
      'hours',
    ],
    [
      'emailsSent',
      'Emails sent',
      "SELECT COUNT(*) AS v FROM messages WHERE created_at >= ? AND created_at < ? AND channel = 'email' AND status = 'sent'",
      'count',
    ],
    [
      'openRate',
      'Email open rate',
      `WITH w(s, e) AS (SELECT ?, ?)
       SELECT 100.0 * COUNT(DISTINCT m.id) / NULLIF(
         (SELECT COUNT(*) FROM messages x, w WHERE x.created_at >= w.s AND x.created_at < w.e
            AND x.channel = 'email' AND x.status = 'sent'), 0) AS v
       FROM events ev JOIN messages m ON m.id = json_extract(ev.properties, '$.messageId'), w
       WHERE ev.type = 'email.opened' AND m.created_at >= w.s AND m.created_at < w.e
         AND m.channel = 'email' AND m.status = 'sent'`,
      'percent',
    ],
    [
      'clickRate',
      'Email click rate',
      `WITH w(s, e) AS (SELECT ?, ?)
       SELECT 100.0 * COUNT(DISTINCT m.id) / NULLIF(
         (SELECT COUNT(*) FROM messages x, w WHERE x.created_at >= w.s AND x.created_at < w.e
            AND x.channel = 'email' AND x.status = 'sent'), 0) AS v
       FROM events ev JOIN messages m ON m.id = json_extract(ev.properties, '$.messageId'), w
       WHERE ev.type = 'email.clicked' AND m.created_at >= w.s AND m.created_at < w.e
         AND m.channel = 'email' AND m.status = 'sent'`,
      'percent',
    ],
  ];
  const format = (n: number, unit: 'count' | 'money' | 'percent' | 'hours') =>
    unit === 'money'
      ? formatMoney(n, currency)
      : unit === 'percent'
        ? `${n.toString()}%`
        : unit === 'hours'
          ? `${n.toString()} hours`
          : n.toString();
  const round = (n: number, unit: string) =>
    unit === 'count' || unit === 'money' ? Math.round(n) : Math.round(n * 10) / 10;
  const kpis: Kpi[] = counted.map(([key, label, sql, unit]) => {
    const got = windowed(sql, period);
    const now = round(got ?? 0, unit);
    const before = round(windowed(sql, prev) ?? 0, unit);
    return {
      key,
      label,
      value: now,
      // An average or rate with nothing to measure yet says so, instead of a misleading 0.
      text: got === null && unit !== 'money' ? 'none yet' : format(now, unit),
      previous: before,
      change: before === 0 ? null : Math.round(((now - before) / before) * 1000) / 10,
    };
  });
  const snapshot = (key: string, label: string, value: number, unit: 'count' | 'money'): Kpi => ({
    key,
    label,
    value,
    text: format(value, unit),
    previous: null,
    change: null,
  });
  kpis.push(
    snapshot(
      'openPipeline',
      'Open deals (value)',
      one(
        `SELECT SUM(${convertedSql(ctx, 'd.amount_cents', 'd.currency', DEAL_DAY('d'), currency)}) AS v
         FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id
         WHERE s.outcome = 'open' AND d.archived_at IS NULL`,
      ),
      'money',
    ),
    snapshot(
      'owed',
      'Owed to you',
      one(
        `SELECT SUM(${convertedSql(ctx, '(total_cents - paid_cents - credited_cents)', 'currency', 'coalesce(issue_date, substr(created_at, 1, 10))', currency)}) AS v
         FROM invoices WHERE status = 'open'`,
      ),
      'money',
    ),
    snapshot(
      'overdueInvoices',
      'Overdue invoices',
      one("SELECT COUNT(*) AS v FROM invoices WHERE status = 'open' AND overdue_at IS NOT NULL"),
      'count',
    ),
    snapshot(
      'monthlyRecurring',
      'Monthly recurring revenue',
      recurringRevenue(ctx).reduce(
        (sum, r) => sum + (convertCents(ctx, r.monthlyCents, r.currency, currency) ?? 0),
        0,
      ),
      'money',
    ),
    snapshot(
      'openTickets',
      'Open support requests',
      one("SELECT COUNT(*) AS v FROM tickets WHERE status IN ('new', 'open', 'pending')"),
      'count',
    ),
  );
  return { period, currency, kpis, missingRates: missingRates(ctx) };
}
