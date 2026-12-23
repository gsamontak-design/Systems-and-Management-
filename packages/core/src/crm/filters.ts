import { z } from 'zod';
import { SamError } from '../errors.js';
import type { Ctx } from './context.js';
import { LIFECYCLE_STAGES } from './contacts.js';
import { listCustomFields, type FieldType } from './customFields.js';
import { STAGE_OUTCOMES } from './pipelines.js';
import { parseInput } from './validation.js';
import { addDays, businessToday } from '../revenue/documents.js';
import { zonedTime } from '../service/calendar.js';
import { getSettings } from '../settings/settings.js';
import { DATE_RANGES, dateRange, type DateRangeName } from '../util/dateRange.js';

/**
 * A contact filter is plain JSON, so people, the canvas and the local AI can all write one.
 * It is validated against the real fields, then compiled to parameterized SQL: values never
 * become SQL text, which keeps AI-written filters safe.
 *
 *   { "all": [ { "field": "lifecycleStage", "op": "eq", "value": "lead" },
 *              { "any": [ { "field": "custom.plan", "op": "in", "value": ["pro"] },
 *                         { "hasDeal": { "outcome": "won" } } ] } ] }
 */
export const FILTER_OPS = [
  'eq',
  'neq',
  'contains',
  'not_contains',
  'starts_with',
  'ends_with',
  'in',
  'is_empty',
  'is_not_empty',
  'gt',
  'gte',
  'lt',
  'lte',
  'before',
  'after',
  'within_last_days',
  /** In a named stretch of days, such as next_month, where the business is. */
  'in_period',
] as const;
export type FilterOp = (typeof FILTER_OPS)[number];

export interface Condition {
  field: string;
  op: FilterOp;
  value?: unknown;
  /** Compares with another of the contact's fields instead of a value. */
  otherField?: string | undefined;
}
export interface HasDeal {
  hasDeal: {
    outcome?: (typeof STAGE_OUTCOMES)[number] | undefined;
    pipelineId?: string | undefined;
    minAmount?: number | undefined;
  };
}
/** People picked by hand into a list (see createHandPickedList). */
export interface InList {
  inList: string;
}
export type Filter =
  Condition | HasDeal | InList | { all: Filter[] } | { any: Filter[] } | { not: Filter };

const MAX_DEPTH = 5;
const MAX_CONDITIONS = 100;

const conditionSchema = z
  .object({
    field: z.string().min(1).max(100),
    op: z.enum(FILTER_OPS),
    value: z.unknown().optional(),
    otherField: z.string().min(1).max(100).optional(),
  })
  .strict();
const hasDealSchema = z
  .object({
    hasDeal: z
      .object({
        outcome: z.enum(STAGE_OUTCOMES).optional(),
        pipelineId: z.string().min(1).optional(),
        minAmount: z.number().nonnegative().optional(),
      })
      .strict(),
  })
  .strict();
const filterSchema: z.ZodType<Filter> = z.lazy(() =>
  z.union([
    conditionSchema,
    hasDealSchema,
    z.object({ inList: z.string().min(1) }).strict(),
    z.object({ all: z.array(filterSchema).min(1).max(MAX_CONDITIONS) }).strict(),
    z.object({ any: z.array(filterSchema).min(1).max(MAX_CONDITIONS) }).strict(),
    z.object({ not: filterSchema }).strict(),
  ]),
);

type Kind = 'labels' | 'text' | 'enum' | 'id' | 'datetime' | FieldType;

interface FieldInfo {
  kind: Kind;
  /** SQL expression for the field; only ever built from fixed strings and validated keys. */
  sql: string;
  values?: readonly string[];
}

const BUILT_IN: Record<string, FieldInfo> = {
  email: { kind: 'text', sql: 'c.email' },
  firstName: { kind: 'text', sql: 'c.first_name' },
  lastName: { kind: 'text', sql: 'c.last_name' },
  phone: { kind: 'text', sql: 'c.phone' },
  source: { kind: 'text', sql: 'c.source' },
  lifecycleStage: { kind: 'enum', sql: 'c.lifecycle_stage', values: LIFECYCLE_STAGES },
  companyId: { kind: 'id', sql: 'c.company_id' },
  /** The team member who looks after the contact. */
  ownerId: { kind: 'id', sql: 'c.owner_id' },
  'owner.name': { kind: 'text', sql: '(SELECT u.name FROM users u WHERE u.id = c.owner_id)' },
  /** "eq" is "has this label". */
  labels: { kind: 'labels', sql: 'c.labels' },
  /** Who they are linked to: "eq" is "has a link like this", such as "Referred by". */
  links: {
    kind: 'labels',
    sql: `(SELECT json_group_array(x.label) FROM (
      SELECT k.to_label AS label FROM contact_links l JOIN contact_link_kinds k ON k.id = l.kind_id WHERE l.from_id = c.id
      UNION SELECT k.from_label FROM contact_links l JOIN contact_link_kinds k ON k.id = l.kind_id WHERE l.to_id = c.id) x)`,
  },
  createdAt: { kind: 'datetime', sql: 'c.created_at' },
  updatedAt: { kind: 'datetime', sql: 'c.updated_at' },
  /** The lead score (0 until scored). */
  score: {
    kind: 'number',
    sql: 'coalesce((SELECT sc.score FROM contact_scores sc WHERE sc.contact_id = c.id), 0)',
  },
  'company.name': {
    kind: 'text',
    sql: '(SELECT co.name FROM companies co WHERE co.id = c.company_id)',
  },
  'company.domain': {
    kind: 'text',
    sql: '(SELECT co.domain FROM companies co WHERE co.id = c.company_id)',
  },
  'company.industry': {
    kind: 'text',
    sql: '(SELECT co.industry FROM companies co WHERE co.id = c.company_id)',
  },
};

const OPS_BY_KIND: Record<Kind, readonly FilterOp[]> = {
  text: [
    'eq',
    'neq',
    'contains',
    'not_contains',
    'starts_with',
    'ends_with',
    'in',
    'is_empty',
    'is_not_empty',
  ],
  labels: ['eq', 'neq', 'is_empty', 'is_not_empty'],
  enum: ['eq', 'neq', 'in'],
  id: ['eq', 'neq', 'in', 'is_empty', 'is_not_empty'],
  datetime: ['before', 'after', 'within_last_days', 'in_period'],
  number: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'is_not_empty'],
  boolean: ['eq', 'is_empty', 'is_not_empty'],
  date: ['eq', 'before', 'after', 'within_last_days', 'in_period', 'is_empty', 'is_not_empty'],
  select: ['eq', 'neq', 'in', 'is_empty', 'is_not_empty'],
};

/** Fields that can be compared with each other: numbers, moments and words. */
const FAMILY: Partial<Record<Kind, string>> = {
  number: 'number',
  date: 'date',
  datetime: 'date',
  text: 'text',
  select: 'text',
  enum: 'text',
};
const COMPARE: Partial<Record<FilterOp, string>> = {
  eq: '=',
  neq: 'IS NOT',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
  before: '<',
  after: '>',
};

export interface CompiledFilter {
  sql: string;
  params: unknown[];
}

function bad(message: string): SamError {
  return new SamError('VALIDATION', `Invalid filter: ${message}`);
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** The moments the business's first day starts and its last day ends. */
export function businessDays(ctx: Ctx, from: string, to: string): [string, string] {
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  const midnight = (day: string) => {
    const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
    return zonedTime({ y, m, d, h: 0, mi: 0 }, zone).toISOString();
  };
  return [midnight(from), midnight(addDays(to, 1))];
}

class Compiler {
  readonly params: unknown[] = [];
  private conditions = 0;
  private readonly custom: Map<string, FieldInfo>;

  constructor(private readonly ctx: Ctx) {
    this.custom = new Map(
      listCustomFields(ctx, 'contact').map((d) => [
        `custom.${d.key}`,
        { kind: d.type, sql: `json_extract(c.custom, '$.${d.key}')`, values: d.options },
      ]),
    );
  }

  compile(f: Filter, depth: number): string {
    if (depth > MAX_DEPTH) throw bad(`groups can be nested at most ${MAX_DEPTH} deep`);
    if ('all' in f) return `(${f.all.map((x) => this.compile(x, depth + 1)).join(' AND ')})`;
    if ('any' in f) return `(${f.any.map((x) => this.compile(x, depth + 1)).join(' OR ')})`;
    if ('not' in f) return `(NOT ${this.compile(f.not, depth + 1)})`;
    if (++this.conditions > MAX_CONDITIONS) throw bad(`at most ${MAX_CONDITIONS} conditions`);
    if ('hasDeal' in f) return this.hasDeal(f.hasDeal);
    if ('inList' in f) return this.inList(f.inList);
    return this.condition(f);
  }

  private p(value: unknown): string {
    this.params.push(value);
    return '?';
  }

  private hasDeal(h: HasDeal['hasDeal']): string {
    const parts = ['d.contact_id = c.id', 'd.archived_at IS NULL'];
    if (h.outcome !== undefined) parts.push(`s.outcome = ${this.p(h.outcome)}`);
    if (h.pipelineId !== undefined) parts.push(`d.pipeline_id = ${this.p(h.pipelineId)}`);
    if (h.minAmount !== undefined)
      parts.push(`d.amount_cents >= ${this.p(Math.round(h.minAmount * 100))}`);
    return `EXISTS (SELECT 1 FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id WHERE ${parts.join(' AND ')})`;
  }

  private inList(id: string): string {
    const list = this.ctx.db
      .prepare("SELECT 1 FROM segments WHERE id = ? AND json_extract(filter, '$.inList') = id")
      .get(id);
    if (list === undefined) throw bad(`there is no hand-picked list "${id}"`);
    return `EXISTS (SELECT 1 FROM segment_members lm WHERE lm.contact_id = c.id AND lm.segment_id = ${this.p(id)})`;
  }

  private field(name: string): FieldInfo {
    const info = BUILT_IN[name] ?? this.custom.get(name);
    if (info === undefined) throw bad(`unknown field "${name}"`);
    return info;
  }

  /** One field against another. When either is empty there is nothing to compare, so no match. */
  private compare(c: Condition, info: FieldInfo, other: string): string {
    const with_ = this.field(other);
    const sym = COMPARE[c.op];
    const family = FAMILY[info.kind];
    if (c.value !== undefined) throw bad(`${c.field} ${c.op} takes a value or a field, not both`);
    if (sym === undefined || family === undefined || family !== FAMILY[with_.kind]) {
      throw bad(`${c.field} ${c.op} can't be compared with ${other}`);
    }
    const side = (f: FieldInfo) => {
      if (family === 'text') return `lower(nullif(${f.sql}, ''))`;
      // A day against a moment: the moment counts as its day.
      return family === 'date' && info.kind !== with_.kind ? `substr(${f.sql}, 1, 10)` : f.sql;
    };
    const [a, b] = [side(info), side(with_)];
    return `(${a} IS NOT NULL AND ${b} IS NOT NULL AND ${a} ${sym} ${b})`;
  }

  private condition(c: Condition): string {
    const info = this.field(c.field);
    if (!OPS_BY_KIND[info.kind].includes(c.op)) {
      throw bad(`"${c.op}" can't be used with ${c.field} (${info.kind})`);
    }
    if (c.otherField !== undefined) return this.compare(c, info, c.otherField);
    const col = info.sql;
    const v = c.value;
    const needs = (ok: boolean, what: string) => {
      if (!ok) throw bad(`${c.field} ${c.op} needs ${what}`);
    };
    if (info.kind === 'labels') {
      if (c.op === 'is_empty') return `${col} = '[]'`;
      if (c.op === 'is_not_empty') return `${col} <> '[]'`;
      needs(typeof v === 'string' && v !== '', 'a label');
      const has = `EXISTS (SELECT 1 FROM json_each(${col}) l WHERE lower(l.value) = lower(${this.p(v)}))`;
      return c.op === 'eq' ? has : `(NOT ${has})`;
    }
    switch (c.op) {
      case 'is_empty':
        return info.kind === 'text' ? `(${col} IS NULL OR ${col} = '')` : `${col} IS NULL`;
      case 'is_not_empty':
        return info.kind === 'text'
          ? `(${col} IS NOT NULL AND ${col} <> '')`
          : `${col} IS NOT NULL`;
      case 'in': {
        needs(Array.isArray(v) && v.length > 0 && v.length <= 500, 'a list of 1 to 500 values');
        const list = (v as unknown[]).map((x) => this.scalar(info, c, x));
        return `${this.cmp(info, col)} IN (${list.map((x) => this.p(x)).join(', ')})`;
      }
      case 'eq':
        return `${this.cmp(info, col)} = ${this.p(this.scalar(info, c, v))}`;
      case 'neq':
        return `(${col} IS NULL OR ${this.cmp(info, col)} <> ${this.p(this.scalar(info, c, v))})`;
      case 'contains':
      case 'not_contains':
      case 'starts_with':
      case 'ends_with': {
        needs(typeof v === 'string' && v.length > 0, 'some text');
        const s = escapeLike((v as string).toLowerCase());
        const pattern =
          c.op === 'starts_with' ? `${s}%` : c.op === 'ends_with' ? `%${s}` : `%${s}%`;
        const like = `lower(${col}) LIKE ${this.p(pattern)} ESCAPE '\\'`;
        return c.op === 'not_contains' ? `(${col} IS NULL OR NOT ${like})` : like;
      }
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        needs(typeof v === 'number' && Number.isFinite(v), 'a number');
        const sym = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[c.op];
        return `${col} ${sym} ${this.p(v)}`;
      }
      case 'before':
      case 'after':
        return `${col} ${c.op === 'before' ? '<' : '>'} ${this.p(this.dateValue(info, c, v))}`;
      case 'within_last_days': {
        needs(
          typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 36_500,
          'a whole number of days',
        );
        const since = new Date(this.ctx.now().getTime() - (v as number) * 86_400_000).toISOString();
        return `${col} >= ${this.p(info.kind === 'date' ? since.slice(0, 10) : since)}`;
      }
      case 'in_period': {
        needs((DATE_RANGES as readonly unknown[]).includes(v), 'a period such as next_month');
        const { from, to } = dateRange(v as DateRangeName, businessToday(this.ctx));
        if (info.kind === 'date') return `${col} BETWEEN ${this.p(from)} AND ${this.p(to)}`;
        const [start, end] = businessDays(this.ctx, from, to);
        return `(${col} >= ${this.p(start)} AND ${col} < ${this.p(end)})`;
      }
    }
  }

  /** Text and enum comparisons ignore case. */
  private cmp(info: FieldInfo, col: string): string {
    return info.kind === 'text' ? `lower(${col})` : col;
  }

  private scalar(info: FieldInfo, c: Condition, v: unknown): unknown {
    switch (info.kind) {
      case 'number':
        if (typeof v === 'number' && Number.isFinite(v)) return v;
        break;
      case 'boolean':
        // json_extract returns 1/0 for JSON booleans.
        if (typeof v === 'boolean') return v ? 1 : 0;
        break;
      case 'date':
        return this.dateValue(info, c, v);
      case 'enum':
      case 'select':
        if (typeof v === 'string' && (info.values ?? []).includes(v)) return v;
        throw bad(`${c.field} must be one of: ${(info.values ?? []).join(', ')}`);
      default:
        if (typeof v === 'string' && v.length > 0)
          return info.kind === 'text' ? v.toLowerCase() : v;
    }
    throw bad(`${c.field} ${c.op} has a value of the wrong type`);
  }

  private dateValue(info: FieldInfo, c: Condition, v: unknown): string {
    const ok =
      typeof v === 'string' &&
      (info.kind === 'date' ? /^\d{4}-\d{2}-\d{2}$/.test(v) : !Number.isNaN(Date.parse(v)));
    if (!ok)
      throw bad(
        `${c.field} ${c.op} needs a ${info.kind === 'date' ? 'YYYY-MM-DD date' : 'date and time'}`,
      );
    return info.kind === 'date' ? v : new Date(v).toISOString();
  }
}

/** Validates a filter and turns it into a SQL condition over contacts aliased `c`. */
export function compileFilter(ctx: Ctx, filter: unknown): CompiledFilter {
  const f = parseInput(filterSchema, filter, 'filter');
  const compiler = new Compiler(ctx);
  const sql = compiler.compile(f, 1);
  return { sql, params: compiler.params };
}
