import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from './context.js';
import { parseInput } from './validation.js';

export const OBJECT_TYPES = ['contact', 'company', 'deal'] as const;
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
  const row: DefRow = {
    id: ctx.newId(),
    object_type: v.objectType,
    key: v.key,
    label: v.label,
    type: v.type,
    options: JSON.stringify(v.options ?? []),
    required: v.required === true ? 1 : 0,
    created_at: timestamp(ctx),
  };
  ctx.db
    .prepare(
      `INSERT INTO custom_field_defs (id, object_type, key, label, type, options, required, created_at)
       VALUES (@id, @object_type, @key, @label, @type, @options, @required, @created_at)`,
    )
    .run(row);
  return fromRow(row);
}

export function listCustomFields(ctx: Ctx, objectType: ObjectType): CustomFieldDef[] {
  const rows = ctx.db
    .prepare('SELECT * FROM custom_field_defs WHERE object_type = ? ORDER BY key')
    .all(objectType) as DefRow[];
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
export type FieldShape = Pick<CustomFieldDef, 'key' | 'type' | 'options' | 'required'>;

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
 */
export function applyCustomValues(
  ctx: Ctx,
  objectType: ObjectType,
  current: CustomValues,
  changes: Record<string, unknown> | undefined,
): CustomValues {
  return checkFieldValues(listCustomFields(ctx, objectType), current, changes);
}
