import { z } from 'zod';
import { SamError } from '../errors.js';
import { hot, timestamp, type Ctx } from './context.js';
import { parseFormula } from './formula.js';
import { parseInput } from './validation.js';

/** An "activity" is a logged call or meeting. */
export const OBJECT_TYPES = [
  'contact',
  'company',
  'deal',
  'task',
  'activity',
  'ticket',
  'quote',
  'invoice',
] as const;
export type ObjectType = (typeof OBJECT_TYPES)[number];
export const FIELD_TYPES = ['text', 'number', 'boolean', 'date', 'select'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export type CustomValue = string | number | boolean;
export type CustomValues = Record<string, CustomValue>;

export interface CustomFieldDef {
  id: string;
  objectType: ObjectType;
  key: string;
  label: string;
  type: FieldType;
  options: string[];
  required: boolean;
  /** Set on a calculated field: its value comes from this formula, nobody types it. */
  formula: string | null;
  createdAt: string;
}

const defInput = z
  .object({
    objectType: z.enum(OBJECT_TYPES),
    key: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,62}$/, 'must be lower_snake_case, starting with a letter'),
    label: z.string().trim().min(1).max(100),
    type: z.enum(FIELD_TYPES),
    options: z.array(z.string().trim().min(1).max(100)).max(500).optional(),
    required: z.boolean().optional(),
    /** A number worked out from other fields: "{seats} * {price}", "workdays({start}, {end})". */
    formula: z.string().trim().min(1).max(500).nullish(),
  })
  .strict()
  .superRefine((v, c) => {
    const options = v.options ?? [];
    if (v.type === 'select' && options.length === 0) {
      c.addIssue({ code: 'custom', path: ['options'], message: 'a select field needs options' });
    }
    if (v.type !== 'select' && options.length > 0) {
      c.addIssue({ code: 'custom', path: ['options'], message: 'only select fields take options' });
    }
    if (new Set(options).size !== options.length) {
      c.addIssue({ code: 'custom', path: ['options'], message: 'options must be unique' });
    }
    if (typeof v.formula === 'string' && (v.type !== 'number' || v.required === true)) {
      c.addIssue({
        code: 'custom',
        path: ['formula'],
        message: 'a calculated field is a number and cannot be required',
      });
    }
  });

export type CustomFieldInput = z.input<typeof defInput>;

interface DefRow {
  id: string;
  object_type: ObjectType;
  key: string;
  label: string;
  type: FieldType;
  options: string;
  required: number;
  formula: string | null;
  created_at: string;
}

function fromRow(r: DefRow): CustomFieldDef {
  return {
    id: r.id,
    objectType: r.object_type,
    key: r.key,
    label: r.label,
    type: r.type,
    options: JSON.parse(r.options) as string[],
    required: r.required === 1,
    formula: r.formula,
    createdAt: r.created_at,
  };
}

export function defineCustomField(ctx: Ctx, input: CustomFieldInput): CustomFieldDef {
  const v = parseInput(defInput, input, 'custom field');
  const existing = ctx.db
    .prepare('SELECT id FROM custom_field_defs WHERE object_type = ? AND key = ?')
    .get(v.objectType, v.key) as { id: string } | undefined;
  if (existing !== undefined) {
    throw new SamError('CONFLICT', `A ${v.objectType} field called "${v.key}" already exists`, {
      details: { existingId: existing.id },
    });
  }
  if (typeof v.formula === 'string') checkFormula(ctx, v.objectType, v.formula);
  const row: DefRow = {
    id: ctx.newId(),
    object_type: v.objectType,
    key: v.key,
    label: v.label,
    type: v.type,
    options: JSON.stringify(v.options ?? []),
    required: v.required === true ? 1 : 0,
    formula: v.formula ?? null,
    created_at: timestamp(ctx),
  };
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO custom_field_defs
           (id, object_type, key, label, type, options, required, formula, created_at)
         VALUES
           (@id, @object_type, @key, @label, @type, @options, @required, @formula, @created_at)`,
      )
      .run(row);
    if (row.formula !== null) recalculateAll(ctx, v.objectType);
  })();
  return fromRow(row);
}

/** In a deal's formulas, {amount} is the deal's own amount in whole currency units. */
const AMOUNT = 'amount';

/** A formula may only use number and date fields of the same record that people fill in. */
function checkFormula(ctx: Ctx, objectType: ObjectType, formula: string): void {
  const { fields, dates } = parseFormula(formula);
  const defs = new Map(listCustomFields(ctx, objectType).map((d) => [d.key, d]));
  const problems = fields.flatMap((key) => {
    if (objectType === 'deal' && key === AMOUNT) return [];
    const def = defs.get(key);
    if (def === undefined) return [`there is no ${objectType} field called "${key}"`];
    const type = dates.includes(key) ? 'date' : 'number';
    if (def.type !== type) return [`"${def.label}" is not a ${type} field`];
    return def.formula === null ? [] : [`"${def.label}" is itself calculated`];
  });
  if (fields.length === 0) problems.push('use at least one field, like {seats}');
  if (problems.length > 0) {
    throw new SamError('VALIDATION', `The formula doesn't work: ${problems.join('; ')}`, {
      details: { issues: problems.map((message) => ({ path: 'formula', message })) },
    });
  }
}

/** `values` with every calculated field worked out again; one that can't be is left empty. */
function calculate(
  fields: readonly CustomFieldDef[],
  values: CustomValues,
  amountCents: number | null,
): CustomValues {
  const next = { ...values };
  for (const f of fields) {
    if (f.formula === null) continue;
    const n = parseFormula(f.formula).run(
      (key) => {
        if (f.objectType === 'deal' && key === AMOUNT) {
          return amountCents === null ? null : amountCents / 100;
        }
        const v = values[key];
        return typeof v === 'number' ? v : null;
      },
      (key) => {
        const v = values[key];
        return typeof v === 'string' ? v : null;
      },
    );
    if (n === null) Reflect.deleteProperty(next, f.key);
    else next[f.key] = n;
  }
  return next;
}

/** Works out calculated fields again, for values put together without `applyCustomValues`. */
export function calculateFields(
  ctx: Ctx,
  objectType: 'contact' | 'company',
  values: CustomValues,
): CustomValues {
  return calculate(listCustomFields(ctx, objectType), values, null);
}

export const OBJECT_TABLES: Record<ObjectType, string> = {
  contact: 'contacts',
  company: 'companies',
  deal: 'deals',
  task: 'tasks',
  // Read only: what was logged is history.
  activity: `(SELECT id, coalesce(json_extract(properties, '$.custom'), '{}') AS custom
    FROM events WHERE type IN ('call.logged', 'meeting.logged'))`,
  ticket: 'tickets',
  quote: 'quotes',
  invoice: 'invoices',
};

/** Fills in calculated fields on every record. Not an edit, so it leaves no history. */
function recalculateAll(ctx: Ctx, objectType: ObjectType): void {
  if (objectType === 'activity') return;
  const table = OBJECT_TABLES[objectType];
  const fields = listCustomFields(ctx, objectType);
  const rows = ctx.db
    .prepare(
      `SELECT id, custom, ${objectType === 'deal' ? 'amount_cents' : 'NULL'} AS amount FROM ${table}`,
    )
    .all() as { id: string; custom: string; amount: number | null }[];
  const save = ctx.db.prepare(`UPDATE ${table} SET custom = ? WHERE id = ?`);
  for (const r of rows) {
    const next = JSON.stringify(calculate(fields, JSON.parse(r.custom) as CustomValues, r.amount));
    if (next !== r.custom) save.run(next, r.id);
  }
}

export function listCustomFields(ctx: Ctx, objectType: ObjectType): CustomFieldDef[] {
  const rows = hot(ctx, 'SELECT * FROM custom_field_defs WHERE object_type = ? ORDER BY key').all(
    objectType,
  ) as DefRow[];
  return rows.map(fromRow);
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const d = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value);
}

function coerce(def: FieldShape, value: unknown): CustomValue | undefined {
  switch (def.type) {
    case 'text':
      return typeof value === 'string' && value.length <= 10_000 ? value : undefined;
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    case 'boolean':
      return typeof value === 'boolean' ? value : undefined;
    case 'date':
      return typeof value === 'string' && isRealDate(value) ? value : undefined;
    case 'select':
      return typeof value === 'string' && def.options.includes(value) ? value : undefined;
  }
}

/** What a field needs to check a value: shared by custom fields and custom objects. */
export type FieldShape = Pick<CustomFieldDef, 'key' | 'type' | 'options' | 'required'> & {
  formula?: string | null;
};

/**
 * Applies `changes` to `current` values and checks the result against the fields. A null
 * change removes that value. Unknown keys and wrong types are rejected.
 */
export function checkFieldValues(
  fields: readonly FieldShape[],
  current: CustomValues,
  changes: Record<string, unknown> | undefined,
  what = 'custom fields',
  prefix = 'custom.',
): CustomValues {
  const defs = new Map(fields.map((d) => [d.key, d]));
  const next: CustomValues = { ...current };
  const issues: { path: string; message: string }[] = [];
  for (const [key, value] of Object.entries(changes ?? {})) {
    const def = defs.get(key);
    if (def === undefined) {
      issues.push({ path: `${prefix}${key}`, message: 'no such field' });
      continue;
    }
    if (typeof def.formula === 'string') {
      issues.push({ path: `${prefix}${key}`, message: 'is calculated from other fields' });
      continue;
    }
    if (value === null) {
      Reflect.deleteProperty(next, key);
      continue;
    }
    const coerced = coerce(def, value);
    if (coerced === undefined) {
      issues.push({ path: `${prefix}${key}`, message: `expected a valid ${def.type}` });
    } else {
      next[key] = coerced;
    }
  }
  for (const def of defs.values()) {
    const flagged = issues.some((i) => i.path === `${prefix}${def.key}`);
    if (def.required && next[def.key] === undefined && !flagged) {
      issues.push({ path: `${prefix}${def.key}`, message: 'is required' });
    }
  }
  if (issues.length > 0) {
    throw new SamError(
      'VALIDATION',
      `Invalid ${what}: ${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`,
      { details: { issues } },
    );
  }
  return next;
}

/**
 * Applies `changes` to `current` custom values and checks the result against the field
 * definitions. A null change removes that value. Unknown keys and wrong types are rejected.
 * Calculated fields can't be set; they are worked out again (`amountCents` is a deal's amount).
 */
export function applyCustomValues(
  ctx: Ctx,
  objectType: ObjectType,
  current: CustomValues,
  changes: Record<string, unknown> | undefined,
  amountCents: number | null = null,
  /** Only these are asked for and may change (a ticket's kind decides which). */
  asked: readonly CustomFieldDef[] | null = null,
): CustomValues {
  const fields = listCustomFields(ctx, objectType);
  const next = checkFieldValues(asked ?? fields, current, changes);
  return calculate(fields, next, amountCents);
}
