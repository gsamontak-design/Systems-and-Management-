import { z } from 'zod';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { timestamp, type Ctx } from './context.js';
import {
  checkFieldValues,
  FIELD_TYPES,
  type CustomValues,
  type FieldShape,
} from './customFields.js';
import type { Page } from './pagination.js';
import { likePattern, notFound, parseInput } from './validation.js';

/**
 * Custom objects: the business's own kinds of record, such as a vet's pets, a garage's cars
 * or a letting agent's properties. Each has its own fields and can be linked to a contact,
 * company or deal. Changes are recorded as custom.<key>.created / custom.<key>.updated
 * events, so automations can start from them.
 */
const RESERVED = new Set([
  'contact',
  'company',
  'deal',
  'ticket',
  'invoice',
  'quote',
  'task',
  'note',
  'event',
  'form',
  'email',
  'sms',
  'chat',
  'booking',
  'payment',
  'product',
  'workflow',
  'record',
  'custom',
  'user',
]);

const keySchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,40}$/, 'must be lower_snake_case, starting with a letter')
  .refine((k) => !RESERVED.has(k), 'is a name SAM already uses');

const fieldSchema = z
  .object({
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
    if (v.type === 'select' && options.length === 0)
      c.addIssue({ code: 'custom', path: ['options'], message: 'a select field needs options' });
    if (v.type !== 'select' && options.length > 0)
      c.addIssue({ code: 'custom', path: ['options'], message: 'only select fields take options' });
    if (new Set(options).size !== options.length)
      c.addIssue({ code: 'custom', path: ['options'], message: 'options must be unique' });
  });

export type ObjectFieldInput = z.input<typeof fieldSchema>;

export interface ObjectField extends FieldShape {
  label: string;
}

const objectSchema = z
  .object({
    key: keySchema,
    label: z.string().trim().min(1).max(60),
    plural: z.string().trim().min(1).max(60).optional(),
    fields: z.array(fieldSchema).max(100).optional(),
  })
  .strict()
  .refine((v) => new Set((v.fields ?? []).map((f) => f.key)).size === (v.fields ?? []).length, {
    error: 'field keys must be unique',
    path: ['fields'],
  });

export type CustomObjectInput = z.input<typeof objectSchema>;

export interface CustomObject {
  id: string;
  key: string;
  label: string;
  plural: string;
  fields: ObjectField[];
  createdAt: string;
  updatedAt: string;
}

interface ObjectRow {
  id: string;
  key: string;
  label: string;
  plural: string;
  fields: string;
  created_at: string;
  updated_at: string;
}

function objectFromRow(r: ObjectRow): CustomObject {
  return {
    id: r.id,
    key: r.key,
    label: r.label,
    plural: r.plural,
    fields: JSON.parse(r.fields) as ObjectField[],
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const toField = (f: z.output<typeof fieldSchema>): ObjectField => ({
  key: f.key,
  label: f.label,
  type: f.type,
  options: f.options ?? [],
  required: f.required ?? false,
});

export function defineObject(ctx: Ctx, input: CustomObjectInput): CustomObject {
  const v = parseInput(objectSchema, input, 'custom object');
  if (ctx.db.prepare('SELECT 1 FROM custom_objects WHERE key = ?').get(v.key) !== undefined) {
    throw new SamError('CONFLICT', `There is already a kind of record called "${v.key}"`);
  }
  const at = timestamp(ctx);
  const row: ObjectRow = {
    id: ctx.newId(),
    key: v.key,
    label: v.label,
    plural: v.plural ?? `${v.label}s`,
    fields: JSON.stringify((v.fields ?? []).map(toField)),
    created_at: at,
    updated_at: at,
  };
  ctx.db
    .prepare(
      `INSERT INTO custom_objects (id, key, label, plural, fields, created_at, updated_at)
       VALUES (@id, @key, @label, @plural, @fields, @created_at, @updated_at)`,
    )
    .run(row);
  return objectFromRow(row);
}

/** Finds a custom object by its key ("pet") or id. */
export function getObject(ctx: Ctx, keyOrId: string): CustomObject {
  const row = ctx.db
    .prepare('SELECT * FROM custom_objects WHERE key = ? OR id = ?')
    .get(keyOrId, keyOrId) as ObjectRow | undefined;
  if (row === undefined) throw notFound('Custom object', keyOrId);
  return objectFromRow(row);
}

export function listObjects(ctx: Ctx): CustomObject[] {
  return (ctx.db.prepare('SELECT * FROM custom_objects ORDER BY label').all() as ObjectRow[]).map(
    objectFromRow,
  );
}

function saveFields(ctx: Ctx, o: CustomObject, fields: ObjectField[]): CustomObject {
  ctx.db
    .prepare('UPDATE custom_objects SET fields = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(fields), timestamp(ctx), o.id);
  return getObject(ctx, o.id);
}

/** Adds a field. A required field can only be added while there are no records yet. */
export function addObjectField(ctx: Ctx, objectKey: string, input: ObjectFieldInput): CustomObject {
  const o = getObject(ctx, objectKey);
  const f = toField(parseInput(fieldSchema, input, 'field'));
  if (o.fields.some((x) => x.key === f.key)) {
    throw new SamError('CONFLICT', `${o.label} already has a field called "${f.key}"`);
  }
  if (f.required && countRecords(ctx, o.id) > 0) {
    throw new SamError(
      'CONFLICT',
      `${o.plural} already exist without "${f.key}"; add it as optional, fill it in, then make it required`,
    );
  }
  return saveFields(ctx, o, [...o.fields, f]);
}

/** Removes a field and its values from every record. */
export function removeObjectField(ctx: Ctx, objectKey: string, fieldKey: string): CustomObject {
  const o = getObject(ctx, objectKey);
  if (!o.fields.some((x) => x.key === fieldKey)) throw notFound('Field', fieldKey);
  return ctx.db.transaction(() => {
    // fieldKey matched a saved key, which was checked to be lower_snake_case.
    ctx.db
      .prepare(
        `UPDATE custom_records SET data = json_remove(data, '$.${fieldKey}') WHERE object_id = ?`,
      )
      .run(o.id);
    return saveFields(
      ctx,
      o,
      o.fields.filter((x) => x.key !== fieldKey),
    );
  })();
}

function countRecords(ctx: Ctx, objectId: string): number {
  return (
    ctx.db
      .prepare('SELECT COUNT(*) AS n FROM custom_records WHERE object_id = ?')
      .get(objectId) as {
      n: number;
    }
  ).n;
}

/** Deletes a kind of record; refused while it still has records, so nothing is lost by accident. */
export function deleteObject(ctx: Ctx, objectKey: string): void {
  const o = getObject(ctx, objectKey);
  const n = countRecords(ctx, o.id);
  if (n > 0) {
    throw new SamError('CONFLICT', `Delete or archive the ${String(n)} ${o.plural} first`);
  }
  ctx.db.prepare('DELETE FROM custom_objects WHERE id = ?').run(o.id);
}

// ---- Records --------------------------------------------------------------------------------

export interface CustomRecord {
  id: string;
  object: string;
  name: string;
  contactId: string | null;
  companyId: string | null;
  dealId: string | null;
  values: CustomValues;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

interface RecordRow {
  id: string;
  object_id: string;
  object_key: string;
  name: string;
  contact_id: string | null;
  company_id: string | null;
  deal_id: string | null;
  data: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

function recordFromRow(r: RecordRow): CustomRecord {
  return {
    id: r.id,
    object: r.object_key,
    name: r.name,
    contactId: r.contact_id,
    companyId: r.company_id,
    dealId: r.deal_id,
    values: JSON.parse(r.data) as CustomValues,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    archivedAt: r.archived_at,
  };
}

const linkSchema = z.string().min(1).nullable().optional();

const recordSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    values: z.record(z.string(), z.unknown()).optional(),
    contactId: linkSchema,
    companyId: linkSchema,
    dealId: linkSchema,
  })
  .strict();

export type CustomRecordInput = z.input<typeof recordSchema>;

function checkLink(
  ctx: Ctx,
  table: 'contacts' | 'companies' | 'deals',
  id: string | null | undefined,
) {
  if (id === undefined || id === null) return;
  if (ctx.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id) === undefined) {
    throw notFound(table === 'companies' ? 'Company' : table === 'deals' ? 'Deal' : 'Contact', id);
  }
}

function changed(
  ctx: Ctx,
  o: CustomObject,
  r: CustomRecord,
  what: 'created' | 'updated',
  more: Record<string, string> = {},
): void {
  if (r.contactId === null && r.companyId === null && r.dealId === null) return;
  recordEvent(ctx, {
    type: `custom.${o.key}.${what}`,
    ...(r.contactId === null ? {} : { contactId: r.contactId }),
    ...(r.companyId === null ? {} : { companyId: r.companyId }),
    ...(r.dealId === null ? {} : { dealId: r.dealId }),
    source: 'system',
    properties: { recordId: r.id, name: r.name, ...more },
  });
}

/** Tells automations a record changed in a way that is kept outside it (its links to others). */
export function recordChanged(ctx: Ctx, id: string, more: Record<string, string>): void {
  const r = getRecord(ctx, id);
  ctx.db.prepare('UPDATE custom_records SET updated_at = ? WHERE id = ?').run(timestamp(ctx), id);
  changed(ctx, getObject(ctx, r.object), r, 'updated', more);
}

export function getRecord(ctx: Ctx, id: string): CustomRecord {
  const row = ctx.db
    .prepare(
      `SELECT r.*, o.key AS object_key FROM custom_records r JOIN custom_objects o ON o.id = r.object_id
       WHERE r.id = ?`,
    )
    .get(id) as RecordRow | undefined;
  if (row === undefined) throw notFound('Record', id);
  return recordFromRow(row);
}

export function createRecord(ctx: Ctx, objectKey: string, input: CustomRecordInput): CustomRecord {
  const o = getObject(ctx, objectKey);
  const v = parseInput(recordSchema, input, o.label.toLowerCase());
  const values = checkFieldValues(o.fields, {}, v.values, `${o.label.toLowerCase()} fields`, '');
  checkLink(ctx, 'contacts', v.contactId);
  checkLink(ctx, 'companies', v.companyId);
  checkLink(ctx, 'deals', v.dealId);
  const at = timestamp(ctx);
  const id = ctx.newId();
  return ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO custom_records (id, object_id, name, contact_id, company_id, deal_id, data,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        o.id,
        v.name,
        v.contactId ?? null,
        v.companyId ?? null,
        v.dealId ?? null,
        JSON.stringify(values),
        at,
        at,
      );
    const r = getRecord(ctx, id);
    changed(ctx, o, r, 'created');
    return r;
  })();
}

/** Changes a record: values given as null are cleared, values left out stay as they are. */
export function updateRecord(
  ctx: Ctx,
  id: string,
  patch: Partial<CustomRecordInput>,
): CustomRecord {
  const current = getRecord(ctx, id);
  const o = getObject(ctx, current.object);
  const v = parseInput(recordSchema.partial(), patch, o.label.toLowerCase());
  const values = checkFieldValues(
    o.fields,
    current.values,
    v.values,
    `${o.label.toLowerCase()} fields`,
    '',
  );
  checkLink(ctx, 'contacts', v.contactId);
  checkLink(ctx, 'companies', v.companyId);
  checkLink(ctx, 'deals', v.dealId);
  const pick = (given: string | null | undefined, now: string | null) =>
    given === undefined ? now : given;
  return ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE custom_records SET name = ?, contact_id = ?, company_id = ?, deal_id = ?, data = ?,
           updated_at = ? WHERE id = ?`,
      )
      .run(
        v.name ?? current.name,
        pick(v.contactId, current.contactId),
        pick(v.companyId, current.companyId),
        pick(v.dealId, current.dealId),
        JSON.stringify(values),
        timestamp(ctx),
        id,
      );
    const r = getRecord(ctx, id);
    changed(ctx, o, r, 'updated');
    return r;
  })();
}

export function archiveRecord(ctx: Ctx, id: string): CustomRecord {
  getRecord(ctx, id);
  ctx.db
    .prepare(
      'UPDATE custom_records SET archived_at = coalesce(archived_at, ?), updated_at = ? WHERE id = ?',
    )
    .run(timestamp(ctx), timestamp(ctx), id);
  return getRecord(ctx, id);
}

export function deleteRecord(ctx: Ctx, id: string): void {
  getRecord(ctx, id);
  ctx.db.prepare('DELETE FROM custom_records WHERE id = ?').run(id);
}

export interface RecordFilter {
  contactId?: string;
  companyId?: string;
  dealId?: string;
  /** Words in the name. */
  search?: string;
  /** Exact field values, e.g. {"species": "cat"}. */
  where?: Record<string, string | number | boolean>;
  /** Linked to this other record, in any way or by one relation (see recordRelations.ts). */
  linkedTo?: string;
  relationId?: string;
  includeArchived?: boolean;
  limit?: number;
  after?: string;
}

/** Records of one kind, a page at a time by name. */
export function listRecords(
  ctx: Ctx,
  objectKey: string,
  filter: RecordFilter = {},
): Page<CustomRecord> {
  const o = getObject(ctx, objectKey);
  const limit = filter.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new SamError('VALIDATION', 'limit must be a whole number from 1 to 500');
  }
  const where = ['r.object_id = ?'];
  const params: unknown[] = [o.id];
  if (filter.includeArchived !== true) where.push('r.archived_at IS NULL');
  for (const [col, value] of [
    ['r.contact_id', filter.contactId],
    ['r.company_id', filter.companyId],
    ['r.deal_id', filter.dealId],
  ] as const) {
    if (value !== undefined) {
      where.push(`${col} = ?`);
      params.push(value);
    }
  }
  if (filter.search !== undefined && filter.search.trim() !== '') {
    where.push("r.name LIKE ? ESCAPE '\\'");
    params.push(likePattern(filter.search.trim()));
  }
  for (const [key, value] of Object.entries(filter.where ?? {})) {
    if (!o.fields.some((f) => f.key === key)) {
      throw new SamError('VALIDATION', `${o.label} has no field called "${key}"`);
    }
    where.push(`json_extract(r.data, '$.${key}') = ?`);
    params.push(typeof value === 'boolean' ? (value ? 1 : 0) : value);
  }
  if (filter.linkedTo !== undefined) {
    where.push(
      `EXISTS (SELECT 1 FROM custom_record_links l WHERE (? IS NULL OR l.relation_id = ?)
         AND ((l.from_id = r.id AND l.to_id = ?) OR (l.to_id = r.id AND l.from_id = ?)))`,
    );
    const relation = filter.relationId ?? null;
    params.push(relation, relation, filter.linkedTo, filter.linkedTo);
  }
  if (filter.after !== undefined) {
    const a = getRecord(ctx, filter.after);
    where.push('(r.name, r.id) > (?, ?)');
    params.push(a.name, a.id);
  }
  const rows = ctx.db
    .prepare(
      `SELECT r.*, o.key AS object_key FROM custom_records r JOIN custom_objects o ON o.id = r.object_id
       WHERE ${where.join(' AND ')} ORDER BY r.name, r.id LIMIT ?`,
    )
    .all(...params, limit + 1) as RecordRow[];
  const items = rows.slice(0, limit).map(recordFromRow);
  return {
    items,
    nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null,
  };
}

/** Every custom record linked to a contact, for their page. */
export function contactRecords(ctx: Ctx, contactId: string): CustomRecord[] {
  return (
    ctx.db
      .prepare(
        `SELECT r.*, o.key AS object_key FROM custom_records r JOIN custom_objects o ON o.id = r.object_id
         WHERE r.contact_id = ? AND r.archived_at IS NULL ORDER BY o.label, r.name`,
      )
      .all(contactId) as RecordRow[]
  ).map(recordFromRow);
}

/** What the public API's description is made from. */
export const recordSchemas = { create: recordSchema, update: recordSchema.partial() };
